import { EventEmitter } from "node:events";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, test } from "vitest";
import { ManualClock } from "../src/clock.js";
import type { ToolClient } from "../src/mcp/tools.js";
import { type AgyChild, createAgyAdapter } from "../src/workers/agy/index.js";
import { createClaudeAdapter } from "../src/workers/claude/index.js";
import { ClaudeStreamMapper } from "../src/workers/claude/stream.js";
import { createCodexAdapter } from "../src/workers/codex/index.js";
import { createFakeAdapter } from "../src/workers/fake/index.js";
import type { RunHandle, StartRunInput, WorkerEvent } from "../src/workers/types.js";
import { fakeSpawn as claudeFakeSpawn, fixtureLines } from "./workers/claude/fake-spawn.js";
import {
  fakeSpawn as codexFakeSpawn,
  FakeAppServer,
  type FixtureEntry,
  type Json,
  loadFixture,
} from "./workers/codex/fake-codex.js";

const NOW = new Date("2026-12-13T10:00:00.000Z");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function collect(handle: RunHandle): Promise<WorkerEvent[]> {
  const events: WorkerEvent[] = [];
  for await (const event of handle.events) events.push(event);
  return events;
}

function runInput(overrides: Partial<StartRunInput> = {}): StartRunInput {
  return {
    runId: "run-stream-1",
    workdir: path.join(tmpdir(), "preston-stream-work"),
    prompt: "Reply with ok",
    access: "full",
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Claude Code adapter & ClaudeStreamMapper
// ---------------------------------------------------------------------------

function makeClaudeStreamingLines(sessionId: string): string[] {
  const stream = (event: unknown, extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      type: "stream_event",
      event,
      parent_tool_use_id: null,
      session_id: sessionId,
      ...extra,
    });
  return [
    JSON.stringify({
      type: "system",
      subtype: "init",
      cwd: "/work/project",
      session_id: sessionId,
    }),
    stream({ type: "message_start", message: { id: "msg_01Stream", role: "assistant" } }),
    stream({
      type: "content_block_start",
      index: 0,
      content_block: { type: "thinking", thinking: "" },
    }),
    stream({
      type: "content_block_delta",
      index: 0,
      delta: { type: "thinking_delta", thinking: "The user wants " },
    }),
    stream({
      type: "content_block_delta",
      index: 0,
      delta: { type: "thinking_delta", thinking: "one word." },
    }),
    stream({
      type: "content_block_delta",
      index: 0,
      delta: { type: "signature_delta", signature: "c2ln" },
    }),
    stream({ type: "content_block_stop", index: 0 }),
    // Subagent partial messages must never surface as top-level deltas.
    stream(
      { type: "message_start", message: { id: "msg_01Sub", role: "assistant" } },
      { parent_tool_use_id: "toolu_sub_1" },
    ),
    stream(
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "subagent text" },
      },
      { parent_tool_use_id: "toolu_sub_1" },
    ),
    stream({
      type: "content_block_start",
      index: 1,
      content_block: { type: "text", text: "" },
    }),
    stream({
      type: "content_block_delta",
      index: 1,
      delta: { type: "text_delta", text: "o" },
    }),
    stream({
      type: "content_block_delta",
      index: 1,
      delta: { type: "text_delta", text: "k" },
    }),
    stream({
      type: "content_block_delta",
      index: 2,
      delta: { type: "input_json_delta", partial_json: '{"command":"ls"}' },
    }),
    stream({ type: "content_block_stop", index: 1 }),
    stream({ type: "message_stop" }),
    JSON.stringify({
      type: "assistant",
      message: {
        id: "msg_01Stream",
        role: "assistant",
        content: [
          { type: "thinking", thinking: "The user wants one word." },
          { type: "text", text: "ok" },
          { type: "tool_use", id: "toolu_bash_1", name: "Bash", input: { command: "ls" } },
        ],
      },
      parent_tool_use_id: null,
      session_id: sessionId,
    }),
    JSON.stringify({
      type: "tool_progress",
      tool_use_id: "toolu_bash_1",
      tool_name: "Bash",
      elapsed_time_seconds: 2,
      session_id: sessionId,
    }),
    JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_bash_1", is_error: false }],
      },
      session_id: sessionId,
    }),
    JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "ok",
      session_id: sessionId,
    }),
  ];
}

