import { createHash } from "node:crypto";
import type { InboxItem, Principal, RunActionRequest } from "@agentrail/contracts";
import { validate } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import { toInboxItem, toRunDetail } from "../src/data/contract-map.ts";
import { createDemoBackend, type DemoBackend, viewerRights } from "../src/data/demo/backend.ts";
import { BLOB_HASH, BLOB_TEXT, type BlobName } from "../src/data/demo/blobs.ts";
import { BOT, OWNER, REQUESTER, SECOND } from "../src/data/demo/scenarios.ts";
import { NOW } from "./helpers.ts";

const STRANGER: Principal = { kind: "user", id: "u_jun", displayName: "Jun Kato" };

const backend = (): DemoBackend => createDemoBackend({ now: () => NOW });
/** The demo's owner-labelled docs run: what its fail_to_pass gate says now. */
const b0 = (b: DemoBackend) =>
  b.detail("r_a30", OWNER)?.evidence[0]?.gates.find((g) => g.name === "fail_to_pass")?.result;

const expectValid = (
  kind: "RunSummary" | "EvidenceCard" | "Event" | "InboxItem" | "WorkItem",
  doc: unknown,
) => {
  const r = validate(kind, doc);
  if (!r.ok) throw new Error(`${kind}: ${JSON.stringify(r.errors.slice(0, 3))}`);
};

/** Everything the backend serves stays valid v1beta1, whatever was done to it. */
function expectAllValid(b: DemoBackend) {
  for (const run of b.runs()) {
    expectValid("RunSummary", run);
    const d = b.detail(run.id, OWNER);
    if (!d) throw new Error(`no detail for ${run.id}`);
    for (const card of d.evidence) expectValid("EvidenceCard", card);
    for (const e of d.events) expectValid("Event", e);
    if (d.workItem) expectValid("WorkItem", d.workItem);
  }
  for (const viewer of [OWNER, REQUESTER])
    for (const i of b.inbox(viewer)) expectValid("InboxItem", i);
}

const status = (b: DemoBackend, id: string) => b.detail(id, OWNER)?.run.status;
const openApproval = (b: DemoBackend, id: string, viewer: Principal = OWNER) => {
  const a = b.detail(id, viewer)?.approvals?.at(-1);
  if (!a) throw new Error(`no approval on ${id}`);
  return a;
};
const decide = (
  b: DemoBackend,
  id: string,
  decision: "approve" | "request_changes" | "reject",
  extra: Partial<Extract<RunActionRequest, { kind: "decide" }>> = {},
  actor: Principal = OWNER,
) => {
  const a = openApproval(b, id);
  return b.act(
    id,
    { kind: "decide", approvalId: a.approvalId, decision, bindsTo: a.bindsTo, ...extra },
    actor,
  );
};

