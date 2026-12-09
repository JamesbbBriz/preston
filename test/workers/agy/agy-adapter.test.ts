import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, test } from "vitest";
import {
  type AgyChild,
  type AgySpawn,
  type AgySpawnOptions,
  createAgyAdapter,
} from "../../../src/workers/agy/index.js";
import type { RunHandle, StartRunInput, WorkerEvent } from "../../../src/workers/types.js";

const packageVersion = JSON.parse(
  readFileSync(new URL("../../../package.json", import.meta.url), "utf8"),
).version;

const NOW = new Date("2026-12-09T08:00:00.000Z");
const WORKDIR = path.join(tmpdir(), "preston-agy-test-work");

const RECORDED_USAGE_JSON = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  duration_seconds: 0,
  num_turns: 0,
  usage: {
    input_tokens: 0,
    output_tokens: 0,
    thinking_tokens: 0,
    cache_read_tokens: 0,
    total_tokens: 0,
  },
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.9495,
              reset_time: "2026-12-14T07:41:30Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.9936,
              reset_time: "2026-12-09T13:31:37Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 1,
              reset_time: "2026-12-15T07:16:11Z",
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
          ],
        },
      ],
    },
  },
});

const RECORDED_MODELS_STDOUT = [
  "Fetching available models...",
  "gemini-4-neon-high\tGemini 4 Neon (High)",
  "gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
  "gemini-4-neon-medium\tGemini 4 Neon (Medium)",
  "gemini-4-neon-low\tGemini 4 Neon (Low)",
  "gemini-4-carbon-medium\tGemini 4 Carbon (Medium)",
  "gemini-4-carbon-high\tGemini 4 Carbon (High)",
  "gemini-4-carbon-low\tGemini 4 Carbon (Low)",
  "gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)",
  "gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)",
  "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
  "claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)",
  "claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)",
].join("\n");

interface FakeRpcMessage {
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string };
}

class FakeAcpChild extends EventEmitter implements AgyChild {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = 42420;
  readonly received: FakeRpcMessage[] = [];
  private buffer = "";
  private closed = false;
  private nextServerReqId = 1;
  private pendingServerReqs = new Map<string | number, (msg: FakeRpcMessage) => void>();

  constructor(
    private readonly handlers: {
      onRequest(msg: FakeRpcMessage, server: FakeAcpChild): void | Promise<void>;
      onNotification?(msg: FakeRpcMessage, server: FakeAcpChild): void;
    },
  ) {
    super();
    this.stdin.setEncoding("utf8");
    this.stdin.on("data", (chunk: string) => {
      this.buffer += chunk;
      let nl = this.buffer.indexOf("\n");
      while (nl >= 0) {
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        nl = this.buffer.indexOf("\n");
        if (!line) continue;
        const msg = JSON.parse(line) as FakeRpcMessage;
        this.received.push(msg);
        if (msg.method && msg.id !== undefined) {
          void this.handlers.onRequest(msg, this);
        } else if (msg.method) {
          this.handlers.onNotification?.(msg, this);
        } else if (msg.id !== undefined) {
          const waiter = this.pendingServerReqs.get(msg.id);
          if (waiter) {
            this.pendingServerReqs.delete(msg.id);
            waiter(msg);
          }
        }
      }
    });
    this.stdin.on("end", () => {
      this.exit(0);
    });
  }

