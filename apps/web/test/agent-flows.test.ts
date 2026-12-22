/**
 * The decision flows end to end, through the client the screens use (the fixture client over the
 * demo backend): from an Inbox row or a run to the request, to what the next read shows.
 */
import { describe, expect, it } from "vitest";
import { REFUSAL_TEXT } from "../src/data/actions.ts";
import { BLOB_HASH, BLOB_TEXT } from "../src/data/demo/blobs.ts";
import { createFixtureClient } from "../src/data/fixture-client.ts";
import {
  approvalAvailability,
  decisionInput,
  lineComment,
  openApprovalOf,
  planVersions,
  rowDecision,
  rowDecisionInput,
} from "../src/model/decisions.ts";
import type { RunEvent } from "../src/model/events.ts";
import type { InboxItem, RunDetail } from "../src/model/types.ts";
import { manualScheduler, NOW } from "./helpers.ts";

function setup() {
  const scheduler = manualScheduler(NOW);
  const client = createFixtureClient({ now: NOW, scheduler, fillers: 0, weeks: 1 });
  return { client, scheduler };
}
const rowOf = async (client: ReturnType<typeof setup>["client"], runId: string) => {
  const row = (await client.listInbox()).find((i) => i.runId === runId);
  if (!row) throw new Error(`no row for ${runId}`);
  return row as InboxItem;
};
const runOf = async (client: ReturnType<typeof setup>["client"], runId: string) => {
  const run = await client.getRun(runId);
  if (!run) throw new Error(`no run ${runId}`);
  return run as RunDetail;
};

describe("the demo shows agent runs next to the older demo runs", () => {
  it("lists them, with their Inbox rows first in each section", async () => {
    const { client } = setup();
    const runs = await client.listRuns();
    expect(
      runs
        .filter((r) => r.id.startsWith("r_a"))
        .map((r) => r.id)
        .sort(),
    ).toEqual([
      ...Array.from({ length: 17 }, (_, i) => `r_a${String(i + 1).padStart(2, "0")}`),
      "r_a30",
    ]);
    expect(runs.some((r) => r.id === "r_perf")).toBe(true);
    const inbox = await client.listInbox();
    expect(
      inbox.filter((i) => i.runId.startsWith("r_a")).map((i) => `${i.section}:${i.runId}`),
    ).toEqual([
      "approvals:r_a02",
      "approvals:r_a05",
      "questions:r_a06",
      "blocked:r_a07",
      "blocked:r_a14",
      "questions:r_a15",
      "approvals:r_a16",
      "approvals:r_a17",
    ]);
  });
});

describe("approve from the Inbox", () => {
  it("one click on a low-risk change: approved, then the bot applies and merges it", async () => {
    const { client, scheduler } = setup();
    const events: RunEvent[] = [];
    client.subscribeRun("r_a05", (e) => events.push(e));
    const row = await rowOf(client, "r_a05");
    expect(rowDecision(row, "approve", client.capabilities)).toEqual({ enabled: true });
    const input = rowDecisionInput(row, { decision: "approve", comment: "" });
    if (!input) throw new Error("no input");
    expect(await client.decide(input)).toEqual({ ok: true, value: undefined });
    // Subscribers are told to refetch, as after any live event
    expect(events.length).toBe(1);
    expect((await runOf(client, "r_a05")).state).toBe("approved");
    expect((await client.listInbox()).some((i) => i.runId === "r_a05")).toBe(false);
    scheduler.advance(1500);
    expect((await runOf(client, "r_a05")).state).toBe("applying");
    scheduler.advance(2500);
    const merged = await runOf(client, "r_a05");
    expect(merged.state).toBe("succeeded");
    expect(merged.resolution?.kind).toBe("merged");
    expect(merged.readiness?.headline).toMatch(/^Merged: 7 of 7/);
  });

  it("is refused for the requester, with the server's reason on the row and in the answer", async () => {
    const { client } = setup();
    client.setActingAs("u_marco");
    const row = await rowOf(client, "r_a05");
    expect(rowDecision(row, "approve", client.capabilities)).toEqual({
      enabled: false,
      reason: REFUSAL_TEXT.separation_of_duties,
    });
    // Even if the screen let it through, the server refuses, with the code
    const input = rowDecisionInput(row, { decision: "approve", comment: "" });
    if (!input) throw new Error("no input");
    expect(await client.decide(input)).toEqual({
      ok: false,
      code: "separation_of_duties",
      error: REFUSAL_TEXT.separation_of_duties,
    });
    expect((await runOf(client, "r_a05")).state).toBe("awaiting_approval");
  });

  it("request changes and reject from the row need their comment", async () => {
    const { client } = setup();
    const row = await rowOf(client, "r_a05");
    const empty = rowDecisionInput(row, { decision: "request_changes", comment: "" });
    expect(await client.decide(empty as never)).toMatchObject({
      ok: false,
      code: "reason_required",
    });
    const sent = rowDecisionInput(row, {
      decision: "request_changes",
      comment: "Lower-case it too.",
    });
    expect(await client.decide(sent as never)).toEqual({ ok: true, value: undefined });
    const run = await runOf(client, "r_a05");
    expect(run.state).toBe("running");
    expect(run.approvalViews?.at(-1)).toMatchObject({ status: "changes_requested" });
    expect(run.approvalViews?.at(-1)?.decisions.at(-1)?.comment).toBe("Lower-case it too.");

    const other = setup();
    const again = await rowOf(other.client, "r_a05");
    const reject = rowDecisionInput(again, {
      decision: "reject",
      comment: "We won't do this at all.",
    });
    expect((await other.client.decide(reject as never)).ok).toBe(true);
    expect((await runOf(other.client, "r_a05")).state).toBe("rejected");
  });
});

