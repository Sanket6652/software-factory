/**
 * The conformance subject for the thin exec driver: each scenario is a
 * fixture replayed by the fake harness, with knobs, run as a real child
 * process through a `ProcessRunner`.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PriceTable, SessionSpec } from "../driver.ts";
import { createExecDriver } from "../exec-driver.ts";
import { gooseProtocol } from "../goose.ts";
import { createLocalProcessRunner } from "../local-runner.ts";
import { DEFAULT_PERMISSION_POLICY } from "../permission.ts";
import type { ProcessRunner } from "../process.ts";
import { claudeCodeProtocol, codexProtocol, opencodeProtocol, piProtocol } from "../protocols.ts";
import type { ConformanceScenario, ConformanceSubject, ScenarioSetup } from "./conformance.ts";
import { FAKE_HARNESS_PATH, type FixtureScenario, fixtureScenario } from "./fixtures.ts";

/** Made-up prices for a made-up model, so cost estimation has something to work on. */
export const TEST_PRICE_TABLE: PriceTable = {
  "gpt-test-model": { inputPerMTok: 1, outputPerMTok: 8, cacheReadPerMTok: 0.1 },
};

interface ScenarioPlan {
  readonly fixture: string;
  readonly knobs?: Readonly<Record<string, string>>;
  readonly idleTimeoutMs?: number;
}

const CLAUDE_PLANS: Record<ConformanceScenario, ScenarioPlan> = {
  simple: { fixture: "claude/simple" },
  tools: { fixture: "claude/edit_files" },
  multi_turn: { fixture: "claude/multi_turn" },
  // Lines 0-1 are SessionStart hook records, line 2 is system/init.
  hang: { fixture: "claude/simple", knobs: { FAKE_HARNESS_HANG_AFTER: "3" } },
  hang_ignoring_signals: {
    fixture: "claude/simple",
    knobs: { FAKE_HARNESS_HANG_AFTER: "3", FAKE_HARNESS_IGNORE_SIGNALS: "1" },
  },
  crash: {
    fixture: "claude/edit_files",
    knobs: {
      FAKE_HARNESS_CRASH_AFTER: "10",
      FAKE_HARNESS_CRASH_PARTIAL: "1",
      FAKE_HARNESS_CRASH_CODE: "1",
    },
  },
  malformed: {
    fixture: "claude/simple",
    knobs: { FAKE_HARNESS_MALFORMED_AT: "1,3", FAKE_HARNESS_CHUNK_BYTES: "97" },
  },
  stall: { fixture: "claude/simple", knobs: { FAKE_HARNESS_HANG_AFTER: "3" }, idleTimeoutMs: 300 },
  error_result: { fixture: "claude/result_is_error" },
};

const CODEX_PLANS: Record<ConformanceScenario, ScenarioPlan> = {
  simple: { fixture: "codex/simple" },
  tools: { fixture: "codex/tools" },
  multi_turn: { fixture: "codex/multi_turn" },
  hang: { fixture: "codex/tools", knobs: { FAKE_HARNESS_HANG_AFTER: "4" } },
  hang_ignoring_signals: {
    fixture: "codex/tools",
    knobs: { FAKE_HARNESS_HANG_AFTER: "4", FAKE_HARNESS_IGNORE_SIGNALS: "1" },
  },
  crash: {
    fixture: "codex/tools",
    knobs: {
      FAKE_HARNESS_CRASH_AFTER: "6",
      FAKE_HARNESS_CRASH_PARTIAL: "1",
      FAKE_HARNESS_CRASH_CODE: "1",
    },
  },
  malformed: {
    fixture: "codex/simple",
    knobs: { FAKE_HARNESS_MALFORMED_AT: "2", FAKE_HARNESS_CHUNK_BYTES: "13" },
  },
  stall: { fixture: "codex/simple", knobs: { FAKE_HARNESS_HANG_AFTER: "1" }, idleTimeoutMs: 300 },
  error_result: { fixture: "codex/turn_failed" },
};

const OPENCODE_PLANS: Record<ConformanceScenario, ScenarioPlan> = {
  simple: { fixture: "opencode/simple" },
  tools: { fixture: "opencode/tools" },
  multi_turn: { fixture: "opencode/multi_turn" },
  hang: { fixture: "opencode/tools", knobs: { FAKE_HARNESS_HANG_AFTER: "2" } },
  hang_ignoring_signals: {
    fixture: "opencode/tools",
    knobs: { FAKE_HARNESS_HANG_AFTER: "2", FAKE_HARNESS_IGNORE_SIGNALS: "1" },
  },
  crash: {
    fixture: "opencode/tools",
    knobs: {
      FAKE_HARNESS_CRASH_AFTER: "4",
      FAKE_HARNESS_CRASH_PARTIAL: "1",
      FAKE_HARNESS_CRASH_CODE: "1",
    },
  },
  malformed: {
    fixture: "opencode/simple",
    knobs: { FAKE_HARNESS_MALFORMED_AT: "1", FAKE_HARNESS_CHUNK_BYTES: "29" },
  },
  stall: {
    fixture: "opencode/simple",
    knobs: { FAKE_HARNESS_HANG_AFTER: "1" },
    idleTimeoutMs: 300,
  },
  error_result: { fixture: "opencode/error" },
};

