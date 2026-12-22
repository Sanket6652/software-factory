import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { HarnessEvent } from "../src/index.ts";
import {
  checkEventInvariants,
  FIXTURES_DIR,
  fixtureLines,
  fixtureScenario,
  loadManifest,
  replayTurn,
} from "../src/testkit/index.ts";
import { goldenPath, goldenReplay } from "./golden-replay.ts";

const ofType = <T extends HarnessEvent["type"]>(events: readonly HarnessEvent[], type: T) =>
  events.filter((e): e is Extract<HarnessEvent, { type: T }> => e.type === type);

describe("fixture manifest", () => {
  const scenarios = loadManifest().scenarios;

  it("marks every fixture as recorded or from docs, with a source", () => {
    expect(scenarios.length).toBeGreaterThan(10);
    for (const s of scenarios) {
      expect(["recorded", "from-docs"]).toContain(s.provenance);
      expect(s.source.length).toBeGreaterThan(10);
    }
    expect(scenarios.some((s) => s.harness === "claude-code" && s.provenance === "recorded")).toBe(
      true,
    );
    expect(scenarios.some((s) => s.harness === "codex")).toBe(true);
    expect(scenarios.some((s) => s.harness === "opencode")).toBe(true);
    expect(scenarios.some((s) => s.harness === "pi")).toBe(true);
  });

  it("marks every synthetic fixture in line 1 with its doc URL and read date", () => {
    const synthetic = scenarios.filter(
      (s) => s.harness === "opencode" || s.harness === "pi" || s.name === "goose/ask_question",
    );
    expect(synthetic.length).toBeGreaterThanOrEqual(10);
    for (const s of synthetic) {
      expect(s.provenance).toBe("from-docs");
      for (const turn of s.turns) {
        const firstLine = readFileSync(new URL(turn.stdout, `file://${FIXTURES_DIR}`), "utf8")
          .split("\n")[0]
          ?.trim();
        expect(firstLine).toMatch(/^# synthetic fixture .*https:\/\/.*\(read \d{4}-\d{2}-\d{2}\)/);
      }
    }
  });

  for (const scenario of scenarios) {
    scenario.turns.forEach((turn, i) => {
      it(`${scenario.name} turn ${i + 1} (${scenario.provenance}) maps to ${turn.expect.status}`, () => {
        const { events, state } = goldenReplay(scenario, i);
        expect(checkEventInvariants(events)).toEqual([]);
        expect(state.status).toBe(turn.expect.status);
        if (turn.expect.result !== undefined) expect(state.result).toBe(turn.expect.result);
        if (turn.expect.error !== undefined) expect(state.error?.code).toBe(turn.expect.error);
        expect(state.unknownLines).toBe(0);
        expect(state.malformedLines).toBe(0);
        // Golden file: the full event list, reviewed by eye when regenerated.
        const golden = JSON.parse(readFileSync(goldenPath(scenario.name, i), "utf8"));
        expect(events).toEqual(golden);
      });
    });
  }
});

describe("Claude Code stream-json mapping", () => {
  it("normalizes usage: cache reads and writes count as input", () => {
    const { state } = goldenReplay(fixtureScenario("claude/simple"), 0);
    expect(state.usage).toEqual({
      inputTokens: 3 + 2338 + 9455,
      outputTokens: 6,
      cacheReadTokens: 9455,
      cacheWriteTokens: 2338,
      reasoningTokens: 0,
    });
    expect(state.cost).toEqual({ usd: 0.011703, source: "reported" });
  });

  it("pairs streamed deltas with the completed block", () => {
    const { events } = goldenReplay(fixtureScenario("claude/command_output_streaming"), 0);
    const deltas = ofType(events, "message.delta").filter((e) => e.channel === "text");
    const completed = ofType(events, "message.completed").filter((e) => e.channel === "text");
    for (const message of completed) {
      const parts = deltas.filter((d) => d.messageId === message.messageId);
      if (parts.length > 0) expect(parts.map((p) => p.text).join("")).toBe(message.text);
    }
    expect(deltas.length).toBeGreaterThan(0);
  });

  it("derives file changes and commands from edit and Bash tools", () => {
    const { events } = goldenReplay(fixtureScenario("claude/edit_files"), 0);
    expect(ofType(events, "file.changed").map((e) => [e.path, e.kind])).toEqual([
      ["/workspace/repo/src/slug.ts", "add"],
      ["/workspace/repo/src/index.ts", "update"],
    ]);
    expect(ofType(events, "command.executed")).toMatchObject([
      { command: "bun test", exitCode: null, status: "failed" },
    ]);
    expect(ofType(events, "plan.updated")[0]?.items).toHaveLength(2);
  });

  it("records a denial from permission_denials, resolved without a human", () => {
    const { events, state } = goldenReplay(fixtureScenario("claude/tool_call_denied_write"), 0);
    expect(ofType(events, "permission.requested")).toMatchObject([
      { tool: "Write", resolution: { decision: "deny", decidedBy: "harness" } },
    ]);
    expect(state.status).toBe("completed");
  });

  it("a denial fails the turn when the policy says so", () => {
    const scenario = fixtureScenario("claude/tool_call_denied_write");
    const { state } = replayTurn({
      harness: "claude-code",
      lines: fixtureLines(scenario.turns[0]?.stdout ?? ""),
      permissions: { mode: "allowlist", allowTools: [], denyTools: [], onDenied: "fail-turn" },
    });
    expect(state.status).toBe("failed");
    expect(state.error?.code).toBe("permission_denied");
  });

  it("turns api_retry into non-fatal rate-limit errors and the result into a failed turn", () => {
    const { events, state } = goldenReplay(fixtureScenario("claude/usage_limit"), 0);
    const errors = ofType(events, "error");
    expect(errors.filter((e) => !e.error.fatal && e.error.code === "rate_limited")).toHaveLength(
      10,
    );
    expect(state.error).toMatchObject({
      code: "rate_limited",
      status: 429,
      retryable: true,
      fatal: true,
    });
    // The synthetic "API Error" text is not agent output.
    expect(ofType(events, "message.completed")).toHaveLength(0);
  });

  it("surfaces a question asked through the factory ask tool", () => {
    const { state, events } = goldenReplay(fixtureScenario("claude/ask_question"), 0);
    expect(state.question).toEqual({
      questionId: "toolu_01Ask",
      text: "Should the migration target Postgres 16 or 17?",
    });
    expect(ofType(events, "tool.started")[0]?.kind).toBe("question");
    expect(ofType(events, "turn.completed")[0]?.question).toEqual(state.question);
  });

  it("an interrupt holds back the harness terminal and reports interrupted", () => {
    const lines = fixtureLines("claude/simple.jsonl");
    const { state, events } = replayTurn({ harness: "claude-code", lines, interruptAfter: 4 });
    expect(state.status).toBe("interrupted");
    // Usage from the late result record is kept.
    expect(state.usage.outputTokens).toBe(6);
    expect(ofType(events, "turn.completed")).toHaveLength(1);
  });
});

describe("Codex exec --json mapping", () => {
  it("keeps OpenAI usage semantics: cached is a subset of input", () => {
    const { state } = goldenReplay(fixtureScenario("codex/tools"), 0);
    expect(state.usage).toEqual({
      inputTokens: 48211,
      outputTokens: 903,
      cacheReadTokens: 40960,
      cacheWriteTokens: 0,
      reasoningTokens: 512,
    });
    expect(state.cost).toEqual({ usd: null, source: "unknown" });
  });

  it("estimates cost from a price table when the model is priced", () => {
    const { state } = replayTurn({
      harness: "codex",
      lines: fixtureLines("codex/simple.jsonl"),
      model: "m",
      priceTable: { m: { inputPerMTok: 2, outputPerMTok: 10, cacheReadPerMTok: 0.5 } },
    });
    const expected = ((11234 - 9984) * 2 + 9984 * 0.5 + 12 * 10) / 1_000_000;
    expect(state.cost.source).toBe("estimated");
    expect(state.cost.usd).toBeCloseTo(expected, 12);
  });

  it("maps native exit codes, file changes, MCP calls and declines", () => {
    const { events } = goldenReplay(fixtureScenario("codex/tools"), 0);
    expect(ofType(events, "command.executed").map((e) => e.exitCode)).toEqual([0, 1]);
    expect(ofType(events, "file.changed").map((e) => e.kind)).toEqual(["add", "update"]);
    expect(ofType(events, "tool.started").map((e) => e.name)).toContain("mcp__github__get_issue");
    const declined = goldenReplay(fixtureScenario("codex/declined_command"), 0).events;
    expect(ofType(declined, "tool.completed")[0]?.status).toBe("denied");
    expect(ofType(declined, "permission.requested")).toHaveLength(1);
  });

  it("a mismatched resume id fails the turn", () => {
    const { state, stoppedAt } = replayTurn({
      harness: "codex",
      lines: fixtureLines("codex/multi_turn.turn2.jsonl"),
      resumeSessionId: "some-other-thread",
    });
    expect(stoppedAt).toBe(0);
    expect(state.error?.code).toBe("resume_mismatch");
  });
});

describe("OpenCode run --format json mapping", () => {
  it("normalizes usage across multiple steps and sums reported cost", () => {
    const { state, events } = goldenReplay(fixtureScenario("opencode/tools"), 0);
    // Step 1: input 2000 + read 12000 + write 800 = 14800; output 320 + reasoning 80 = 400; cost 0.015
    // Step 2: input 1000 + read 14940 + write 0 = 15940; output 140 + reasoning 20 = 160; cost 0.011
    expect(state.usage).toEqual({
      inputTokens: 14800 + 15940,
      outputTokens: 400 + 160,
      cacheReadTokens: 26940,
      cacheWriteTokens: 800,
      reasoningTokens: 100,
    });
    expect(state.cost.source).toBe("reported");
    expect(state.cost.usd).toBeCloseTo(0.026, 10);
    // Only one session.started even though there were two step_start records.
    expect(ofType(events, "session.started")).toHaveLength(1);
  });

  it("maps file changes, command exit codes, plans, MCP calls, denials and ask questions", () => {
    const { events } = goldenReplay(fixtureScenario("opencode/tools"), 0);
    expect(ofType(events, "file.changed").map((e) => [e.path, e.kind])).toEqual([
      ["/workspace/repo/src/slug.ts", "add"],
      ["/workspace/repo/src/index.ts", "update"],
    ]);
    expect(
      ofType(events, "command.executed").map((e) => [e.command, e.exitCode, e.status]),
    ).toEqual([
      ["git status -s", 0, "completed"],
      ["bun test", 1, "failed"],
    ]);
    expect(ofType(events, "plan.updated")[0]?.items).toHaveLength(2);
    expect(
      ofType(events, "tool.started").find((e) => e.name === "mcp__github__get_issue")?.kind,
    ).toBe("mcp");

    const denied = goldenReplay(fixtureScenario("opencode/denied_tool"), 0);
    expect(ofType(denied.events, "tool.completed")[0]?.status).toBe("denied");
    expect(ofType(denied.events, "permission.requested")).toMatchObject([
      { tool: "write", resolution: { decision: "deny", decidedBy: "harness" } },
    ]);
    expect(denied.state.status).toBe("completed");

    const failOnDeny = replayTurn({
      harness: "opencode",
      lines: fixtureLines("opencode/denied_tool.jsonl"),
      permissions: { mode: "allowlist", allowTools: [], denyTools: [], onDenied: "fail-turn" },
    });
    expect(failOnDeny.state.status).toBe("failed");
    expect(failOnDeny.state.error?.code).toBe("permission_denied");

    const ask = goldenReplay(fixtureScenario("opencode/ask_question"), 0);
    expect(ask.state.question).toEqual({
      questionId: "call_oc_ask",
      text: "Should the migration target Postgres 16 or 17?",
    });
    expect(ofType(ask.events, "turn.completed")[0]?.question).toEqual(ask.state.question);
  });

  it("keeps unknown OpenCode events raw and never crashes", () => {
    const unknownPayload = {
      type: "future_opencode_metric",
      sessionID: "ses_494719016ffe85dkDMj0FPRbHK",
      data: { latencyMs: 42 },
    };
    const lines = fixtureLines("opencode/simple.jsonl");
    const { events, state } = replayTurn({
      harness: "opencode",
      lines: [lines[0] ?? "", JSON.stringify(unknownPayload), ...lines.slice(1)],
    });
    expect(checkEventInvariants(events)).toEqual([]);
    expect(state.status).toBe("completed");
    expect(state.unknownLines).toBe(1);
    expect(ofType(events, "raw")).toMatchObject([
      { rawType: "future_opencode_metric", payload: unknownPayload },
    ]);
  });

  it("falls back to price-table cost estimation when step_finish omits cost", () => {
    const { state } = replayTurn({
      harness: "opencode",
      lines: [
        '{"type":"step_start","sessionID":"ses_nocost"}',
        '{"type":"text","sessionID":"ses_nocost","part":{"id":"p1","text":"hi"}}',
        '{"type":"step_finish","sessionID":"ses_nocost","part":{"reason":"stop","tokens":{"input":1000,"output":200,"cache":{"read":500,"write":0}}}}',
      ],
      model: "m",
      priceTable: { m: { inputPerMTok: 2, outputPerMTok: 10, cacheReadPerMTok: 0.5 } },
    });
    expect(state.cost.source).toBe("estimated");
    expect(state.cost.usd).toBeCloseTo((1000 * 2 + 500 * 0.5 + 200 * 10) / 1_000_000, 12);
  });
});

describe("Pi --mode json mapping", () => {
  it("pairs streamed deltas with completed messages and normalizes usage & cost", () => {
    const { events, state } = goldenReplay(fixtureScenario("pi/simple"), 0);
    const deltas = ofType(events, "message.delta").filter((e) => e.channel === "text");
    const completed = ofType(events, "message.completed").filter((e) => e.channel === "text");
    expect(deltas.map((d) => d.text).join("")).toBe("fixture simple ok");
    expect(deltas.every((d) => d.messageId === completed[0]?.messageId)).toBe(true);
    expect(state.usage).toEqual({
      inputTokens: 820 + 4100 + 320,
      outputTokens: 8,
      cacheReadTokens: 4100,
      cacheWriteTokens: 320,
      reasoningTokens: 0,
    });
    expect(state.cost).toEqual({ usd: 0.00501, source: "reported" });
  });

  it("accumulates multi-step usage, derives file changes, command exit codes, retries and questions", () => {
    const { events, state } = goldenReplay(fixtureScenario("pi/tools"), 0);
    expect(ofType(events, "file.changed").map((e) => [e.path, e.kind])).toEqual([
      ["/workspace/repo/src/slug.ts", "add"],
      ["/workspace/repo/src/index.ts", "update"],
    ]);
    expect(
      ofType(events, "command.executed").map((e) => [e.command, e.exitCode, e.status]),
    ).toEqual([
      ["git status -s", 0, "completed"],
      ["bun test", 1, "failed"],
    ]);
    expect(state.usage).toEqual({
      inputTokens: 1500 + 6000 + 500 + (400 + 7740) + (300 + 8200),
      outputTokens: 240 + 80 + 30,
      cacheReadTokens: 6000 + 7740 + 8200,
      cacheWriteTokens: 500,
      reasoningTokens: 0,
    });
    expect(state.cost.source).toBe("reported");
    expect(state.cost.usd).toBeCloseTo(0.011775 + 0.004722 + 0.00381, 10);

    const errRun = goldenReplay(fixtureScenario("pi/error"), 0);
    const nonFatal = ofType(errRun.events, "error").filter((e) => !e.error.fatal);
    expect(nonFatal).toHaveLength(1);
    expect(nonFatal[0]?.error.code).toBe("rate_limited");
    expect(errRun.state.error).toMatchObject({ code: "auth_failed", fatal: true });

    const ask = goldenReplay(fixtureScenario("pi/ask_question"), 0);
    expect(ask.state.question).toEqual({
      questionId: "call_pi_ask",
      text: "Should the migration target Postgres 16 or 17?",
    });
  });

  it("keeps unknown Pi top-level events and unknown message_update deltas raw without crashing", () => {
    const unknownTop = { type: "custom_extension_event", payload: { ok: true } };
    const unknownDelta = {
      type: "message_update",
      assistantMessageEvent: { type: "audio_delta", chunk: "abc" },
    };
    const lines = fixtureLines("pi/simple.jsonl");
    const { events, state } = replayTurn({
      harness: "pi",
      lines: [
        lines[0] ?? "",
        JSON.stringify(unknownTop),
        JSON.stringify(unknownDelta),
        ...lines.slice(1),
      ],
    });
    expect(checkEventInvariants(events)).toEqual([]);
    expect(state.status).toBe("completed");
    expect(state.unknownLines).toBe(2);
    expect(ofType(events, "raw")).toMatchObject([
      { rawType: "custom_extension_event", payload: unknownTop },
      { rawType: "message_update", payload: unknownDelta },
    ]);
  });
});

describe("turn tracker edge cases", () => {
  it("counts unknown Codex records without publishing them", () => {
    const { events, state } = replayTurn({
      harness: "codex",
      lines: [
        "garbage",
        '{"type":"thread.started","thread_id":"t1"}',
        '{"no":"type"}',
        '{"type":"future.event"}',
      ],
    });
    expect(state.malformedLines).toBe(2);
    expect(state.unknownLines).toBe(1);
    expect(ofType(events, "raw")).toEqual([]);
    expect(state.error?.code).toBe("no_terminal_event");
    expect(checkEventInvariants(events)).toEqual([]);
  });

  it("closes tools left open and synthesizes a missing start", () => {
    const { events } = replayTurn({
      harness: "codex",
      lines: [
        '{"type":"item.started","item":{"id":"a","type":"command_execution","command":"sleep 9","status":"in_progress"}}',
        '{"type":"item.completed","item":{"id":"b","type":"web_search","query":"q"}}',
      ],
      outcome: { kind: "exited", exit: { code: null, signal: "SIGKILL" } },
    });
    expect(checkEventInvariants(events)).toEqual([]);
    expect(ofType(events, "tool.completed").find((e) => e.callId === "a")?.status).toBe(
      "cancelled",
    );
    expect(ofType(events, "error")[0]?.error.code).toBe("harness_crashed");
  });

  it("spawn failure is a failed turn, not an exception", () => {
    const { state } = replayTurn({
      harness: "claude-code",
      lines: [],
      outcome: { kind: "spawn_failed", message: "ENOENT" },
    });
    expect(state.error?.code).toBe("spawn_failed");
  });
});

it("counts unknown Claude records without publishing them", () => {
  const { events, state } = replayTurn({
    harness: "claude-code",
    lines: fixtureLines("claude/unknown.synthetic.jsonl"),
  });
  expect(state.unknownLines).toBe(1);
  expect(state.status).toBe("completed");
  expect(ofType(events, "raw")).toEqual([]);
});
