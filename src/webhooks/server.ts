import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Config } from "../config/schema.js";
import { errorMessage, type Logger } from "../log.js";
import type { WebhookService } from "./service.js";

export interface WebhookServerDeps {
  config: () => Config["webhooks"];
  service: Pick<WebhookService, "handleIncoming">;
  log: Logger;
}

export interface WebhookAddress {
  host: string;
  port: number;
}

class BodyTooLargeError extends Error {}

const WEBHOOK_PATH = /^\/webhooks\/([^/]+)$/;

/**
 * Lightweight local HTTP listener for inbound webhooks using Node's built-in `node:http`.
 * Only binds when `config.webhooks.enabled` is true.
 */
export class WebhookServer {
  private server: Server | undefined;
  private boundConfig: { host: string; port: number } | undefined;
  private active = false;
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly deps: WebhookServerDeps) {}

  /** Marks the server active and binds if `config.webhooks.enabled` is true. */
  async start(): Promise<void> {
    this.active = true;
    await this.enqueue(() => this.apply(this.deps.config()));
  }

  /** Stops the HTTP server (if running) and waits for pending lifecycle transitions. */
  async stop(): Promise<void> {
    this.active = false;
    await this.enqueue(() => this.closeServer());
  }

  /** Reacts safely to `config.webhooks` updates while the runtime is running. */
  onConfigChange(next: Config["webhooks"]): void {
    if (!this.active) return;
    void this.enqueue(() => this.apply(next));
  }

  /** Resolves once every queued start/stop/rebind operation has settled. */
  idle(): Promise<void> {
    return this.queue;
  }

  /** Bound host and port when listening, otherwise null. */
  address(): WebhookAddress | null {
    if (!this.server?.listening) return null;
    const addr = this.server.address();
    if (!addr || typeof addr === "string") return null;
    return { host: addr.address, port: addr.port };
  }

  /** Base HTTP URL when listening (e.g. `http://127.0.0.1:41234`), otherwise null. */
  baseUrl(): string | null {
    const addr = this.address();
    if (!addr) return null;
    const host = addr.host.includes(":") ? `[${addr.host}]` : addr.host;
    return `http://${host}:${addr.port}`;
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const next = this.queue
      .then(task)
      .catch((err) => this.deps.log.error("webhook server transition failed", { error: err }));
    this.queue = next;
    return next;
  }

  private async apply(desired: Config["webhooks"]): Promise<void> {
    if (!this.active || !desired.enabled) {
      await this.closeServer();
      return;
    }
    if (
      this.server?.listening &&
      this.boundConfig?.host === desired.host &&
      this.boundConfig?.port === desired.port
    ) {
      return;
    }
    await this.closeServer();
    await this.openServer(desired.host, desired.port);
  }

  private async openServer(host: string, port: number): Promise<void> {
    const server = createServer((req, res) => {
      void this.handleRequest(req, res).catch((err) => {
        this.deps.log.error("unhandled webhook request error", { error: err });
        if (!res.headersSent) {
          sendJson(res, 500, { ok: false, error: "Internal server error" });
        } else if (!res.writableEnded) {
          res.end();
        }
      });
    });
    server.headersTimeout = 15_000;
    server.requestTimeout = 30_000;
    server.keepAliveTimeout = 5_000;

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, host);
    });

    this.server = server;
    this.boundConfig = { host, port };
    const actual = this.address();
    this.deps.log.info("webhook server listening", {
      host: actual?.host ?? host,
      port: actual?.port ?? port,
    });
  }

  private async closeServer(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    this.boundConfig = undefined;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      // Drop keep-alive sockets promptly so runtime shutdown never hangs.
      server.closeAllConnections?.();
    });
    this.deps.log.info("webhook server stopped");
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      sendJson(res, 400, { ok: false, error: "Invalid request URL" });
      return;
    }

    const match = WEBHOOK_PATH.exec(url.pathname);
    if (!match) {
      sendJson(res, 404, { ok: false, error: "Not found" });
      return;
    }

    let id: string;
    try {
      id = decodeURIComponent(match[1] as string);
    } catch {
      sendJson(res, 400, { ok: false, error: "Invalid webhook id" });
      return;
    }

    if (req.method !== "POST") {
      sendJson(res, 405, { ok: false, error: "Method not allowed" }, { Allow: "POST" });
      return;
    }

    const maxBodyBytes = this.deps.config().maxBodyBytes;
    let rawBody: string;
    try {
      rawBody = await readBody(req, maxBodyBytes);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        sendJson(
          res,
          413,
          { ok: false, error: "Payload too large", maxBodyBytes },
          { Connection: "close" },
        );
        // Let the 413 response flush cleanly before dropping the socket.
        res.once("finish", () => req.destroy());
        req.resume();
        return;
      }
      this.deps.log.warn("failed reading webhook body", {
        webhookId: id,
        error: errorMessage(err),
      });
      if (!res.headersSent) {
        sendJson(res, 400, { ok: false, error: "Invalid request body" });
      }
      return;
    }

    const rawSig = req.headers["x-preston-signature"];
    const signatureHeader = Array.isArray(rawSig) ? rawSig[0] : rawSig;
    const keyParam = url.searchParams.get("key") ?? undefined;

    const result = this.deps.service.handleIncoming(id, {
      keyParam,
      signatureHeader,
      rawBody,
    });
    sendJson(res, result.status, result.body);
  }
}

function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const contentLengthHeader = req.headers["content-length"];
    if (contentLengthHeader !== undefined) {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > maxBytes) {
        reject(new BodyTooLargeError("Content-Length exceeds limit"));
        return;
      }
    }

    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onData = (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += buf.length;
      if (total > maxBytes) {
        chunks.length = 0;
        fail(new BodyTooLargeError("Body exceeds limit"));
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks).toString("utf8"));
    };

    const onError = (err: Error) => fail(err);
    const onAborted = () => fail(new Error("Request aborted"));

    const cleanup = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
  });
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(payload)),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });
  res.end(payload);
}