describe("plan review", () => {
  it("loads the plan and the version it replaced from the blob store, by hash", async () => {
    const { client } = setup();
    const run = await runOf(client, "r_a02");
    const versions = planVersions(run);
    const now = await client.getBlob(versions.current?.hash ?? "");
    const before = await client.getBlob(versions.previous?.hash ?? "");
    expect(now).toEqual({
      ok: true,
      value: {
        hash: BLOB_HASH.planWebhookV2,
        mediaType: "text/markdown",
        text: BLOB_TEXT.planWebhookV2.text,
      },
    });
    expect(before.ok && before.value.text).toBe(BLOB_TEXT.planWebhookV1.text);
    expect((await client.getBlob(`sha256:${"0".repeat(64)}`)).ok).toBe(false);
  });

  it("approving binds to the plan's hash and starts the implementation", async () => {
    const { client } = setup();
    const run = await runOf(client, "r_a02");
    const approval = openApprovalOf(run);
    if (!approval) throw new Error("no open approval");
    expect(approvalAvailability(approval, client.capabilities)).toEqual({ enabled: true });
    const input = decisionInput(run.id, approval, { decision: "approve", comment: "" });
    expect(input.bindsTo).toEqual([{ name: "spec", hash: BLOB_HASH.planWebhookV2 }]);
    expect(await client.decide(input)).toEqual({ ok: true, value: undefined });
    const after = await runOf(client, "r_a02");
    expect(after.state).toBe("running");
    expect(after.stages.find((s) => s.id === "implement")?.state).toBe("running");
    expect(openApprovalOf(after)).toBeUndefined();
  });

  it("requesting changes sends the line comments to the agent with the comment", async () => {
    const { client } = setup();
    const run = await runOf(client, "r_a02");
    const approval = openApprovalOf(run);
    if (!approval) throw new Error("no open approval");
    const comments = [lineComment(14, "5. After the last attempt, …", "Name the table's columns.")];
    const r = await client.decide(
      decisionInput(run.id, approval, {
        decision: "request_changes",
        comment: "One more thing.",
        comments,
      }),
    );
    expect(r.ok).toBe(true);
    const after = await runOf(client, "r_a02");
    expect(after.approvalViews?.at(-1)?.decisions.at(-1)).toMatchObject({
      decision: "request_changes",
      comment: "One more thing.",
      comments,
    });
    expect(after.stages.find((s) => s.id === "plan")).toMatchObject({
      state: "running",
      attempts: 3,
    });
  });

  it("a decision on the version that was replaced is refused as stale", async () => {
    const { client } = setup();
    const run = await runOf(client, "r_a02");
    const open = openApprovalOf(run);
    const old = run.approvalViews?.[0];
    if (!open || !old) throw new Error("no approvals");
    // What a tab left open on version 1 would send: the open approval, but the old plan's hash
    const r = await client.decide({
      ...decisionInput(run.id, open, { decision: "approve", comment: "" }),
      bindsTo: old.bindsTo,
    });
    expect(r).toEqual({ ok: false, code: "stale_binding", error: REFUSAL_TEXT.stale_binding });
    expect((await runOf(client, "r_a02")).state).toBe("awaiting_approval");
  });
});