describe("the demo agent runs", () => {
  it("cover every state a person meets", () => {
    const b = backend();
    const byId = new Map(b.runs().map((r) => [r.id, r]));
    expect(byId.get("r_a01")).toMatchObject({ status: "running", currentStage: "triage" });
    expect(byId.get("r_a02")).toMatchObject({
      status: "awaiting_approval",
      currentStage: "plan_review",
    });
    expect(byId.get("r_a03")).toMatchObject({ status: "running", currentStage: "implement" });
    expect(byId.get("r_a04")?.stages.find((s) => s.id === "implement")).toMatchObject({
      state: "running",
      attempts: 2,
    });
    expect(byId.get("r_a05")).toMatchObject({
      status: "awaiting_approval",
      currentStage: "review",
    });
    expect(byId.get("r_a06")).toMatchObject({ status: "awaiting_input" });
    expect(byId.get("r_a07")).toMatchObject({
      status: "blocked",
      blocked: { reason: "budget_exceeded" },
    });
    expect(byId.get("r_a08")).toMatchObject({ status: "succeeded", reason: "change_merged" });
    expect(b.detail("r_a09", OWNER)?.events.some((e) => e.type === "change.reverted")).toBe(true);
    expect(b.detail("r_a05", OWNER)?.evidence[0]?.readiness).toEqual({
      state: "ready",
      headline: "Ready for review: 7 of 7 required checks passed, 1 advisory warning",
    });
    expect(b.detail("r_a04", OWNER)?.evidence[0]?.readiness?.state).toBe("not_ready");
  });

  it("shows a high-risk review that requires a reason and leaves the second seat open", () => {
    const b = backend();
    const detail = b.detail("r_a16", OWNER);
    expect(detail?.run).toMatchObject({ riskTier: "high", status: "awaiting_approval" });
    expect(detail?.run.stages.map((s) => s.id).slice(-4)).toEqual([
      "review",
      "mark_ready",
      "merge",
      "verify_live",
    ]);
    expect(openApproval(b, "r_a16")).toMatchObject({
      rules: { reason: true, channels: ["web"], decisions: ["approve", "reject"] },
    });
    expect(
      decide(b, "r_a16", "request_changes", { comment: "Review the key rotation" }),
    ).toMatchObject({ code: "invalid_decision" });
    expect(decide(b, "r_a16", "approve", { comment: "Too short" })).toMatchObject({
      code: "reason_required",
    });
    expect(decide(b, "r_a16", "approve", { comment: "Both keys overlap during deploy" })).toEqual({
      ok: true,
    });
    expect(openApproval(b, "r_a16")).toMatchObject({
      status: "open",
      quorum: [{ approvals: 1, required: 2 }],
    });
  });

  it("lists an escalated reviewer and accepts the requester's withdrawal as a reasoned rejection", () => {
    const b = backend();
    const detail = b.detail("r_a17", OWNER);
    const a = openApproval(b, "r_a17");
    expect(a.viewer).toMatchObject({ canWithdraw: true, canDecide: false });
    expect(openApproval(b, "r_a17", SECOND).viewer.canWithdraw).toBeUndefined();
    expect(
      toRunDetail(detail as NonNullable<typeof detail>).escalatedApprovers?.[a.approvalId],
    ).toEqual([STRANGER.id]);
    expect(a.quorum[0]?.eligible).toContainEqual(STRANGER);
    expect(decide(b, "r_a17", "reject")).toMatchObject({ code: "reason_required" });
    const comment = "The rollout is postponed";
    expect(decide(b, "r_a17", "reject", { comment })).toEqual({ ok: true });
    expect(openApproval(b, "r_a17")).toMatchObject({
      status: "rejected",
      decisions: [{ decision: "reject", comment }],
    });
    expect(openApproval(b, "r_a17").viewer.canWithdraw).toBeUndefined();
  });

  it("are valid v1beta1 read models and catalog events", () => {
    expectAllValid(backend());
  });

  it("refer only to blobs the store holds, each under its real SHA-256", () => {
    for (const name of Object.keys(BLOB_TEXT) as BlobName[]) {
      const hex = createHash("sha256").update(BLOB_TEXT[name].text).digest("hex");
      expect(BLOB_HASH[name]).toBe(`sha256:${hex}`);
    }
    const b = backend();
    for (const run of b.runs()) {
      const d = b.detail(run.id, OWNER);
      const content = (d?.artifacts ?? [])
        .filter((a) => a.type !== "git/change")
        .map((a) => a.hash);
      const transcripts = [
        ...(d?.evidence ?? []).flatMap((c) => (c.transcript ? [c.transcript.hash] : [])),
        ...(d?.transcripts ?? []).map((t) => t.hash),
      ];
      for (const hash of [...content, ...transcripts]) expect(b.blob(hash)).not.toBeNull();
    }
    expect(b.blob(`sha256:${"0".repeat(64)}`)).toBeNull();
  });

  it("map onto the run detail the screens read", () => {
    const b = backend();
    const plan = toRunDetail(b.detail("r_a02", OWNER) as never);
    expect(plan.approvalViews?.map((a) => a.status)).toEqual(["changes_requested", "open"]);
    expect(plan.artifactViews?.filter((a) => a.type === "text/spec").length).toBe(2);
    expect(plan.estimate?.basis.kind).toBe("history");
    expect(plan.request?.title).toBe("Retry webhook deliveries with backoff");
    expect(plan.verifyOnly).toBeUndefined();
    const review = toRunDetail(b.detail("r_a05", OWNER) as never);
    expect(review.readiness?.state).toBe("ready");
    expect(review.evidence.find((g) => g.kind === "builtin.agentrail_simulation")).toMatchObject({
      gate: "invite_teammate",
      result: "pass",
      detail: "Attempt 1",
    });
    // One transcript per agent stage attempt (Wave 8), not the evidence card's link
    expect(review.stageTranscripts).toEqual([
      { stageId: "triage", attempt: 1, hash: BLOB_HASH.transcriptTriage },
      { stageId: "implement", attempt: 1, hash: BLOB_HASH.transcriptInvite },
    ]);
    expect(review.transcripts).toBeUndefined();
    expect(review.limits).toEqual({ maxCostUsd: 6, maxMinutes: 120, maxGateRetries: 2 });
    expect(review.sandbox).toMatchObject({
      runner: "docker-local",
      pool: "laptop",
      isolation: "container",
      heldBy: "none",
    });
    expect(review.stageRuns?.map((s) => `${s.stageId}#${s.attempt}:${s.state}`)).toEqual([
      "triage#1:succeeded",
      "implement#1:succeeded",
    ]);
    expect(review.budgetDeadline).toBeGreaterThan(0);
    const asked = toRunDetail(b.detail("r_a06", OWNER) as never);
    expect(asked.question).toMatchObject({ questionId: "q_a06_1", ownerId: OWNER.id });
    expect(asked.question?.options?.length).toBe(2);
    const reverted = toRunDetail(b.detail("r_a09", OWNER) as never);
    expect(reverted.resolution).toMatchObject({ kind: "merged" });
    expect(reverted.resolution?.reverted).toBeDefined();
  });
});