function fakeClaudeExe(): string {
  const exe = path.join(makeTempDir("preston-claude-stream-"), "claude");
  writeFileSync(exe, "");
  chmodSync(exe, 0o755);
  return exe;
}

describe("Claude adapter streaming & callId", () => {
  test("passes --include-partial-messages only when streamText is true", async () => {
    const fake = claudeFakeSpawn(() => ({ lines: fixtureLines("recorded-simple.jsonl") }));
    const adapter = createClaudeAdapter({
      executable: fakeClaudeExe(),
      env: {},
      platform: "linux",
      spawn: fake.spawn,
      now: () => NOW,
    });

    await collect(adapter.startRun(runInput()));
    await collect(adapter.startRun(runInput({ streamText: false })));
    await collect(adapter.startRun(runInput({ streamText: true })));

    expect(fake.calls[0]?.args).not.toContain("--include-partial-messages");
    expect(fake.calls[1]?.args).not.toContain("--include-partial-messages");
    expect(fake.calls[2]?.args).toContain("--include-partial-messages");
  });

  test("streamText: true emits ordered thinking + text deltas, matching messageId, and tool callId", async () => {
    const sessionId = "11111111-2222-4333-8444-555555555555";
    const lines = makeClaudeStreamingLines(sessionId);
    const fake = claudeFakeSpawn(() => ({ lines }));
    const adapter = createClaudeAdapter({
      executable: fakeClaudeExe(),
      env: {},
      platform: "linux",
      spawn: fake.spawn,
      now: () => NOW,
    });

    const events = await collect(adapter.startRun(runInput({ streamText: true })));
    const deltas = events.filter((e) => e.type === "text_delta");
    expect(deltas).toEqual([
      {
        type: "text_delta",
        at: NOW.toISOString(),
        messageId: "msg_01Stream:0",
        text: "The user wants ",
        thinking: true,
      },
      {
        type: "text_delta",
        at: NOW.toISOString(),
        messageId: "msg_01Stream:0",
        text: "one word.",
        thinking: true,
      },
      { type: "text_delta", at: NOW.toISOString(), messageId: "msg_01Stream:1", text: "o" },
      { type: "text_delta", at: NOW.toISOString(), messageId: "msg_01Stream:1", text: "k" },
    ]);

    const message = events.find((e) => e.type === "message");
    expect(message).toEqual({
      type: "message",
      at: NOW.toISOString(),
      text: "ok",
      messageId: "msg_01Stream:1",
    });
    expect(events.indexOf(message as WorkerEvent)).toBeGreaterThan(
      events.lastIndexOf(deltas.at(-1) as WorkerEvent),
    );

    const activities = events.filter((e) => e.type === "activity");
    expect(activities).toEqual([
      {
        type: "activity",
        at: NOW.toISOString(),
        kind: "tool_use",
        summary: "Bash: ls",
        callId: "toolu_bash_1",
        toolRunning: true,
      },
      {
        type: "activity",
        at: NOW.toISOString(),
        kind: "tool_progress",
        summary: "Bash running (2s)",
        callId: "toolu_bash_1",
        toolRunning: true,
      },
      {
        type: "activity",
        at: NOW.toISOString(),
        kind: "tool_result",
        summary: "Bash finished",
        callId: "toolu_bash_1",
        toolRunning: false,
      },
    ]);
  });

  test("streamText unset/false emits zero text_delta events and omits messageId while keeping callId", () => {
    const sessionId = "11111111-2222-4333-8444-555555555555";
    const lines = makeClaudeStreamingLines(sessionId);
    const mapper = new ClaudeStreamMapper(() => NOW);
    const events = lines.flatMap((line) => mapper.handleLine(line));

    expect(events.some((e) => e.type === "text_delta")).toBe(false);
    expect(events.find((e) => e.type === "message")).toEqual({
      type: "message",
      at: NOW.toISOString(),
      text: "ok",
    });
    const activities = events.filter((e) => e.type === "activity");
    expect(activities.map((a) => [a.kind, a.callId])).toEqual([
      ["tool_use", "toolu_bash_1"],
      ["tool_progress", "toolu_bash_1"],
      ["tool_result", "toolu_bash_1"],
    ]);
  });

  test("ClaudeStreamMapper reports abandoned_blocks and binds retried message to its own block", () => {
    const session = "11111111-2222-4333-8444-555555555555";
    const stream = (event: unknown, extra: Record<string, unknown> = {}) =>
      JSON.stringify({
        type: "stream_event",
        event,
        parent_tool_use_id: null,
        session_id: session,
        ...extra,
      });
    const lines = [
      JSON.stringify({ type: "system", subtype: "init", session_id: session }),
      stream({ type: "message_start", message: { id: "msg_A" } }),
      stream({
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "Cut " },
      }),
      stream(
        { type: "message_stop" },
        { abandoned_blocks: { api_message_id: "msg_A", from_block_index: 0 } },
      ),
      stream({ type: "message_start", message: { id: "msg_B" } }),
      stream({
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "Retried." },
      }),
      JSON.stringify({
        type: "assistant",
        message: { id: "msg_B", content: [{ type: "text", text: "Retried." }] },
        parent_tool_use_id: null,
        session_id: session,
      }),
    ];
    const mapper = new ClaudeStreamMapper(() => NOW, { streamText: true });
    const events = lines.flatMap((line) => mapper.handleLine(line));

    expect(events.find((e) => e.type === "activity")).toEqual({
      type: "activity",
      at: NOW.toISOString(),
      kind: "response_abandoned",
      summary: "msg_A:0",
      toolRunning: false,
    });
    expect(events.find((e) => e.type === "message")).toEqual({
      type: "message",
      at: NOW.toISOString(),
      text: "Retried.",
      messageId: "msg_B:0",
    });
  });
});

