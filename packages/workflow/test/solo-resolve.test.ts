/**
 * Solo mode has one person, who usually labelled the issue too. An inconclusive soft_mandatory
 * gate waits for a person, and separation of duties would leave nobody to settle it (#376): the
 * owner may settle it on their own run, with a written reason. Hard gates, the agent and team
 * mode keep strict independence (team mode: directory-checks.test.ts).
 */
import type { RunActionRequest } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import { agent, owner, requester, setup } from "./fixture.ts";

const REASON = "Docs-only change; no test can fail before it.";

async function inconclusive(gate: string, by = owner) {
  const t = await setup({ gates: [{ outcome: "inconclusive", gate }] });
  const runId = await t.submit({ requester: by });
  await t.drain();
  const v = await t.view(runId);
  expect(v.current.kind).toBe("inconclusive");
  const resolve = (pass: boolean): Extract<RunActionRequest, { kind: "resolve_gate" }> => ({
    kind: "resolve_gate",
    gate,
    artifactHash: v.artifacts.change?.hash as string,
    pass,
    reason: REASON,
  });
  return { t, runId, resolve };
}

describe("solo mode: settling an inconclusive gate on the owner's own run", () => {
  it("lets the owner pass a soft_mandatory gate, recording the reason", async () => {
    const { t, runId, resolve } = await inconclusive("fail_to_pass");
    expect((await t.act(runId, resolve(true), owner)).ok).toBe(true);
    await t.drain();
    expect((await t.view(runId)).current).toMatchObject({
      kind: "approval",
      stage: { id: "review" },
    });
    const resolved = (await t.events(runId)).find((e) => e.type === "gate.inconclusive_resolved");
    expect(resolved?.actor).toMatchObject({ kind: "user", id: owner.id });
    expect(resolved?.payload).toMatchObject({
      gate: "fail_to_pass",
      resolution: "pass",
      reason: REASON,
    });
    expect((await t.checkLog()).matches).toBe(true);
  });

  it("lets the owner fail it, which fails the pass", async () => {
    const { t, runId, resolve } = await inconclusive("fail_to_pass");
    expect((await t.act(runId, resolve(false), owner)).ok).toBe(true);
    await t.drain();
    expect((await t.view(runId)).current.kind).not.toBe("inconclusive");
    expect((await t.checkLog()).matches).toBe(true);
  });

  it("still needs a reason of at least 10 characters", async () => {
    const { t, runId, resolve } = await inconclusive("fail_to_pass");
    expect(await t.act(runId, { ...resolve(true), reason: "fine" }, owner)).toMatchObject({
      ok: false,
      error: { code: "reason_required" },
    });
  });

  it("gives nobody but an override actor the right, and never the agent", async () => {
    const { t, runId, resolve } = await inconclusive("fail_to_pass", requester);
    expect(await t.act(runId, resolve(true), requester)).toMatchObject({
      ok: false,
      error: { code: "not_eligible" },
    });
    expect(await t.act(runId, resolve(true), agent)).toMatchObject({
      ok: false,
      error: { code: "not_eligible" },
    });
  });

  it("keeps separation of duties for a hard_mandatory gate", async () => {
    const { t, runId, resolve } = await inconclusive("secret_scan");
    expect(await t.act(runId, resolve(true), owner)).toMatchObject({
      ok: false,
      error: { code: "separation_of_duties" },
    });
  });
});