describe("the viewer's rights", () => {
  it("are the same answer a decision gets", () => {
    const b = backend();
    expect(openApproval(b, "r_a05", OWNER).viewer).toEqual({ canDecide: true });
    expect(openApproval(b, "r_a05", SECOND).viewer).toEqual({ canDecide: true });
    expect(openApproval(b, "r_a05", REQUESTER).viewer).toEqual({
      canDecide: false,
      canWithdraw: true,
      refusal: "separation_of_duties",
    });
    expect(openApproval(b, "r_a05", BOT).viewer).toEqual({
      canDecide: false,
      refusal: "separation_of_duties",
    });
    expect(openApproval(b, "r_a05", STRANGER).viewer).toEqual({
      canDecide: false,
      refusal: "not_eligible",
    });
    expect(b.detail("r_a02", OWNER)?.approvals?.[0]?.viewer).toEqual({
      canDecide: false,
      refusal: "already_decided",
    });
    for (const viewer of [REQUESTER, BOT, STRANGER]) {
      const a = openApproval(b, "r_a05", viewer);
      const r = b.act(
        "r_a05",
        { kind: "decide", approvalId: a.approvalId, decision: "approve", bindsTo: a.bindsTo },
        viewer,
      );
      expect(r).toMatchObject({ ok: false, status: 409, code: a.viewer.refusal });
    }
    expect(status(b, "r_a05")).toBe("awaiting_approval");
  });

  it("reach the Inbox as disabled actions with the reason", () => {
    const b = backend();
    const forRequester = b.inbox(REQUESTER).find((i) => i.run.id === "r_a05") as InboxItem;
    expect(forRequester.mine).toBe(true);
    expect(forRequester.actions.find((a) => a.id === "approve")?.disabledReason).toMatch(
      /Separation of duties/,
    );
    const mine = b.inbox(OWNER).find((i) => i.run.id === "r_a05") as InboxItem;
    expect(mine.mine).toBe(true);
    expect(mine.actions.find((a) => a.id === "approve")?.disabledReason).toBeUndefined();
    const row = toInboxItem(mine);
    expect(row).toMatchObject({
      section: "approvals",
      approval: { plan: false, policy: "code_review" },
    });
    expect(row.approval?.bindsTo).toEqual(openApproval(b, "r_a05").bindsTo);
    expect(
      toInboxItem(b.inbox(OWNER).find((i) => i.run.id === "r_a02") as InboxItem).approval?.plan,
    ).toBe(true);
    expect(
      b
        .inbox(OWNER)
        .map((i) => i.kind)
        .sort(),
    ).toEqual([
      "approval",
      "approval",
      "approval",
      "approval",
      "blocked",
      "blocked",
      "question",
      "question",
    ]);
  });
});

