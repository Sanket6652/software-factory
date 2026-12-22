// The dev.issue-to-pr workflow end to end, with fakes for every interface the engine hands work to.
import type { FactoryEvent } from "@agentrail/contracts";
import { createProjection } from "@agentrail/server";
import { describe, expect, it } from "vitest";
import { owner, REPO, requester, reviewer, second, setup } from "./fixture.ts";

const ofType = <T extends FactoryEvent["type"]>(events: FactoryEvent[], type: T) =>
  events.filter((e): e is Extract<FactoryEvent, { type: T }> => e.type === type);

describe("the low-risk path", () => {
  it("runs from a work item to a merged pull request, valid events, replay equal", async () => {
    const t = await setup();
    const runId = await t.submit();
    await t.drain();
    expect((await t.view(runId)).status).toBe("awaiting_approval");
    expect((await t.decide(runId, "approve")).ok).toBe(true);
    await t.drain();
    const v = await t.view(runId);
    expect(v.status).toBe("succeeded");
    const events = await t.events(runId);
    const path = events.flatMap((e) =>
      e.type === "stage.started"
        ? [e.payload.stage.id]
        : e.type === "stage.skipped"
          ? [`(${e.payload.stage.id})`]
          : [],
    );
    expect(path).toEqual([
      "triage",
      "(plan)",
      "(plan_review)",
      "implement",
      "open_pr",
      "review",
      "mark_ready",
      "merge",
      "verify_live",
    ]);
    expect(ofType(events, "run.risk_classified").map((e) => e.payload.tier)).toEqual([
      "low",
      "low",
    ]);
    const created = ofType(events, "run.created")[0]?.payload;
    expect(created?.template.name).toBe("dev.issue-to-pr");
    expect(created?.configDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
    // The merge carries the approval bound to the change it merges.
    const change = v.artifacts.change;
    const merge = t.effectors.calls.find((c) => c.effect === "github.merge_pull_request");
    expect(merge?.approval?.bindsTo).toEqual([{ name: "change", hash: change?.hash }]);
    expect(merge?.change?.hash).toBe(change?.hash);
    expect(
      ofType(events, "effect.started").find((e) => e.payload.kind === "effector")?.actor,
    ).toEqual({
      kind: "effector",
      name: "github.merge_pull_request",
      approvalId: merge?.approval?.approvalId,
    });
    // The implement attempt pushed only to its own ref.
    const implement = t.executor.requests.find((r) => r.stage.id === "implement");
    expect(implement?.pushRef).toBe(`refs/heads/factory/${runId}/implement`);
    expect(implement?.inputs.map((i) => i.name)).toEqual(["triage"]);
    expect(implement?.permissions).toBe("workspace_write");
    expect(t.executor.requests.find((r) => r.stage.id === "triage")?.pushRef).toBeUndefined();
    const report = await t.checkLog();
    expect(report).toMatchObject({ matches: true, differing: [] });
  });

  it("projects into the web app's read models like 1a's runs", async () => {
    const t = await setup();
    const runId = await t.submit();
    await t.drain();
    await t.decide(runId, "approve");
    await t.drain();
    const projection = createProjection({ owner });
    for (const e of await t.events()) projection.apply(e);
    const detail = projection.getRun(runId);
    expect(detail?.run.status).toBe("succeeded");
    expect(detail?.run.workItem.title).toBe("Parser crashes on empty input");
    expect(detail?.run.workflow).toEqual({ name: "dev.issue-to-pr", version: 1 });
    expect(detail?.run.riskTier).toBe("low");
    expect(detail?.run.stages.map((s) => [s.id, s.state])).toEqual([
      ["triage", "done"],
      ["plan", "skipped"],
      ["plan_review", "skipped"],
      ["implement", "done"],
      ["open_pr", "done"],
      ["review", "done"],
      ["mark_ready", "done"],
      ["merge", "done"],
      ["verify_live", "done"],
    ]);
    expect(detail?.run.cost.usd).toBeCloseTo(0.5);
  });
});

describe("medium risk", () => {
  it("asks for the plan approval; requested changes reach the next plan attempt as feedback", async () => {
    const t = await setup({ triage: { risk: "medium" } });
    const runId = await t.submit();
    await t.drain();
    let v = await t.view(runId);
    expect(v.risk?.tier).toBe("medium");
    expect(v.current).toMatchObject({ kind: "approval", stage: { id: "plan_review", attempt: 1 } });
    // The plan is the requester's to approve (resolver: requester); a reviewer isn't eligible.
    expect(await t.decide(runId, "approve", reviewer)).toMatchObject({
      ok: false,
      error: { code: "not_eligible" },
    });
    const asked = await t.decide(
      runId,
      "request_changes",
      requester,
      "Cover the empty string and whitespace.",
    );
    expect(asked.ok).toBe(true);
    await t.drain();
    const second = t.executor.requests.filter((r) => r.stage.id === "plan");
    expect(second.map((r) => r.stage.attempt)).toEqual([1, 2]);
    expect(second[1]?.feedback).toEqual({
      cause: "changes_requested",
      text: "Cover the empty string and whitespace.",
    });
    expect(second[1]?.resume?.stageId).toBe("plan");
    v = await t.view(runId);
    expect(v.current).toMatchObject({ kind: "approval", stage: { id: "plan_review", attempt: 2 } });
    expect((await t.decide(runId, "approve", requester)).ok).toBe(true);
    await t.drain();
    expect(
      t.executor.requests.find((r) => r.stage.id === "implement")?.inputs.map((i) => i.name),
    ).toEqual(["triage", "spec"]);
    expect((await t.decide(runId, "approve", reviewer)).ok).toBe(true);
    await t.drain();
    expect((await t.view(runId)).status).toBe("succeeded");
    const events = await t.events(runId);
    expect(ofType(events, "stage.retry_scheduled")[0]?.payload).toMatchObject({
      stage: { id: "plan", attempt: 2 },
      cause: "changes_requested",
    });
    expect((await t.checkLog()).matches).toBe(true);
  });

  it("raises the tier after implement and adds the plan approval before review", async () => {
    const t = await setup({
      change: { paths: ["src/parser.ts"], linesChanged: 640, filesChanged: 3 },
    });
    const runId = await t.submit();
    await t.drain();
    let v = await t.view(runId);
    expect(v.risk).toEqual({ tier: "medium", rule: 2 });
    expect(v.current).toMatchObject({ kind: "approval", stage: { id: "plan_review" } });
    await t.decide(runId, "approve", requester);
    await t.drain();
    v = await t.view(runId);
    expect(v.current).toMatchObject({ kind: "approval", stage: { id: "review" } });
    await t.decide(runId, "approve", reviewer);
    await t.drain();
    expect((await t.view(runId)).status).toBe("succeeded");
    const events = await t.events(runId);
    const path = events.flatMap((e) =>
      e.type === "stage.started"
        ? [e.payload.stage.id]
        : e.type === "stage.skipped"
          ? [`(${e.payload.stage.id})`]
          : [],
    );
    expect(path).toEqual([
      "triage",
      "(plan)",
      "(plan_review)",
      "implement",
      "plan",
      "plan_review",
      "open_pr",
      "review",
      "mark_ready",
      "merge",
      "verify_live",
    ]);
    expect(ofType(events, "run.risk_classified").map((e) => e.payload)).toEqual([
      { runId, tier: "low", rule: "default" },
      { runId, tier: "medium", previousTier: "low", rule: 2 },
    ]);
    expect((await t.checkLog()).matches).toBe(true);
  });

  it("asks two approvers for high risk", async () => {
    const t = await setup({ triage: { risk: "high" }, approvers: [reviewer, second] });
    const runId = await t.submit();
    await t.drain();
    await t.decide(runId, "approve", requester);
    await t.drain();
    let v = await t.view(runId);
    expect(v.approvals[`${runId}:review:1:approval`]?.policy).toBe("review_high");
    // review_high requires a written reason (`require.reason`).
    expect(await t.decide(runId, "approve", reviewer)).toMatchObject({
      ok: false,
      error: { code: "reason_required" },
    });
    await t.decide(runId, "approve", reviewer, "Checked the migration.");
    await t.drain();
    v = await t.view(runId);
    expect(v.status).toBe("awaiting_approval");
    expect(await t.decide(runId, "approve", reviewer, "Again.")).toMatchObject({
      ok: false,
      error: { code: "already_decided" },
    });
    await t.decide(runId, "approve", second, "Read every file.");
    await t.drain();
    expect((await t.view(runId)).status).toBe("succeeded");
  });
});

describe("gates", () => {
  it("feeds a failure back to implement once, then passes", async () => {
    const t = await setup({ gates: ["failed", "satisfied"] });
    const runId = await t.submit();
    await t.drain();
    const attempts = t.executor.requests.filter((r) => r.stage.id === "implement");
    expect(attempts.map((r) => r.stage.attempt)).toEqual([1, 2]);
    expect(attempts[1]?.feedback?.cause).toBe("gate_failed");
    expect(attempts[1]?.feedback?.text).toContain("test_parse_empty");
    expect(attempts[1]?.feedback?.hash).toMatch(/^sha256:/);
    expect(attempts[1]?.resume?.stageId).toBe("implement");
    const retry = ofType(await t.events(runId), "stage.retry_scheduled")[0]?.payload;
    expect(retry).toMatchObject({
      cause: "gate_failed",
      gate: "protected_paths",
      retriesUsed: 1,
      retriesMax: 2,
      stage: { id: "implement", attempt: 2 },
    });
    expect(retry?.feedback).toBe(attempts[1]?.feedback?.hash);
    // The second change is a new version; the review binds to it.
    const v = await t.view(runId);
    expect(v.versions.filter((a) => a.name === "change")).toHaveLength(2);
    expect(v.artifacts.change?.supersedes).toBe(v.versions[1]?.hash);
    expect((await t.decide(runId, "approve")).ok).toBe(true);
    await t.drain();
    expect((await t.view(runId)).status).toBe("succeeded");
    expect((await t.checkLog()).matches).toBe(true);
  });

  it("blocks as gate_failed when the same fingerprint fails twice in a row", async () => {
    const same = {
      outcome: "failed",
      gate: "tests",
      fingerprint: "tests:test_parse_empty",
    } as const;
    const t = await setup({ gates: [same, same] });
    const runId = await t.submit();
    await t.drain();
    const v = await t.view(runId);
    expect(v.status).toBe("blocked");
    expect(v.current).toMatchObject({ kind: "blocked", reason: "gate_failed", gate: "tests" });
    const blocked = ofType(await t.events(runId), "run.status_changed").at(-1)?.payload;
    expect(blocked).toMatchObject({
      to: "blocked",
      reason: "gate_failed",
      blocked: { gate: "tests", retriesUsed: 1 },
      waiting: { owner: requester },
    });
    expect(t.executor.requests.filter((r) => r.stage.id === "implement")).toHaveLength(2);
  });

  it("stops after max_gate_retries different failures", async () => {
    const t = await setup({ gates: ["failed", "failed", "failed"] });
    const runId = await t.submit();
    await t.drain();
    expect((await t.view(runId)).current).toMatchObject({ kind: "blocked", reason: "gate_failed" });
    expect(t.executor.requests.filter((r) => r.stage.id === "implement")).toHaveLength(3);
  });

  it("blocks a gate error for the workflow maintainer; retry re-runs the pass without an agent retry", async () => {
    const t = await setup({ gates: ["error", "satisfied"] });
    const runId = await t.submit();
    await t.drain();
    let v = await t.view(runId);
    expect(v.current).toMatchObject({
      kind: "blocked",
      reason: "gate_error",
      gate: "protected_paths",
    });
    const blocked = ofType(await t.events(runId), "run.status_changed").at(-1)?.payload;
    expect(blocked?.waiting?.owner).toEqual(owner);
    expect(await t.act(runId, { kind: "guide", message: "try again" }, requester)).toMatchObject({
      ok: false,
      error: { code: "not_applicable" },
    });
    expect((await t.act(runId, { kind: "retry" }, requester)).ok).toBe(true);
    await t.drain();
    v = await t.view(runId);
    expect(v.current).toMatchObject({ kind: "approval", stage: { id: "review" } });
    expect(t.executor.requests.filter((r) => r.stage.id === "implement")).toHaveLength(1);
    expect(t.gates.requests).toHaveLength(2);
    expect(t.gates.requests[0]?.passId).not.toBe(t.gates.requests[1]?.passId);
  });

  it("counts a verifier that doesn't start as a gate error", async () => {
    const t = await setup({ gates: ["broken"] });
    const runId = await t.submit();
    await t.drain();
    expect((await t.view(runId)).current).toMatchObject({ kind: "blocked", reason: "gate_error" });
  });

  it("sends an inconclusive gate to a person, whose resolution continues the run", async () => {
    const t = await setup({ gates: [{ outcome: "inconclusive", gate: "fail_to_pass" }] });
    const runId = await t.submit();
    await t.drain();
    const v = await t.view(runId);
    expect(v.status).toBe("awaiting_input");
    expect(v.current.kind).toBe("inconclusive");
    const hash = v.artifacts.change?.hash as string;
    const resolve = {
      kind: "resolve_gate",
      gate: "fail_to_pass",
      artifactHash: hash,
      pass: true,
      reason: "The new test fails on base by hand.",
    } as const;
    expect(await t.act(runId, { ...resolve, reason: "fine" }, owner)).toMatchObject({
      ok: false,
      error: { code: "reason_required" },
    });
    // Solo mode: only an override actor settles a soft gate (solo-resolve.test.ts).
    expect(await t.act(runId, resolve, requester)).toMatchObject({
      ok: false,
      error: { code: "not_eligible" },
    });
    expect(
      await t.act(runId, { ...resolve, artifactHash: `sha256:${"0".repeat(64)}` }, owner),
    ).toMatchObject({ ok: false, error: { code: "stale_binding" } });
    expect((await t.act(runId, resolve, owner)).ok).toBe(true);
    await t.drain();
    expect((await t.view(runId)).current).toMatchObject({
      kind: "approval",
      stage: { id: "review" },
    });
    expect((await t.checkLog()).matches).toBe(true);
  });

  it("re-runs a gate a person asks for", async () => {
    const same = { outcome: "failed", gate: "tests", fingerprint: "same" } as const;
    const t = await setup({ gates: [same, same, "satisfied"] });
    const runId = await t.submit();
    await t.drain();
    expect((await t.act(runId, { kind: "rerun_gate", gate: "tests" }, requester)).ok).toBe(true);
    await t.drain();
    expect(t.gates.requests.at(-1)?.rerun).toEqual(["tests"]);
    expect((await t.view(runId)).current).toMatchObject({ kind: "approval" });
  });
});

describe("questions, budgets and cancel", () => {
  it("asks the requester a question and resumes the session with the answer", async () => {
    const t = await setup({
      agents: { triage: [{ question: "Which parser, the JSON one or the YAML one?" }] },
    });
    const runId = await t.submit();
    await t.drain();
    const v = await t.view(runId);
    expect(v.status).toBe("awaiting_input");
    expect(v.current).toMatchObject({
      kind: "question",
      question: "Which parser, the JSON one or the YAML one?",
    });
    const questionId = (v.current as { questionId: string }).questionId;
    expect(
      await t.act(runId, { kind: "answer", questionId, text: "The JSON one." }, reviewer),
    ).toMatchObject({ ok: false, error: { code: "not_eligible" } });
    expect(
      await t.act(runId, { kind: "answer", questionId: "q-other", text: "x" }, requester),
    ).toMatchObject({ ok: false, error: { code: "stale_binding" } });
    expect(
      (await t.act(runId, { kind: "answer", questionId, text: "The JSON one." }, requester)).ok,
    ).toBe(true);
    await t.drain();
    const triage = t.executor.requests.filter((r) => r.stage.id === "triage");
    // The answer carries the question it answers, so it reads well even without the session.
    expect(triage[1]?.answer).toEqual({
      questionId,
      text: "The JSON one.",
      question: "Which parser, the JSON one or the YAML one?",
    });
    expect(triage[1]?.resume).toMatchObject({ version: 1, stageId: "triage", turns: 1 });
    // The bundle rides on stage.completed and run.input_requested, not as an artifact.
    const asked = ofType(await t.events(runId), "run.input_requested")[0]?.payload;
    expect(asked?.resume).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(
      ofType(await t.events(runId), "stage.completed").find((e) => e.payload.stage.attempt === 1)
        ?.payload.resume,
    ).toBe(asked?.resume);
    expect(
      ofType(await t.events(runId), "artifact.recorded")
        .filter((e) => e.typeVersion === 1)
        .some((e) => e.payload.manifest.type === "harness/resume"),
    ).toBe(false);
    expect((await t.view(runId)).current).toMatchObject({
      kind: "approval",
      stage: { id: "review" },
    });
    const events = await t.events(runId);
    expect(ofType(events, "run.input_received")[0]?.actor).toEqual({
      kind: "user",
      id: requester.id,
    });
    expect((await t.checkLog()).matches).toBe(true);
  });

  it("asks the triage result's question too, and ends a duplicate as no_op", async () => {
    const t = await setup({ triage: { question: "What should an empty input return?" } });
    const runId = await t.submit();
    await t.drain();
    expect((await t.view(runId)).current).toMatchObject({
      kind: "question",
      question: "What should an empty input return?",
    });
    const dup = await setup({ triage: { duplicateOf: "w_0123456789abcdef" } });
    const other = await dup.submit();
    await dup.drain();
    expect((await dup.view(other)).status).toBe("no_op");
    const classified = ofType(await dup.events(other), "work_item.classified")[0]?.payload;
    expect(classified?.duplicateOf).toBe("w_0123456789abcdef");
  });

  it("blocks a run that reached its budget, before the next stage", async () => {
    const t = await setup({ costUsd: 16 });
    const runId = await t.submit();
    await t.drain();
    const v = await t.view(runId);
    expect(v.current).toMatchObject({
      kind: "blocked",
      reason: "budget_exceeded",
      stage: { id: "implement" },
    });
    expect(t.executor.requests.map((r) => r.stage.id)).toEqual(["triage"]);
    expect(await t.act(runId, { kind: "retry" }, requester)).toMatchObject({
      ok: false,
      error: { code: "not_applicable" },
    });
  });

  it("blocks when an attempt stops at its budget, and tells the agent what is left", async () => {
    const t = await setup({ agents: { implement: ["budget_exceeded"] }, costUsd: 2 });
    const runId = await t.submit();
    await t.drain();
    expect((await t.view(runId)).current).toMatchObject({
      kind: "blocked",
      reason: "budget_exceeded",
    });
    const implement = t.executor.requests.find((r) => r.stage.id === "implement");
    expect(implement?.limits.maxCostUsd).toBe(13);
    // Time is the agents' active time: triage worked one minute of the 60.
    expect(implement?.limits.maxMinutes).toBe(59);
    expect((await t.act(runId, { kind: "retry" }, requester)).ok).toBe(true);
    await t.drain();
    expect(
      t.executor.requests.filter((r) => r.stage.id === "implement").at(-1)?.resume?.stageId,
    ).toBe("implement");
  });

  it("cancels during a stage: the attempt is stopped and its late outcome ignored", async () => {
    const t = await setup({ agents: { implement: ["hang"] } });
    const runId = await t.submit();
    let started = false;
    void t.executor.started("implement").then(() => {
      started = true;
    });
    for (let i = 0; i < 100 && !started; i++) {
      await t.scheduler.tick();
      await new Promise((r) => setTimeout(r, 1));
    }
    expect(started).toBe(true);
    expect(
      await t.act(runId, { kind: "cancel", reason: "Not needed any more." }, reviewer),
    ).toMatchObject({ ok: false, error: { code: "not_eligible" } });
    expect(
      (await t.act(runId, { kind: "cancel", reason: "Not needed any more." }, requester)).ok,
    ).toBe(true);
    await t.drain();
    const v = await t.view(runId);
    expect(v.status).toBe("canceled");
    const events = await t.events(runId);
    expect(
      ofType(events, "stage.completed")
        .filter((e) => e.payload.stage.id === "implement")
        .map((e) => e.payload.outcome),
    ).toEqual(["canceled"]);
    expect(ofType(events, "lease.released").at(-1)?.payload.reason).toBe("canceled");
    expect(await t.act(runId, { kind: "retry" }, requester)).toMatchObject({
      ok: false,
      error: { code: "not_applicable" },
    });
    expect((await t.checkLog()).matches).toBe(true);
  });
});

describe("intake and estimates", () => {
  it("dedupes work items by key, and a retried delivery gets the same answer", async () => {
    const t = await setup();
    const first = await t.coordinator.submitWorkItem(t.request());
    const retried = await t.coordinator.submitWorkItem({
      ...t.request(),
      source: { ...t.request().source, deliveryId: "d-1" },
    });
    const again = await t.coordinator.submitWorkItem(
      t.request({ title: "Parser crashes on empty input (again)" }),
    );
    expect(first).toMatchObject({ ok: true, value: { duplicate: false } });
    expect(retried).toEqual(first);
    expect(again.ok && again.value).toEqual(first.ok && { ...first.value, duplicate: true });
    expect((await t.events()).filter((e) => e.type === "run.created")).toHaveLength(1);
  });

  it("maps the source to a workflow, records intake, and estimates", async () => {
    const t = await setup();
    expect((await t.coordinator.submitWorkItem(t.request({ workflow: "nope" }))).ok).toBe(false);
    expect((await t.coordinator.submitWorkItem(t.request({ params: { x: 1 } }))).ok).toBe(false);
    const recorded = await t.coordinator.recordIntake({
      deliveryId: "poll-7",
      sourceType: "github.issue",
      externalId: `${REPO}#42`,
      outcome: "ignored",
      reason: "label_missing",
    });
    expect(recorded.ok).toBe(true);
    expect((await t.events()).filter((e) => e.type === "intake.event_received")).toHaveLength(1);
    expect(
      (
        await t.coordinator.recordIntake({
          deliveryId: "",
          sourceType: "x",
          outcome: "ignored",
          reason: "Bad",
        })
      ).ok,
    ).toBe(false);
    const estimate = await t.coordinator.estimate(t.request());
    expect(estimate.ok && estimate.value.byStage.map((s) => s.stage)).toEqual([
      "triage",
      "plan",
      "implement",
    ]);
  });
});