describe("questions, blocks and revert", () => {
  it("answers the open question by its id; the run works again", async () => {
    const { client } = setup();
    const row = await rowOf(client, "r_a06");
    expect(row.question?.questionId).toBe("q_a06_1");
    expect(row.question?.options?.length).toBe(2);
    const r = await client.act("r_a06", {
      kind: "answer",
      text: row.question?.options?.[1] ?? "",
      questionId: row.question?.questionId,
    });
    expect(r).toEqual({ ok: true, value: undefined });
    const run = await runOf(client, "r_a06");
    expect(run.state).toBe("running");
    expect(run.question).toBeUndefined();
    expect((await client.listInbox()).some((i) => i.runId === "r_a06")).toBe(false);
    // Without the id nothing is sent: the answer must name the question that was shown
    const blind = await setup().client.act("r_a06", { kind: "answer", text: "No" });
    expect(blind.ok).toBe(false);
  });

  it("a budget-blocked run can be tried again, guided or canceled", async () => {
    const { client } = setup();
    expect((await runOf(client, "r_a07")).blocked?.reason).toBe("budget_exceeded");
    expect(await client.act("r_a07", { kind: "guide", text: "Only src/billing." })).toEqual({
      ok: true,
      value: undefined,
    });
    expect((await runOf(client, "r_a07")).state).toBe("running");
    expect(await client.act("r_a07", { kind: "retry" })).toMatchObject({
      ok: false,
      code: "not_applicable",
    });
    expect((await client.act("r_a07", { kind: "cancel", reason: "Too big" })).ok).toBe(true);
    expect((await runOf(client, "r_a07")).state).toBe("canceled");
  });

  it("reverts a merged change once, with a reason", async () => {
    const { client } = setup();
    const before = await runOf(client, "r_a08");
    expect(before.resolution).toMatchObject({ kind: "merged" });
    expect(before.revert).toBeUndefined();
    expect(await client.act("r_a08", { kind: "revert", reason: "short" })).toMatchObject({
      ok: false,
      code: "reason_required",
    });
    expect(
      (await client.act("r_a08", { kind: "revert", reason: "It broke the install docs." })).ok,
    ).toBe(true);
    expect((await runOf(client, "r_a08")).revert).toMatchObject({ state: "opened" });
    expect(
      await client.act("r_a08", { kind: "revert", reason: "It broke the install docs." }),
    ).toMatchObject({
      ok: false,
      code: "not_applicable",
    });
    // A run that was already reverted on the forge offers no revert
    expect((await runOf(client, "r_a09")).resolution?.reverted).toBeDefined();
  });
});

describe("new work item", () => {
  it("estimates first, then starts a run the Work items screen lists", async () => {
    const { client } = setup();
    const request = { title: "Add SSO login", body: "With Okta." };
    const estimate = await client.estimate(request);
    expect(estimate.ok && estimate.value.usd.low).toBeGreaterThan(0);
    expect((await client.listWorkItems()).some((w) => w.workItem.title === request.title)).toBe(
      false,
    );
    const made = await client.createWorkItem(request);
    if (!made.ok) throw new Error(made.error);
    expect(made.value.duplicate).toBe(false);
    const run = await runOf(client, made.value.runId);
    expect(run).toMatchObject({ state: "queued", title: "Add SSO login", requesterId: "u_avery" });
    expect(run.estimate).toBeDefined();
    const rows = await client.listWorkItems();
    expect(rows[0]).toMatchObject({
      workItem: { title: "Add SSO login" },
      runIds: [made.value.runId],
    });
    expect(await client.createWorkItem(request)).toMatchObject({
      ok: true,
      value: { runId: made.value.runId, duplicate: true },
    });
    expect(await client.createWorkItem({ title: "  " })).toMatchObject({ ok: false });
  });

  it("lists the older demo runs as work items too, and serves the workflows", async () => {
    const { client } = setup();
    const rows = await client.listWorkItems();
    expect(rows.length).toBeGreaterThan(9);
    expect(rows.every((r) => r.runIds.length === 1)).toBe(true);
    expect((await client.listWorkflows()).map((w) => w.name)).toContain("dev.issue-to-pr");
  });
});