describe("decisions", () => {
  it("approving a review closes the approval; the bot then applies and merges", () => {
    const b = backend();
    expect(decide(b, "r_a05", "approve")).toEqual({ ok: true });
    expect(status(b, "r_a05")).toBe("approved");
    expect(openApproval(b, "r_a05")).toMatchObject({
      status: "satisfied",
      viewer: { canDecide: false },
    });
    expect(b.inbox(OWNER).some((i) => i.run.id === "r_a05")).toBe(false);
    expect(b.advance("r_a05")).toBe(true);
    expect(status(b, "r_a05")).toBe("applying");
    expect(b.advance("r_a05")).toBe(true);
    expect(status(b, "r_a05")).toBe("succeeded");
    expect(b.advance("r_a05")).toBe(false);
    expect(toRunDetail(b.detail("r_a05", OWNER) as never).resolution?.kind).toBe("merged");
    expectAllValid(b);
  });

  it("approving a plan starts the implementation", () => {
    const b = backend();
    expect(decide(b, "r_a02", "approve")).toEqual({ ok: true });
    expect(b.detail("r_a02", OWNER)?.run).toMatchObject({
      status: "running",
      currentStage: "implement",
    });
    expectAllValid(b);
  });

  it("refuses a decision on a version the approval no longer binds", () => {
    const b = backend();
    const a = openApproval(b, "r_a02");
    const old = b.detail("r_a02", OWNER)?.approvals?.[0]?.bindsTo ?? [];
    const r = b.act(
      "r_a02",
      { kind: "decide", approvalId: a.approvalId, decision: "approve", bindsTo: old },
      OWNER,
    );
    expect(r).toMatchObject({ ok: false, status: 409, code: "stale_binding" });
    expect(
      b.act(
        "r_a02",
        { kind: "decide", approvalId: a.approvalId, decision: "approve", bindsTo: [] },
        OWNER,
      ),
    ).toMatchObject({ code: "stale_binding" });
    expect(status(b, "r_a02")).toBe("awaiting_approval");
  });

  it("needs a comment to request changes or reject, and sends the comments to the agent", () => {
    const b = backend();
    expect(decide(b, "r_a02", "request_changes")).toMatchObject({
      ok: false,
      code: "reason_required",
    });
    expect(decide(b, "r_a02", "reject", { comment: "no" })).toMatchObject({
      ok: false,
      code: "reason_required",
    });
    const comments = [
      { line: 14, quote: "5. After the last attempt", text: "Name the table's columns." },
    ];
    // Line comments add to the comment; they don't replace it
    expect(decide(b, "r_a02", "request_changes", { comments })).toMatchObject({
      code: "reason_required",
    });
    expect(decide(b, "r_a02", "request_changes", { comment: "Nearly there.", comments })).toEqual({
      ok: true,
    });
    const d = b.detail("r_a02", OWNER);
    expect(d?.approvals?.at(-1)).toMatchObject({ status: "changes_requested" });
    expect(d?.approvals?.at(-1)?.decisions.at(-1)?.comments).toEqual(comments);
    expect(d?.run).toMatchObject({ status: "running", currentStage: "plan" });
    expect(d?.run.stages.find((s) => s.id === "plan")).toMatchObject({
      state: "running",
      attempts: 3,
    });
    expectAllValid(b);
  });

  it("rejecting ends the run, and a second decision is refused", () => {
    const b = backend();
    const a = openApproval(b, "r_a05");
    expect(decide(b, "r_a05", "reject", { comment: "We decided not to do this at all." })).toEqual({
      ok: true,
    });
    expect(status(b, "r_a05")).toBe("rejected");
    const again = b.act(
      "r_a05",
      { kind: "decide", approvalId: a.approvalId, decision: "approve", bindsTo: a.bindsTo },
      OWNER,
    );
    expect(again).toMatchObject({ ok: false, code: "already_decided" });
    expect(
      b.act(
        "r_a05",
        { kind: "decide", approvalId: "ap_nope", decision: "approve", bindsTo: a.bindsTo },
        OWNER,
      ),
    ).toMatchObject({ code: "not_applicable" });
    expectAllValid(b);
  });

  it("lands once for one Idempotency-Key", () => {
    const b = backend();
    const a = openApproval(b, "r_a05");
    const req: RunActionRequest = {
      kind: "decide",
      approvalId: a.approvalId,
      decision: "approve",
      bindsTo: a.bindsTo,
    };
    expect(b.act("r_a05", req, OWNER, "key-1")).toEqual({ ok: true });
    // Without the key this would be "already_decided"
    expect(b.act("r_a05", req, OWNER, "key-1")).toEqual({ ok: true });
    expect(openApproval(b, "r_a05").decisions.length).toBe(1);
    expect(b.act("r_a05", req, OWNER, "key-2")).toMatchObject({
      ok: false,
      code: "already_decided",
    });
  });
});