// ---------------------------------------------------------------------------
// Codex adapter
// ---------------------------------------------------------------------------

function afterTurnStarted(script: FixtureEntry[], extra: Json[]): FixtureEntry[] {
  const index = script.findIndex((e) => e.msg.method === "turn/started");
  return [
    ...script.slice(0, index + 1),
    ...extra.map((msg): FixtureEntry => ({ dir: "in", msg })),
    ...script.slice(index + 1),
  ];
}

function codexDeltaIds(script: FixtureEntry[]): { threadId: string; turnId: string } {
  const delta = script.find((e) => e.msg.method === "item/agentMessage/delta");
  return { threadId: delta?.msg.params.threadId, turnId: delta?.msg.params.turnId };
}

function buildCodexStreamingScript(): FixtureEntry[] {
  const script = loadFixture("turn-ok");
  const ids = codexDeltaIds(script);
  return afterTurnStarted(script, [
    {
      method: "item/started",
      params: { ...ids, item: { type: "reasoning", id: "rs_1" } },
    },
    {
      method: "item/reasoning/summaryTextDelta",
      params: { ...ids, itemId: "rs_1", delta: "Weighing ", summaryIndex: 0 },
    },
    {
      method: "item/reasoning/summaryTextDelta",
      params: { ...ids, itemId: "rs_1", delta: "it.", summaryIndex: 0 },
    },
    {
      method: "item/reasoning/summaryTextDelta",
      params: { ...ids, itemId: "rs_1", delta: "**Planning**", summaryIndex: 1 },
    },
    // Suppressed because summary already started for rs_1.
    {
      method: "item/reasoning/textDelta",
      params: { ...ids, itemId: "rs_1", delta: "raw ignored", contentIndex: 0 },
    },
    // Raw first, then summary on a separate reasoning item.
    {
      method: "item/reasoning/textDelta",
      params: { ...ids, itemId: "rs_2", delta: "Raw.", contentIndex: 0 },
    },
    {
      method: "item/reasoning/summaryTextDelta",
      params: { ...ids, itemId: "rs_2", delta: "Summary.", summaryIndex: 0 },
    },
    {
      method: "item/completed",
      params: { ...ids, item: { type: "reasoning", id: "rs_1" } },
    },
    // Tool start & completion carry matching callId.
    {
      method: "item/started",
      params: {
        ...ids,
        item: { type: "commandExecution", id: "cmd_42", command: "npm test" },
      },
    },
    {
      method: "item/completed",
      params: {
        ...ids,
        item: { type: "commandExecution", id: "cmd_42", command: "npm test" },
      },
    },
    // Stale turn delta & empty delta are ignored.
    {
      method: "item/agentMessage/delta",
      params: { ...ids, turnId: "old-turn", itemId: "msg_old", delta: "stale" },
    },
    {
      method: "item/agentMessage/delta",
      params: { ...ids, itemId: "msg_empty", delta: "" },
    },
  ]);
}