  send(payload: Record<string, unknown>): void {
    if (this.closed) return;
    this.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`);
  }

  askClient(method: string, params: Record<string, unknown>): Promise<FakeRpcMessage> {
    const id = String(this.nextServerReqId++);
    return new Promise((resolve) => {
      this.pendingServerReqs.set(id, resolve);
      this.send({ id, method, params });
    });
  }

  exit(code: number | null, signal: NodeJS.Signals | null = null): void {
    if (this.closed) return;
    this.closed = true;
    this.stdout.end();
    this.stderr.end();
    setImmediate(() => this.emit("exit", code, signal));
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    this.exit(null, signal);
    return true;
  }
}

function commandChild(result: {
  code?: number | null;
  stdout?: string;
  stderr?: string;
  error?: Error;
}): AgyChild {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(emitter, {
    stdin: new PassThrough(),
    stdout,
    stderr,
    pid: 41000,
    kill: () => true,
  });
  setImmediate(() => {
    if (result.error) {
      emitter.emit("error", result.error);
      return;
    }
    stdout.end(result.stdout ?? "");
    stderr.end(result.stderr ?? "");
    emitter.emit("exit", result.code ?? 0, null);
  });
  return child as unknown as AgyChild;
}

const DEFAULT_SESSION_OPEN = (sessionId = "sess-agy-1", mode = "default") => ({
  sessionId,
  models: {
    availableModels: [
      { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
      { modelId: "gemini-4-carbon-medium", name: "Gemini 4 Carbon (Medium)" },
      { modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
    ],
    currentModelId: "gemini-4-neon-high",
  },
  modes: { currentModeId: mode },
  configOptions: [
    {
      id: "model",
      category: "model",
      currentValue: "gemini-4-neon",
      options: [
        { value: "gemini-4-neon", name: "Gemini 4 Neon" },
        { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
      ],
    },
    {
      id: "thought_level",
      category: "thought_level",
      currentValue: "high",
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    },
    {
      id: "mode",
      category: "mode",
      currentValue: mode,
      options: [
        { value: "default", name: "Default" },
        { value: "auto", name: "Auto" },
      ],
    },
  ],
});

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function input(overrides: Partial<StartRunInput> = {}): StartRunInput {
  return {
    runId: "run-1",
    workdir: WORKDIR,
    prompt: "Build the feature and report_result.",
    access: "full",
    ...overrides,
  };
}

async function collect(run: RunHandle): Promise<WorkerEvent[]> {
  const events: WorkerEvent[] = [];
  for await (const event of run.events) events.push(event);
  return events;
}

describe("detect, readQuota, listModels and update", () => {
  test("detect reports missing agy executable in plain words", async () => {
    const err = Object.assign(new Error("spawn agy ENOENT"), { code: "ENOENT" });
    const adapter = createAgyAdapter({
      env: { PATH: "" },
      spawn: () => commandChild({ error: err }),
      now: () => NOW,
    });
    const d = await adapter.detect();
    expect(d.installed).toBe(false);
    expect(d.problem).toContain("no `agy` command was found");
  });

  test("detect reports installed version and signed-in state from zero-token usage --json", async () => {
    const seen: (readonly string[])[] = [];
    const adapter = createAgyAdapter({
      env: { PATH: "" },
      now: () => NOW,
      spawn: (_cmd, args) => {
        seen.push(args);
        if (args[0] === "--version") return commandChild({ stdout: "1.5.26\n" });
        return commandChild({ stdout: RECORDED_USAGE_JSON });
      },
    });
    const d = await adapter.detect();
    expect(d).toEqual({
      installed: true,
      version: "1.5.26",
      loggedIn: true,
    });
    expect(seen).toEqual([["--version"], ["usage", "--json"]]);
  });

  test("detect recognises a signed-out CLI and respects GEMINI_API_KEY fallback", async () => {
    const signedOut = createAgyAdapter({
      env: { PATH: "" },
      spawn: (_cmd, args) =>
        args[0] === "--version"
          ? commandChild({ stdout: "1.5.26\n" })
          : commandChild({
              code: 1,
              stderr: "Error: authentication required. Run agy to sign in.",
            }),
    });
    expect(await signedOut.detect()).toMatchObject({
      installed: true,
      version: "1.5.26",
      loggedIn: false,
      problem: expect.stringContaining("Run `agy` in a terminal and sign in"),
    });

    const apiKey = createAgyAdapter({
      env: { PATH: "", GEMINI_API_KEY: "AIza-key" },
      spawn: (_cmd, args) =>
        args[0] === "--version"
          ? commandChild({ stdout: "1.5.26\n" })
          : commandChild({ code: 1, stderr: "Quota buckets unavailable for API key mode" }),
    });
    expect(await apiKey.detect()).toMatchObject({
      installed: true,
      loggedIn: true,
    });
  });

  test("readQuota parses metered groups and drops epoch-zero reset timestamps", async () => {
    const adapter = createAgyAdapter({
      env: { PATH: "" },
      now: () => NOW,
      spawn: () => commandChild({ stdout: RECORDED_USAGE_JSON }),
    });
    const readings = await adapter.readQuota?.();
    expect(readings).toEqual([
      {
        bucket: "agy:gemini-weekly",
        available: true,
        usedPercent: 5,
        resetsAt: "2026-12-14T07:41:30.000Z",
        checkedAt: NOW.toISOString(),
      },
      {
        bucket: "agy:gemini-5h",
        available: true,
        usedPercent: 1,
        resetsAt: "2026-12-09T13:31:37.000Z",
        checkedAt: NOW.toISOString(),
      },
      {
        bucket: "agy:3p-weekly",
        available: true,
        usedPercent: 0,
        resetsAt: "2026-12-15T07:16:11.000Z",
        checkedAt: NOW.toISOString(),
      },
      {
        bucket: "agy:3p-5h",
        available: true,
        usedPercent: 0,
        checkedAt: NOW.toISOString(),
      },
    ]);
  });

  test("listModels groups agy models output into base models with ordered efforts", async () => {
    const adapter = createAgyAdapter({
      env: { PATH: "" },
      spawn: () => commandChild({ stdout: RECORDED_MODELS_STDOUT }),
    });
    const models = await adapter.listModels?.();
    expect(models).toEqual([
      {
        id: "gemini-4-neon",
        displayName: "Gemini 4 Neon",
        efforts: ["low", "medium", "high", "xhigh"],
        isDefault: true,
      },
      {
        id: "gemini-4-carbon",
        displayName: "Gemini 4 Carbon",
        efforts: ["low", "medium", "high"],
      },
      {
        id: "gemini-4-hydrogen",
        displayName: "Gemini 4 Hydrogen",
        efforts: ["low", "high"],
      },
      {
        id: "gemini-pro-orchestrator-neon",
        displayName: "Orchestrator (Neon)",
      },
      {
        id: "claude-sonnet-5-5",
        displayName: "Claude Sonnet 5.5",
        efforts: ["medium", "high"],
      },
    ]);
  });

  test("update reports version upgrades and externally managed installs", async () => {
    let ver = "1.5.25";
    const adapter = createAgyAdapter({
      env: { PATH: "" },
      spawn: (_cmd, args) => {
        if (args[0] === "--version") return commandChild({ stdout: `${ver}\n` });
        ver = "1.5.26";
        return commandChild({ stdout: "Updated to 1.5.26\n" });
      },
    });
    expect(await adapter.update?.()).toEqual({
      updated: true,
      fromVersion: "1.5.25",
      toVersion: "1.5.26",
      detail: "Updated Antigravity from 1.5.25 to 1.5.26.",
    });

    const managed = createAgyAdapter({
      env: { PATH: "" },
      spawn: (_cmd, args) =>
        args[0] === "--version"
          ? commandChild({ stdout: "1.5.26\n" })
          : commandChild({ code: 1, stderr: "Install is managed by winget; permission denied" }),
    });
    expect(await managed.update?.()).toMatchObject({
      updated: false,
      failed: false,
      managedExternally: true,
    });
  });
});

describe("startRun over ACP", () => {
  test("starts a full-access session, injects MCP and appended system prompt, streams tools and messages, and completes with usage", async () => {
    const spawnCalls: { args: readonly string[]; options: AgySpawnOptions }[] = [];
    let server!: FakeAcpChild;
    const spawn: AgySpawn = (_cmd, args, options) => {
      spawnCalls.push({ args, options });
      server = new FakeAcpChild({
        onRequest: (msg, s) => {
          if (msg.method === "initialize") {
            s.send({ id: msg.id, result: { protocolVersion: 1 } });
          } else if (msg.method === "session/new") {
            s.send({ id: msg.id, result: DEFAULT_SESSION_OPEN("sess-full-1") });
          } else if (msg.method === "session/set_config_option") {
            s.send({ id: msg.id, result: { configOptions: [] } });
          } else if (msg.method === "session/prompt") {
            const sid = msg.params?.sessionId as string;
            // Pre-tool narration, then MCP tool call, then final reply.
            s.send({
              method: "session/update",
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: "agent_thought_chunk",
                  content: { type: "text", text: "planning..." },
                },
              },
            });
            s.send({
              method: "session/update",
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "Checking project first." },
                },
              },
            });
            s.send({
              method: "session/update",
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: "tc-1",
                  name: "call_mcp_tool",
                  status: "in_progress",
                  args: { ServerName: "preston", ToolName: "report_result" },
                },
              },
            });
            s.send({
              method: "session/update",
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: "tool_call_update",
                  toolCallId: "tc-1",
                  name: "call_mcp_tool",
                  status: "completed",
                  args: { ServerName: "preston", ToolName: "report_result" },
                },
              },
            });
            s.send({
              method: "session/update",
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "All " },
                },
              },
            });
            s.send({
              method: "session/update",
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "done!" },
                },
              },
            });
            s.send({
              id: msg.id,
              result: {
                stopReason: "end_turn",
                usage: {
                  inputTokens: 12000,
                  outputTokens: 140,
                  cachedReadTokens: 8000,
                },
              },
            });
          }
        },
      });
      return server;
    };

    const transcriptDir = mkdtempSync(path.join(tmpdir(), "preston-agy-tr-"));
    tempDirs.push(transcriptDir);
    const transcriptPath = path.join(transcriptDir, "run.jsonl");

    const adapter = createAgyAdapter({
      env: { PATH: "" },
      spawn,
      now: () => NOW,
      shutdownGraceMs: 50,
    });
    const run = adapter.startRun(
      input({
        model: "gemini-4-carbon-medium",
        appendSystemPrompt: "Always call report_result.",
        mcp: { command: "node", args: ["cli.js", "mcp", "--token", "tok1"], env: { K: "V" } },
        transcriptPath,
      }),
    );
    const events = await collect(run);

    expect(spawnCalls[0]?.args).toEqual([
      "acp",
      "--disable-telemetry",
      "--dangerously-skip-permissions",
    ]);
    expect(await run.sessionId()).toBe("sess-full-1");

    const initReq = server.received.find((m) => m.method === "initialize");
    expect(initReq?.params).toMatchObject({
      protocolVersion: 1,
      clientInfo: { name: "preston", version: packageVersion },
    });

    const newReq = server.received.find((m) => m.method === "session/new");
    expect(newReq?.params).toEqual({
      cwd: WORKDIR,
      mcpServers: [
        {
          name: "preston",
          command: "node",
          args: ["cli.js", "mcp", "--token", "tok1"],
          env: [{ name: "K", value: "V" }],
        },
      ],
      _meta: {
        antigravity: {
          systemPrompt: { append: "Always call report_result." },
        },
      },
    });

    const setOpts = server.received.filter((m) => m.method === "session/set_config_option");
    expect(setOpts.map((m) => [m.params?.configId, m.params?.value])).toEqual([
      ["model", "gemini-4-carbon"],
      ["thought_level", "medium"],
    ]);

    expect(events.filter((e) => e.type === "message")).toEqual([
      { type: "message", at: NOW.toISOString(), text: "Checking project first." },
      { type: "message", at: NOW.toISOString(), text: "All done!" },
    ]);
    expect(events).toContainEqual({
      type: "activity",
      at: NOW.toISOString(),
      kind: "call_mcp_tool",
      summary: "preston.report_result",
      toolRunning: true,
    });
    expect(events).toContainEqual({
      type: "activity",
      at: NOW.toISOString(),
      kind: "call_mcp_tool_completed",
      summary: "preston.report_result",
      toolRunning: false,
    });
    expect(events).toContainEqual({
      type: "completed",
      at: NOW.toISOString(),
      finalText: "All done!",
      usage: { inputTokens: 12000, outputTokens: 140, cachedInputTokens: 8000 },
    });

    const lines = readFileSync(transcriptPath, "utf8").trim().split("\n");
    expect(lines.length).toBeGreaterThan(3);
  });

  test("tools_only omits --dangerously-skip-permissions, forces default mode, approves only preston MCP tools and denies commands", async () => {
    const spawnArgs: (readonly string[])[] = [];
    const decisions: FakeRpcMessage[] = [];
    let server!: FakeAcpChild;
    const adapter = createAgyAdapter({
      env: { PATH: "" },
      now: () => NOW,
      shutdownGraceMs: 50,
      spawn: (_cmd, args) => {
        spawnArgs.push(args);
        server = new FakeAcpChild({
          onRequest: async (msg, s) => {
            if (msg.method === "initialize") {
              s.send({ id: msg.id, result: { protocolVersion: 1 } });
            } else if (msg.method === "session/new") {
              // Simulate user having global `auto` mode enabled.
              s.send({ id: msg.id, result: DEFAULT_SESSION_OPEN("sess-coord", "auto") });
            } else if (msg.method === "session/set_config_option") {
              s.send({ id: msg.id, result: {} });
            } else if (msg.method === "session/prompt") {
              const options = [
                { optionId: "allow", kind: "allow_once" },
                { optionId: "deny", kind: "reject_once" },
              ];
              decisions.push(
                await s.askClient("session/request_permission", {
                  sessionId: "sess-coord",
                  toolCall: {
                    name: "call_mcp_tool",
                    args: { ServerName: "preston", ToolName: "goal_list" },
                  },
                  options,
                }),
              );
              decisions.push(
                await s.askClient("session/request_permission", {
                  sessionId: "sess-coord",
                  toolCall: { name: "mcp_preston_status" },
                  options,
                }),
              );
              decisions.push(
                await s.askClient("session/request_permission", {
                  sessionId: "sess-coord",
                  toolCall: {
                    name: "call_mcp_tool",
                    args: { ServerName: "other-server", ToolName: "exec" },
                  },
                  options,
                }),
              );
              decisions.push(
                await s.askClient("session/request_permission", {
                  sessionId: "sess-coord",
                  toolCall: {
                    name: "run_command",
                    args: { CommandLine: "rm -rf /" },
                  },
                  options,
                }),
              );
              s.send({ id: msg.id, result: { stopReason: "end_turn" } });
            }
          },
        });
        return server;
      },
    });

    await collect(adapter.startRun(input({ access: "tools_only" })));

    expect(spawnArgs[0]).toEqual(["acp", "--disable-telemetry"]);
    expect(
      server.received.find(
        (m) => m.method === "session/set_config_option" && m.params?.configId === "mode",
      )?.params?.value,
    ).toBe("default");
    expect(decisions.map((d) => d.result)).toEqual([
      { outcome: { outcome: "selected", optionId: "allow" } },
      { outcome: { outcome: "selected", optionId: "allow" } },
      { outcome: { outcome: "selected", optionId: "deny" } },
      { outcome: { outcome: "selected", optionId: "deny" } },
    ]);
  });

  test("resumes an existing session and formats missing-session RPC errors as non-retryable", async () => {
    const adapter = createAgyAdapter({
      env: { PATH: "" },
      now: () => NOW,
      shutdownGraceMs: 50,
      spawn: () =>
        new FakeAcpChild({
          onRequest: (msg, s) => {
            if (msg.method === "initialize") s.send({ id: msg.id, result: { protocolVersion: 1 } });
            else if (msg.method === "session/resume") {
              s.send({
                id: msg.id,
                error: { code: -32602, message: "conversation not found" },
              });
            }
          },
        }),
    });

    const events = await collect(adapter.startRun(input({ resumeSessionId: "missing-conv-id" })));
    expect(events).toContainEqual({
      type: "failed",
      at: NOW.toISOString(),
      error: "Could not resume Antigravity Session missing-conv-id: conversation not found",
      retryable: false,
    });
  });

  test("classifies auth errors and refreshes quota readings on usage-limit errors", async () => {
    const exhaustedUsage = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-5h",
                  remaining_fraction: 0,
                  reset_time: "2026-12-09T14:00:00Z",
                },
              ],
            },
          ],
        },
      },
    });

    const quotaAdapter = createAgyAdapter({
      env: { PATH: "" },
      now: () => NOW,
      shutdownGraceMs: 50,
      spawn: (_cmd, args) => {
        if (args[0] === "usage") return commandChild({ stdout: exhaustedUsage });
        return new FakeAcpChild({
          onRequest: (msg, s) => {
            if (msg.method === "initialize") s.send({ id: msg.id, result: { protocolVersion: 1 } });
            else if (msg.method === "session/new")
              s.send({ id: msg.id, result: DEFAULT_SESSION_OPEN() });
            else if (msg.method === "session/prompt") {
              s.send({
                id: msg.id,
                error: { code: -32603, message: "RESOURCE_EXHAUSTED: 5-hour limit reached" },
              });
            }
          },
        });
      },
    });

    const quotaEvents = await collect(quotaAdapter.startRun(input()));
    expect(quotaEvents).toContainEqual({
      type: "quota_blocked",
      at: NOW.toISOString(),
      bucket: "agy:gemini-5h",
      kind: "usage_limit",
      resetsAt: "2026-12-09T14:00:00.000Z",
      detail: "RESOURCE_EXHAUSTED: 5-hour limit reached",
    });

    const authAdapter = createAgyAdapter({
      env: { PATH: "" },
      now: () => NOW,
      shutdownGraceMs: 50,
      spawn: () =>
        new FakeAcpChild({
          onRequest: (msg, s) => {
            if (msg.method === "initialize") s.send({ id: msg.id, result: { protocolVersion: 1 } });
            else if (msg.method === "session/new") {
              s.send({
                id: msg.id,
                error: { code: -32000, message: "Authentication required" },
              });
            }
          },
        }),
    });

    const authEvents = await collect(authAdapter.startRun(input()));
    expect(authEvents).toContainEqual({
      type: "auth_error",
      at: NOW.toISOString(),
      detail: "Antigravity is not signed in or its login expired: Authentication required",
    });
  });

  test("interrupt sends session/cancel and resolves cleanly", async () => {
    let server!: FakeAcpChild;
    let promptId: number | string | undefined;
    let markReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      markReady = resolve;
    });

    const adapter = createAgyAdapter({
      env: { PATH: "" },
      now: () => NOW,
      shutdownGraceMs: 50,
      interruptTimeoutMs: 200,
      spawn: () => {
        server = new FakeAcpChild({
          onRequest: (msg, s) => {
            if (msg.method === "initialize") s.send({ id: msg.id, result: { protocolVersion: 1 } });
            else if (msg.method === "session/new")
              s.send({ id: msg.id, result: DEFAULT_SESSION_OPEN("sess-cancel") });
            else if (msg.method === "session/prompt") {
              promptId = msg.id;
              markReady();
            }
          },
          onNotification: (msg, s) => {
            if (msg.method === "session/cancel" && promptId !== undefined) {
              s.send({ id: promptId, result: { stopReason: "cancelled" } });
            }
          },
        });
        return server;
      },
    });

    const run = adapter.startRun(input());
    await ready;
    await run.interrupt();
    const events = await collect(run);

    expect(server.received.some((m) => m.method === "session/cancel")).toBe(true);
    expect(events).toContainEqual({
      type: "failed",
      at: NOW.toISOString(),
      error: "Interrupted by Preston",
      retryable: false,
    });
  });
});