describe("every other action kind", () => {
  it("answer: only the open question, and the run works again", () => {
    const b = backend();
    expect(
      b.act("r_a06", { kind: "answer", questionId: "q_other", text: "No" }, OWNER),
    ).toMatchObject({ code: "not_applicable" });
    expect(
      b.act(
        "r_a06",
        { kind: "answer", questionId: "q_a06_1", text: "No, only active projects count" },
        OWNER,
      ),
    ).toEqual({ ok: true });
    const d = b.detail("r_a06", OWNER);
    expect(d?.question).toBeUndefined();
    expect(d?.run.status).toBe("running");
    expect(d?.events.at(-2)).toMatchObject({
      type: "run.input_received",
      actor: { kind: "user", id: OWNER.id },
    });
    expect(
      b.act("r_a06", { kind: "answer", questionId: "q_a06_1", text: "again" }, OWNER),
    ).toMatchObject({ code: "not_applicable" });
    expectAllValid(b);
  });

  it("guide, retry and cancel on a blocked run", () => {
    let b = backend();
    expect(
      b.act("r_a07", { kind: "guide", message: "Do src/billing only; leave the rest." }, OWNER),
    ).toEqual({ ok: true });
    expect(status(b, "r_a07")).toBe("running");
    expect(b.act("r_a07", { kind: "retry" }, OWNER)).toMatchObject({ code: "not_applicable" });
    b = backend();
    expect(b.act("r_a07", { kind: "retry" }, OWNER)).toEqual({ ok: true });
    expect(status(b, "r_a07")).toBe("queued");
    b = backend();
    expect(b.act("r_a07", { kind: "cancel", reason: "Too big for one run" }, OWNER)).toEqual({
      ok: true,
    });
    expect(b.detail("r_a07", OWNER)?.run).toMatchObject({
      status: "canceled",
      detail: "Canceled: Too big for one run",
    });
    expect(b.act("r_a07", { kind: "cancel" }, OWNER)).toMatchObject({ code: "not_applicable" });
    expect(b.act("r_a08", { kind: "guide", message: "more" }, OWNER)).toMatchObject({
      code: "not_applicable",
    });
    expect(b.act("r_a02", { kind: "cancel" }, OWNER)).toEqual({ ok: true });
    expect(openApproval(b, "r_a02").status).toBe("invalidated");
    expectAllValid(b);
  });

  it("waive_gate: a failed soft_mandatory gate, on the version seen, with a reason, not by the requester", () => {
    const b = backend();
    const card = b.peek("r_a05")?.evidence[0];
    const row = card?.gates.find((g) => g.name === "fail_to_pass");
    if (!card || !row) throw new Error("no card");
    const hash = row.artifactHash;
    const waive = (
      over: Partial<Extract<RunActionRequest, { kind: "waive_gate" }>> = {},
      actor = OWNER,
    ) =>
      b.act(
        "r_a05",
        {
          kind: "waive_gate",
          gate: "fail_to_pass",
          artifactHash: hash,
          reason: "The test can't fail on base: the file is new.",
          ...over,
        },
        actor,
      );
    expect(waive()).toMatchObject({ code: "not_applicable" }); // it passed
    row.result = "fail";
    expect(waive({ artifactHash: `sha256:${"1".repeat(64)}` })).toMatchObject({
      code: "stale_binding",
    });
    expect(waive({ reason: "because" })).toMatchObject({ code: "reason_required" });
    expect(waive({}, REQUESTER)).toMatchObject({ code: "separation_of_duties" });
    expect(waive({ gate: "tests" })).toMatchObject({ code: "not_applicable" }); // hard_mandatory
    expect(waive({ gate: "nope" })).toMatchObject({ code: "not_applicable" });
    expect(waive()).toEqual({ ok: true });
    const after = b.detail("r_a05", OWNER)?.evidence[0];
    expect(after?.gates.find((g) => g.name === "fail_to_pass")).toMatchObject({
      result: "waived",
      waiver: { by: OWNER },
    });
    expect(after?.gateSummary.waived).toBe(1);
    expectAllValid(b);
  });

  it("resolve_gate settles an inconclusive gate", () => {
    const b = backend();
    const row = b.peek("r_a05")?.evidence[0]?.gates.find((g) => g.name === "ai_review");
    if (!row) throw new Error("no row");
    const req = {
      kind: "resolve_gate",
      gate: "ai_review",
      artifactHash: row.artifactHash,
      pass: true,
      reason: "Read the diff myself; it's fine.",
    } as const;
    expect(b.act("r_a05", req, OWNER)).toMatchObject({ code: "not_applicable" });
    row.result = "inconclusive";
    expect(b.act("r_a05", { ...req, reason: "ok" }, OWNER)).toMatchObject({
      code: "reason_required",
    });
    expect(b.act("r_a05", req, OWNER)).toEqual({ ok: true });
    expect(
      b.detail("r_a05", OWNER)?.evidence[0]?.gates.find((g) => g.name === "ai_review")?.result,
    ).toBe("pass");
    expectAllValid(b);
  });

  it("resolve_gate lets the solo owner settle a soft gate on their own run, not in a team (#376)", () => {
    const settle = (b: DemoBackend, actor: Principal) => {
      const row = b.peek("r_a30")?.evidence[0]?.gates.find((g) => g.name === "fail_to_pass");
      if (!row) throw new Error("no row");
      return b.act(
        "r_a30",
        {
          kind: "resolve_gate",
          gate: "fail_to_pass",
          artifactHash: row.artifactHash,
          pass: true,
          reason: "Docs-only change; no test can fail on base.",
        },
        actor,
      );
    };
    const team = createDemoBackend({ now: () => NOW, team: true });
    expect(settle(team, OWNER)).toMatchObject({ code: "separation_of_duties" });
    const solo = backend();
    expect(b0(solo)).toBe("inconclusive");
    expect(settle(solo, OWNER)).toEqual({ ok: true });
    expect(b0(solo)).toBe("pass");
    expectAllValid(solo);
  });

  it("rerun_gate puts the gates back to running", () => {
    const b = backend();
    expect(b.act("r_a05", { kind: "rerun_gate", gate: "tests" }, OWNER)).toEqual({ ok: true });
    expect(b.detail("r_a05", OWNER)?.evidence[0]?.gateSummary.pending).toBe(1);
    expect(b.act("r_a02", { kind: "rerun_gate" }, OWNER)).toMatchObject({ code: "not_applicable" });
  });

  it("revert: only a merged change, once, with a reason", () => {
    const b = backend();
    const revert = (id: string, reason = "Prices are stale after an update.") =>
      b.act(id, { kind: "revert", reason }, OWNER);
    expect(revert("r_a05")).toMatchObject({ code: "not_applicable" });
    expect(revert("r_a09")).toMatchObject({ code: "not_applicable" }); // already reverted
    expect(revert("r_a08", "oops")).toMatchObject({ code: "reason_required" });
    expect(revert("r_a08")).toEqual({ ok: true });
    expect(toRunDetail(b.detail("r_a08", OWNER) as never).revert).toMatchObject({
      state: "opened",
      url: "https://github.com/acme/web/pull/1169",
    });
    expect(revert("r_a08")).toMatchObject({ code: "not_applicable" });
    expect(b.act("r_nope", { kind: "retry" }, OWNER)).toMatchObject({ ok: false, status: 404 });
    expectAllValid(b);
  });
});