describe("Codex adapter streaming & callId", () => {
  const RECORDED_ITEM = "msg_00e9285660466b42016afa983738a487d088642983d7cf76a3";

  test("streamText: true emits reasoning + answer deltas, matching messageId, and tool callId", async () => {
    const { spawn } = codexFakeSpawn(() => new FakeAppServer(buildCodexStreamingScript()));
    const adapter = createCodexAdapter({
      executable: "codex",
      env: { PATH: "" },
      spawn,
      now: () => NOW,
      shutdownGraceMs: 50,
    });

    const events = await collect(adapter.startRun(runInput({ streamText: true })));
    const deltas = events.filter((e) => e.type === "text_delta");
    expect(deltas).toEqual([
      {
        type: "text_delta",
        at: NOW.toISOString(),
        messageId: "rs_1:reasoning",
        text: "Weighing ",
        thinking: true,
      },
      {
        type: "text_delta",
        at: NOW.toISOString(),
        messageId: "rs_1:reasoning",
        text: "it.",
        thinking: true,
      },
      {
        type: "text_delta",
        at: NOW.toISOString(),
        messageId: "rs_1:reasoning",
        text: "\n\n**Planning**",
        thinking: true,
      },
      {
        type: "text_delta",
        at: NOW.toISOString(),
        messageId: "rs_2:reasoning",
        text: "Raw.",
        thinking: true,
      },
      {
        type: "text_delta",
        at: NOW.toISOString(),
        messageId: "rs_2:reasoning",
        text: "\n\nSummary.",
        thinking: true,
      },
      { type: "text_delta", at: NOW.toISOString(), messageId: RECORDED_ITEM, text: "ok" },
    ]);

    const message = events.find((e) => e.type === "message");
    expect(message).toEqual({
      type: "message",
      at: NOW.toISOString(),
      text: "ok",
      messageId: RECORDED_ITEM,
    });
    expect(events.indexOf(message as WorkerEvent)).toBeGreaterThan(
      events.lastIndexOf(deltas.at(-1) as WorkerEvent),
    );

    const cmdStart = events.find((e) => e.type === "activity" && e.kind === "commandExecution");
    const cmdEnd = events.find(
      (e) => e.type === "activity" && e.kind === "commandExecution_completed",
    );
    expect(cmdStart).toEqual({
      type: "activity",
      at: NOW.toISOString(),
      kind: "commandExecution",
      summary: "npm test",
      callId: "cmd_42",
      toolRunning: true,
    });
    expect(cmdEnd).toEqual({
      type: "activity",
      at: NOW.toISOString(),
      kind: "commandExecution_completed",
      summary: "npm test",
      callId: "cmd_42",
      toolRunning: false,
    });
    // Non-tool items (reasoning) do not carry callId.
    const reasoningStart = events.find((e) => e.type === "activity" && e.kind === "reasoning");
    expect(reasoningStart).toEqual({
      type: "activity",
      at: NOW.toISOString(),
      kind: "reasoning",
      toolRunning: false,
    });
  });

  test("streamText unset/false emits zero text_delta events and omits messageId while keeping callId", async () => {
    const { spawn } = codexFakeSpawn(() => new FakeAppServer(buildCodexStreamingScript()));
    const adapter = createCodexAdapter({
      executable: "codex",
      env: { PATH: "" },
      spawn,
      now: () => NOW,
      shutdownGraceMs: 50,
    });

    const events = await collect(adapter.startRun(runInput()));
    expect(events.some((e) => e.type === "text_delta")).toBe(false);
    expect(events.find((e) => e.type === "message")).toEqual({
      type: "message",
      at: NOW.toISOString(),
      text: "ok",
    });
    const cmdStart = events.find((e) => e.type === "activity" && e.kind === "commandExecution");
    const cmdEnd = events.find(
      (e) => e.type === "activity" && e.kind === "commandExecution_completed",
    );
    expect(cmdStart).toMatchObject({ callId: "cmd_42", toolRunning: true });
    expect(cmdEnd).toMatchObject({ callId: "cmd_42", toolRunning: false });
  });
});

