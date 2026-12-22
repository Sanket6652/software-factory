// P2-R1b L15: a later attempt runs in a new sandbox, on whichever worker claims it, so a harness
// resumes its session only when the session can move there. OpenCode's can't: it starts fresh.
import {
  claudeCodeProtocol,
  codexProtocol,
  createExecDriver,
  gooseProtocol,
  type HarnessDriver,
  opencodeProtocol,
  piProtocol,
  type ResumeBundle,
} from "@agentrail/harness";
import { describe, expect, it } from "vitest";
import { acrossSandboxes, execHarness, resumesAcrossSandboxes } from "../src/harnesses.ts";

const runner = {
  spawn: () => {
    throw new Error("not started in this test");
  },
} as never;

const bundle = (harness: string, driver: string) =>
  ({
    version: 1,
    harness,
    driver,
    runId: "r_1",
    stageId: "implement",
    sessionId: "session-1",
    turns: 1,
    cwd: "/workspace",
    stateFiles: [],
    usage: {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
    },
    cost: { usd: 0, source: "unknown" },
  }) as unknown as ResumeBundle;

describe("resume across sandboxes", () => {
  it("is what each exec protocol's capabilities say", () => {
    const of = (protocol: Parameters<typeof createExecDriver>[0]["protocol"]) =>
      resumesAcrossSandboxes(createExecDriver({ protocol, runner }));
    expect(of(claudeCodeProtocol())).toBe(true);
    expect(of(codexProtocol())).toBe(true);
    expect(of(piProtocol())).toBe(true);
    expect(of(opencodeProtocol())).toBe(false);
    expect(of(gooseProtocol())).toBe(false);
  });

  it("refuses OpenCode's resume as a mismatch, so the stage starts a new session", async () => {
    const factory = execHarness(opencodeProtocol());
    const built = await factory({
      sandbox: {} as never,
      root: "/workspace",
      harness: "opencode",
      signal: new AbortController().signal,
    });
    if (!built.ok) throw new Error(built.error.message);
    const driver = built.value;
    const resumed = await driver.resume(bundle("opencode", driver.id), {} as never);
    expect(resumed).toMatchObject({ ok: false, error: { code: "resume_mismatch" } });
    expect(resumed.ok ? "" : resumed.error.message).toMatch(/another sandbox/);
    expect(driver.capabilities().sessions.resumeAcrossSandboxes).toBe("none");
  });

  it("leaves a driver that can resume elsewhere as it is", () => {
    const driver = createExecDriver({ protocol: claudeCodeProtocol(), runner });
    expect(acrossSandboxes(driver)).toBe(driver);
  });

  it("keeps the rest of a guarded driver", async () => {
    const started: unknown[] = [];
    const inner: HarnessDriver = {
      id: "fake",
      harness: "opencode",
      capabilities: () => opencodeProtocol().capabilities,
      start: async (spec) => {
        started.push(spec);
        return { ok: false, error: { code: "spawn_failed", message: "no", fatal: true } } as never;
      },
      resume: async () => {
        throw new Error("never resumed");
      },
    };
    const guarded = acrossSandboxes(inner);
    expect(guarded.id).toBe("fake");
    await guarded.start({ spec: 1 } as never);
    expect(started).toEqual([{ spec: 1 }]);
    expect((await guarded.resume(bundle("opencode", "fake"), {} as never)).ok).toBe(false);
  });
});