describe("work items, the estimate and workflows", () => {
  it("lists every work item with its run, newest first", () => {
    const rows = backend().workItems();
    expect(rows.length).toBe(18);
    expect(rows[0]?.runIds).toEqual(["r_a01"]);
    for (const row of rows) expectValid("WorkItem", row.workItem);
  });

  it("creates a work item and its run; the same open title is a duplicate", () => {
    const b = backend();
    const made = b.createWorkItem({ title: "Add a dark mode toggle", body: "In settings." }, OWNER);
    expect(made).toEqual({ ok: true, workItemId: "w_n01", runId: "r_n01", duplicate: false });
    expect(b.detail("r_n01", OWNER)).toMatchObject({
      run: { status: "queued" },
      workItem: { requester: OWNER },
    });
    expect(b.detail("r_n01", OWNER)?.estimate?.usd.expected).toBeGreaterThan(0);
    expect(b.createWorkItem({ title: " add a dark mode toggle " }, OWNER)).toMatchObject({
      runId: "r_n01",
      duplicate: true,
    });
    expect(b.workItems()[0]?.workItem.id).toBe("w_n01");
    expectAllValid(b);
  });

  it("estimates a range with its basis", () => {
    const b = backend();
    const feature = b.estimate({ title: "Add SSO login" });
    expect(feature.basis).toMatchObject({ kind: "history", class: "feature" });
    expect(feature.usd.low).toBeLessThan(feature.usd.expected);
    expect(feature.usd.expected).toBeLessThan(feature.usd.high);
    expect(+feature.byStage.reduce((s, x) => s + x.usd, 0).toFixed(2)).toBe(feature.usd.expected);
    expect(b.estimate({ title: "Fix a typo in the README" }).basis.kind).toBe("prices");
  });

  it("serves the effective workflows", () => {
    const flows = backend().workflows();
    expect(flows.map((w) => w.name)).toEqual(["dev.issue-to-pr", "verify.pull_request"]);
    expect(flows[0]?.stages.find((s) => s.id === "plan")?.when).toBe("run.risk != 'low'");
  });
});

describe("viewerRights", () => {
  it("lets a second approver decide after the first when the quorum needs two", () => {
    const b = backend();
    const a = b.peek("r_a05")?.approvals.at(-1);
    if (!a?.quorum[0]) throw new Error("no approval");
    a.quorum[0].required = 2;
    expect(decide(b, "r_a05", "approve")).toEqual({ ok: true });
    expect(status(b, "r_a05")).toBe("awaiting_approval");
    expect(viewerRights(a, OWNER)).toEqual({ canDecide: false, refusal: "already_decided" });
    expect(decide(b, "r_a05", "approve", {}, SECOND)).toEqual({ ok: true });
    expect(status(b, "r_a05")).toBe("approved");
  });
});