const PI_PLANS: Record<ConformanceScenario, ScenarioPlan> = {
  simple: { fixture: "pi/simple" },
  tools: { fixture: "pi/tools" },
  multi_turn: { fixture: "pi/multi_turn" },
  hang: { fixture: "pi/tools", knobs: { FAKE_HARNESS_HANG_AFTER: "3" } },
  hang_ignoring_signals: {
    fixture: "pi/tools",
    knobs: { FAKE_HARNESS_HANG_AFTER: "3", FAKE_HARNESS_IGNORE_SIGNALS: "1" },
  },
  crash: {
    fixture: "pi/tools",
    knobs: {
      FAKE_HARNESS_CRASH_AFTER: "8",
      FAKE_HARNESS_CRASH_PARTIAL: "1",
      FAKE_HARNESS_CRASH_CODE: "1",
    },
  },
  malformed: {
    fixture: "pi/simple",
    knobs: { FAKE_HARNESS_MALFORMED_AT: "2,4", FAKE_HARNESS_CHUNK_BYTES: "37" },
  },
  stall: { fixture: "pi/simple", knobs: { FAKE_HARNESS_HANG_AFTER: "1" }, idleTimeoutMs: 300 },
  error_result: { fixture: "pi/error" },
};

const GOOSE_PLANS: Record<ConformanceScenario, ScenarioPlan> = {
  simple: { fixture: "goose/simple" },
  tools: { fixture: "goose/tools" },
  multi_turn: { fixture: "goose/multi_turn" },
  hang: { fixture: "goose/tools", knobs: { FAKE_HARNESS_HANG_AFTER: "2" } },
  hang_ignoring_signals: {
    fixture: "goose/tools",
    knobs: { FAKE_HARNESS_HANG_AFTER: "2", FAKE_HARNESS_IGNORE_SIGNALS: "1" },
  },
  crash: {
    fixture: "goose/tools",
    knobs: {
      FAKE_HARNESS_CRASH_AFTER: "4",
      FAKE_HARNESS_CRASH_PARTIAL: "1",
      FAKE_HARNESS_CRASH_CODE: "1",
    },
  },
  malformed: {
    fixture: "goose/simple",
    knobs: { FAKE_HARNESS_MALFORMED_AT: "1", FAKE_HARNESS_CHUNK_BYTES: "29" },
  },
  stall: { fixture: "goose/simple", knobs: { FAKE_HARNESS_HANG_AFTER: "1" }, idleTimeoutMs: 300 },
  error_result: { fixture: "goose/error" },
};

export interface FakeExecSubjectOptions {
  readonly runner?: ProcessRunner;
  /** Stage the fake harness at the execution site and return paths as seen there. */
  readonly workspace?: (fixture: FixtureScenario) => Promise<FakeExecWorkspace>;
  /** Gap between escalating signals. Default 300 ms, to keep the suite fast. */
  readonly signalGraceMs?: number;
}

interface FakeExecWorkspace {
  readonly runner: ProcessRunner;
  readonly command: { path: string; prefixArgs: readonly string[] };
  readonly cwd: string;
  readonly env: SessionSpec["env"];
  readonly configDir: string;
  readonly cleanup: NonNullable<ScenarioSetup["cleanup"]>;
}

function localWorkspace(runner = createLocalProcessRunner()): FakeExecWorkspace {
  const dir = mkdtempSync(join(tmpdir(), "sf-p0-03-"));
  return {
    runner,
    command: { path: process.execPath, prefixArgs: [FAKE_HARNESS_PATH] },
    cwd: dir,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir },
    configDir: join(dir, "config"),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export function fakeExecSubject(
  harness: "claude-code" | "codex" | "opencode" | "pi" | "goose",
  options: FakeExecSubjectOptions = {},
): ConformanceSubject {
  const plans =
    harness === "claude-code"
      ? CLAUDE_PLANS
      : harness === "codex"
        ? CODEX_PLANS
        : harness === "opencode"
          ? OPENCODE_PLANS
          : harness === "goose"
            ? GOOSE_PLANS
            : PI_PLANS;
  const protocolFor = () => {
    switch (harness) {
      case "claude-code":
        return claudeCodeProtocol();
      case "codex":
        return codexProtocol();
      case "opencode":
        return opencodeProtocol();
      case "goose":
        return gooseProtocol();
      case "pi":
        return piProtocol();
    }
  };
  const modelFor = () => {
    switch (harness) {
      case "claude-code":
        return "claude-sonnet-4-6";
      case "codex":
        return "gpt-test-model";
      case "opencode":
        return "anthropic/claude-sonnet-4-6";
      case "goose":
        return "anthropic/claude-sonnet-4-6";
      case "pi":
        return "claude-sonnet-4-6";
    }
  };
  return {
    name: `${harness}-exec over the fake harness`,
    bounds: { interruptMs: 5000 },
    async setup(scenario): Promise<ScenarioSetup> {
      const plan = plans[scenario];
      const fixture = fixtureScenario(plan.fixture);
      const { runner, command, cwd, env, configDir, cleanup } = options.workspace
        ? await options.workspace(fixture)
        : localWorkspace(options.runner);
      const driver = createExecDriver({
        protocol: protocolFor(),
        runner,
        command,
        extraEnv: { FAKE_HARNESS_SCENARIO: plan.fixture, ...plan.knobs },
        timing: { signalGraceMs: options.signalGraceMs ?? 300, exitGraceMs: 1000 },
      });
      const spec: SessionSpec = {
        runId: "r_conformance",
        stageId: "implement",
        cwd,
        env,
        model: modelFor(),
        modelProxy: { baseUrl: "http://127.0.0.1:55500/model-proxy" },
        permissions: DEFAULT_PERMISSION_POLICY,
        isolation: { configDir },
        priceTable: TEST_PRICE_TABLE,
        ...(plan.idleTimeoutMs ? { limits: { idleTimeoutMs: plan.idleTimeoutMs } } : {}),
      };
      return {
        driver,
        spec,
        prompts: fixture.turns.map((t) => t.prompt),
        expectedResults: fixture.turns.map((t) => t.expect.result),
        cleanup,
      };
    },
  };
}
