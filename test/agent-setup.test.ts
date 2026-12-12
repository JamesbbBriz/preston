import { afterEach, describe, expect, test } from "vitest";
import { setLanguage } from "../src/i18n/index.js";
import type { SetupState } from "../src/setup/setup.js";
import { defaultCoordinator } from "../src/setup/setup.js";
import { chooseAgents } from "../src/terminal/conversation.js";
import { fakeAdapterFactory } from "../src/workers/fake/index.js";
import { startPreston } from "./support/harness.js";

afterEach(() => setLanguage("en"));

const LABELS = { claude: "Claude Code", codex: "Codex", agy: "Antigravity" };

const state = (installed: (keyof typeof LABELS)[]): SetupState => ({
  needsAgents: true,
  complete: false,
  language: "en",
  unfinished: [],
  agents: (["claude", "codex", "agy"] as const).map((agent) => ({
    agent,
    label: LABELS[agent],
    installed: installed.includes(agent),
  })),
});

/** Answers each question in turn, remembering what was asked. */
function user(...answers: string[]) {
  const asked: string[] = [];
  const printed: string[] = [];
  const rl = {
    question: (q: string, cb: (answer: string) => void) => {
      asked.push(q);
      cb(answers.shift() ?? "");
    },
  };
  return { rl, asked, printed, print: (t: string) => printed.push(t) };
}

describe("which agent does Preston's thinking", () => {
  test("Codex is the default when it is among the agents used", () => {
    expect(defaultCoordinator(["claude", "codex"])).toBe("codex");
    expect(defaultCoordinator(["codex"])).toBe("codex");
    expect(defaultCoordinator(["claude"])).toBe("claude");
    expect(defaultCoordinator(["agy", "claude"])).toBe("claude");
    expect(defaultCoordinator(["agy"])).toBeUndefined();
  });

  test("with several agents and all of them in use, the user is asked, and Enter picks Codex", async () => {
    const u = user("", "", ""); // language, use all, thinker
    const choice = await chooseAgents(state(["claude", "codex"]), u.rl, u.print, "en_US.UTF-8");
    expect(choice).toMatchObject({
      agents: ["claude", "codex"],
      balanceByQuota: true,
      coordinator: "codex",
    });
    expect(u.asked.at(-1)).toBe(
      "Which agent should do Preston's own thinking (understanding you and planning)? 1) Codex (recommended)  2) Claude Code [1] ",
    );
  });

  test("the user can prefer Claude Code, and a wrong answer is asked again", async () => {
    const u = user("", "", "9", "2");
    const choice = await chooseAgents(state(["claude", "codex"]), u.rl, u.print, "en_US.UTF-8");
    expect(choice?.coordinator).toBe("claude");
    expect(u.printed.some((t) => t.includes("number from 1 to 2"))).toBe(true);
  });

  test("a single agent is not asked who thinks: it thinks", async () => {
    const one = user("", "");
    const choice = await chooseAgents(state(["claude"]), one.rl, one.print, "en_US.UTF-8");
    expect(choice).toMatchObject({ agents: ["claude"] });
    expect(choice?.coordinator).toBeUndefined();
    expect(one.asked).toHaveLength(2);
  });

  test("choosing just one of two agents does not ask either", async () => {
    const u = user("", "n", "2"); // language, not all, pick Claude
    const choice = await chooseAgents(state(["claude", "codex"]), u.rl, u.print, "en_US.UTF-8");
    expect(choice).toMatchObject({ agents: ["codex"], balanceByQuota: false });
    expect(u.asked).toHaveLength(3);
  });

  test("Antigravity shares the work but is never offered the thinking", async () => {
    const both = user("", "", "");
    const all = await chooseAgents(state(["claude", "codex", "agy"]), both.rl, both.print, "en_US");
    expect(all).toMatchObject({ agents: ["claude", "codex", "agy"], coordinator: "codex" });
    expect(both.asked.at(-1)).not.toContain("Antigravity");

    // Only one of them can think, so there is nothing to ask.
    const one = user("", "");
    const pair = await chooseAgents(state(["claude", "agy"]), one.rl, one.print, "en_US");
    expect(pair).toMatchObject({ agents: ["claude", "agy"], coordinator: "claude" });
    expect(one.asked).toHaveLength(2);

    // Declining to use both leaves the one that can work alone.
    const alone = user("", "n", "");
    const single = await chooseAgents(state(["claude", "agy"]), alone.rl, alone.print, "en_US");
    expect(single).toMatchObject({ agents: ["claude"], balanceByQuota: false });
  });

  test("with only Antigravity installed, the user is told what else is needed", async () => {
    const u = user("");
    expect(await chooseAgents(state(["agy"]), u.rl, u.print, "en_US")).toBeUndefined();
    expect(u.printed.join("\n")).toContain("needs Claude Code or Codex as well");
    expect(u.printed.join("\n")).toContain("https://claude.com/claude-code");
  });

  test("the question is in Chinese for a Chinese user", async () => {
    const u = user("2", "", "");
    await chooseAgents(state(["claude", "codex"]), u.rl, u.print, "en_US.UTF-8");
    expect(u.asked.at(-1)).toContain("由哪个助手负责 Preston 自己的思考");
    expect(u.asked.at(-1)).toContain("1) Codex（推荐）");
  });
});

describe("setup saves the choice", () => {
  test("the thinking agent is stored and must be one of the agents chosen", async () => {
    const p = await startPreston({ scenario: {}, config: {} });
    await expect(
      p.rt.setup.chooseAgents({ agents: ["fake"], balanceByQuota: false, coordinator: "codex" }),
    ).rejects.toThrow("Codex is not one of the agents chosen.");
    await p.rt.setup.chooseAgents({ agents: ["fake"], balanceByQuota: false });
    expect(p.rt.config.get().coordinator.agent).toBe("fake");
  });

  test("Antigravity is refused as the thinking agent in setup and in config", async () => {
    const agy = fakeAdapterFactory({ agent: "agy" });
    const p = await startPreston({ scenario: {}, config: {}, adapters: { agy: agy.factory } });
    await expect(
      p.rt.setup.chooseAgents({ agents: ["agy"], balanceByQuota: false }),
    ).rejects.toThrow("needs Claude Code or Codex");
    await expect(
      p.rt.setup.chooseAgents({
        agents: ["fake", "agy"],
        balanceByQuota: false,
        coordinator: "agy",
      }),
    ).rejects.toThrow("needs Claude Code or Codex");
    expect(() => p.rt.config.update({ coordinator: { agent: "agy" } } as never, "test")).toThrow(
      "Antigravity can only be a Worker",
    );
    expect(p.rt.config.get().coordinator.agent).toBeUndefined();
  });
});