// ---------------------------------------------------------------------------
// Antigravity (agy) adapter
// ---------------------------------------------------------------------------

interface FakeAcpMsg {
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
}

class FakeAcpServer extends EventEmitter implements AgyChild {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = 51515;
  private buffer = "";
  private closed = false;

  constructor(private readonly onPrompt: (msg: FakeAcpMsg, server: FakeAcpServer) => void) {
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
        const msg = JSON.parse(line) as FakeAcpMsg;
        if (msg.method === "initialize") {
          this.send({ id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === "session/new") {
          this.send({ id: msg.id, result: { sessionId: "sess-agy-stream", configOptions: [] } });
        } else if (msg.method === "session/prompt") {
          this.onPrompt(msg, this);
        }
      }
    });
    this.stdin.on("end", () => this.exit(0));
  }

  send(payload: Record<string, unknown>): void {
    if (this.closed) return;
    this.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`);
  }

  update(update: Record<string, unknown>): void {
    this.send({
      method: "session/update",
      params: { sessionId: "sess-agy-stream", update },
    });
  }

  kill(signal?: NodeJS.Signals): boolean {
    this.exit(null, signal ?? "SIGTERM");
    return true;
  }

  exit(code: number | null, signal: NodeJS.Signals | null = null): void {
    if (this.closed) return;
    this.closed = true;
    setImmediate(() => {
      this.stdout.end();
      this.stderr.end();
      this.emit("exit", code, signal);
    });
  }
}

function replayAgyTurn(msg: FakeAcpMsg, s: FakeAcpServer): void {
  s.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Plan " } });
  s.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "first." } });
  s.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Step " } });
  s.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "1." } });
  s.update({
    sessionUpdate: "tool_call",
    toolCallId: "tc-1",
    name: "call_mcp_tool",
    status: "in_progress",
    args: { ServerName: "preston", ToolName: "status" },
  });
  s.update({
    sessionUpdate: "tool_call_update",
    toolCallId: "tc-1",
    name: "call_mcp_tool",
    status: "completed",
    args: { ServerName: "preston", ToolName: "status" },
  });
  s.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "All " } });
  s.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done!" } });
  s.send({ id: msg.id, result: { stopReason: "end_turn" } });
}

describe("Antigravity adapter streaming & callId", () => {
  test("streamText: true emits thought + message deltas across tool segments with matching messageId & callId", async () => {
    const adapter = createAgyAdapter({
      env: { PATH: "" },
      now: () => NOW,
      shutdownGraceMs: 50,
      spawn: () => new FakeAcpServer(replayAgyTurn),
    });

    const events = await collect(adapter.startRun(runInput({ streamText: true })));
    const deltas = events.filter((e) => e.type === "text_delta");
    expect(deltas).toEqual([
      {
        type: "text_delta",
        at: NOW.toISOString(),
        messageId: "agy-thought-1",
        text: "Plan ",
        thinking: true,
      },
      {
        type: "text_delta",
        at: NOW.toISOString(),
        messageId: "agy-thought-1",
        text: "first.",
        thinking: true,
      },
      { type: "text_delta", at: NOW.toISOString(), messageId: "agy-msg-2", text: "Step " },
      { type: "text_delta", at: NOW.toISOString(), messageId: "agy-msg-2", text: "1." },
      { type: "text_delta", at: NOW.toISOString(), messageId: "agy-msg-3", text: "All " },
      { type: "text_delta", at: NOW.toISOString(), messageId: "agy-msg-3", text: "done!" },
    ]);

    expect(events.filter((e) => e.type === "message")).toEqual([
      { type: "message", at: NOW.toISOString(), text: "Step 1.", messageId: "agy-msg-2" },
      { type: "message", at: NOW.toISOString(), text: "All done!", messageId: "agy-msg-3" },
    ]);

    const toolEvents = events.filter(
      (e) => e.type === "activity" && e.kind.startsWith("call_mcp_tool"),
    );
    expect(toolEvents).toEqual([
      {
        type: "activity",
        at: NOW.toISOString(),
        kind: "call_mcp_tool",
        summary: "preston.status",
        callId: "tc-1",
        toolRunning: true,
      },
      {
        type: "activity",
        at: NOW.toISOString(),
        kind: "call_mcp_tool_completed",
        summary: "preston.status",
        callId: "tc-1",
        toolRunning: false,
      },
    ]);
  });

  test("streamText unset/false emits zero text_delta events and omits messageId while keeping callId", async () => {
    const adapter = createAgyAdapter({
      env: { PATH: "" },
      now: () => NOW,
      shutdownGraceMs: 50,
      spawn: () => new FakeAcpServer(replayAgyTurn),
    });

    const events = await collect(adapter.startRun(runInput()));
    expect(events.some((e) => e.type === "text_delta")).toBe(false);
    expect(events.filter((e) => e.type === "message")).toEqual([
      { type: "message", at: NOW.toISOString(), text: "Step 1." },
      { type: "message", at: NOW.toISOString(), text: "All done!" },
    ]);
    expect(
      events.filter((e) => e.type === "activity" && e.kind.startsWith("call_mcp_tool")),
    ).toEqual([
      expect.objectContaining({ kind: "call_mcp_tool", callId: "tc-1", toolRunning: true }),
      expect.objectContaining({
        kind: "call_mcp_tool_completed",
        callId: "tc-1",
        toolRunning: false,
      }),
    ]);
  });
});

// ---------------------------------------------------------------------------
// Fake adapter
// ---------------------------------------------------------------------------

describe("Fake adapter streaming & callId", () => {
  const tools: ToolClient = {
    describe: () => ({ role: "worker", tools: [] }),
    async call(_token, name) {
      if (name === "fails") return { text: "boom", isError: true };
      return { text: `${name} ok` };
    },
  };

  test("supports textDelta, messageId reconciliation, and paired callId tool activities", async () => {
    const home = makeTempDir("preston-fake-stream-");
    let releaseSlow!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    const gated: ToolClient = {
      ...tools,
      async call(token, name, args) {
        if (name === "slow") await gate;
        return tools.call(token, name, args);
      },
    };

    const adapter = createFakeAdapter({
      home,
      clock: new ManualClock(NOW.getTime()),
      tools: gated,
      scenario: {
        worker: async (turn) => {
          turn.textDelta("Hmm", "m1:t", true);
          turn.textDelta("Hello ", "m1");
          turn.textDelta("world", "m1");
          turn.message("Hello world", "m1");
          const slow = turn.callTool("slow");
          await turn.callTool("fails").catch(() => {});
          releaseSlow();
          await slow;
          return "done";
        },
      },
    });

    const events = await collect(
      adapter.startRun(
        runInput({
          workdir: home,
          streamText: true,
          mcp: { command: "preston", args: ["mcp", "--token", "t0k"] },
        }),
      ),
    );
    const shapes = events.slice(1).map(({ at: _at, ...rest }) => rest);
    expect(shapes).toEqual([
      { type: "text_delta", messageId: "m1:t", text: "Hmm", thinking: true },
      { type: "text_delta", messageId: "m1", text: "Hello " },
      { type: "text_delta", messageId: "m1", text: "world" },
      { type: "message", text: "Hello world", messageId: "m1" },
      { type: "activity", kind: "tool:slow", callId: "fake-call-1", toolRunning: true },
      { type: "activity", kind: "tool:fails", callId: "fake-call-2", toolRunning: true },
      {
        type: "activity",
        kind: "tool_result",
        summary: "fails failed",
        callId: "fake-call-2",
        toolRunning: true,
      },
      {
        type: "activity",
        kind: "tool_result",
        summary: "slow finished",
        callId: "fake-call-1",
        toolRunning: false,
      },
      { type: "completed", finalText: "done" },
      { type: "exited", code: 0 },
    ]);
  });
});
