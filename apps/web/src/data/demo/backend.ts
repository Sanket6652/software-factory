/**
 * A small agent-run backend in memory, shaped by packages/contracts/src/api.ts and nothing else:
 * the read models of an agent run with the viewer's rights, the Inbox items for approvals,
 * questions and blocks, every action kind with its refusals, work items, the estimate, workflows
 * and blobs.
 *
 * It backs the demo data (the fixture client maps its answers exactly as the HTTP client maps a
 * server's) and the fake server in the tests. It is not the engine: it does the least that makes
 * each action's effect visible, and refuses what the contract says a server refuses.
 */
import type {
  ActionRefusal,
  ApprovalInboxItem,
  ApprovalView,
  Binding,
  BlockedInboxItem,
  BoundArtifact,
  CostEstimate,
  EvidenceCard,
  FactoryEvent,
  InboxAction,
  InboxItem,
  Principal,
  QuestionInboxItem,
  RunActionRequest,
  RunDetailResponse,
  RunStatus,
  RunSummary,
  WorkflowsResponse,
  WorkItem,
  WorkItemCreated,
  WorkItemCreateRequest,
  WorkItemsResponse,
} from "@agentrail/contracts";
import { MIN_REASON, webChannelRestriction, webDecisions } from "../../model/decisions.ts";
import { REFUSAL_TEXT } from "../actions.ts";
import { type DemoBlob, demoBlobs } from "./blobs.ts";
import {
  type AgentRun,
  BOT,
  DEMO_WORKFLOWS,
  demoRuns,
  estimateFor,
  event,
  type Log,
  OWNER,
  REPO,
  rail,
  type StoredApproval,
  summarize,
  WORKFLOW,
  WORKFLOW_DIGEST,
} from "./scenarios.ts";

export type ActionOutcome =
  | { ok: true }
  | { ok: false; status: 404 | 409; error: string; code?: ActionRefusal };

export type DemoBackend = {
  has(runId: string): boolean;
  runs(): RunSummary[];
  detail(runId: string, viewer: Principal): RunDetailResponse | null;
  inbox(viewer: Principal): InboxItem[];
  /** One person's action. `key` is the Idempotency-Key: the same key lands once. */
  act(runId: string, request: RunActionRequest, actor: Principal, key?: string): ActionOutcome;
  /** The next step that needs no person (an approved change is applied, then merged). */
  advance(runId: string): boolean;
  workItems(): WorkItemsResponse;
  createWorkItem(request: WorkItemCreateRequest, requester: Principal): WorkItemCreated;
  estimate(request: WorkItemCreateRequest): CostEstimate;
  workflows(): WorkflowsResponse;
  blob(hash: string): DemoBlob | null;
  /** The whole log, in order */
  events(): FactoryEvent[];
  /** The run itself, for tests that need to arrange a state */
  peek(runId: string): AgentRun | undefined;
  /** The worker's report of a live guidance (ADR-0020 §5): `session.guidance_delivered`, once */
  guidanceDelivered(
    runId: string,
    guidanceId: string,
    outcome: "interrupted" | "next_turn" | "injected" | "unsupported" | "not_delivered",
  ): boolean;
};

export type DemoBackendOptions = {
  now: () => number;
  /** The seeded runs; default: the nine demo scenarios */
  runs?: AgentRun[];
  log?: Log;
  /** The team demo: separation of duties everywhere. Solo: the owner may settle a soft gate on their own run. */
  team?: boolean;
};

const FINAL: ReadonlySet<RunStatus> = new Set<RunStatus>([
  "succeeded",
  "no_op",
  "rejected",
  "failed",
  "expired",
  "canceled",
  "rolled_back",
]);

const sameBindings = (a: readonly Binding[], b: readonly Binding[]): boolean =>
  a.length === b.length && a.every((x) => b.some((y) => y.name === x.name && y.hash === x.hash));

const has = (list: readonly Principal[], p: Principal) => list.some((x) => x.id === p.id);

/** May this person decide this approval now? The same answer `decide` gives. */
export function viewerRights(
  approval: StoredApproval,
  viewer: Principal,
  requester?: Principal,
): ApprovalView["viewer"] {
  if (approval.status !== "open") return { canDecide: false, refusal: "already_decided" };
  const offered = webDecisions(approval.rules);
  if (webChannelRestriction(approval.rules?.channels) || offered.length === 0)
    return { canDecide: false, refusal: "invalid_decision" };
  if (approval.decisions.some((d) => d.actor.id === viewer.id && d.decision !== "respond"))
    return { canDecide: false, refusal: "already_decided" };
  const canWithdraw =
    viewer.kind === "user" && requester?.id === viewer.id && offered.includes("reject");
  const rights = canWithdraw ? { canWithdraw: true } : {};
  if (has(approval.excluded, viewer) || viewer.kind !== "user")
    return { ...rights, canDecide: false, refusal: "separation_of_duties" };
  if (!approval.quorum.some((g) => has(g.eligible, viewer)))
    return { ...rights, canDecide: false, refusal: "not_eligible" };
  return { ...rights, canDecide: true };
}

const openApproval = (r: AgentRun) => r.approvals.findLast((a) => a.status === "open");

/**
 * Who may answer a question, steer or retry a run: the engine's rule (packages/workflow,
 * `requireSteerer`): the requester, whoever started the run, or the factory's owner.
 */
export function maySteer(r: AgentRun, actor: Principal): boolean {
  return [r.workItem.requester, r.run.initiator, OWNER].some((p) => p?.id === actor.id);
}

/**
 * The run's own agent attempt running now (not a fanout branch's): the last agent `stage.started`
 * with no `stage.completed` or `lease.expired` after it.
 */
export function runningStageOf(r: AgentRun): { id: string; attempt: number } | undefined {
  const open = new Map<string, { id: string; attempt: number }>();
  const lease = new Map<string, string>();
  for (const e of r.events) {
    if (e.type === "stage.started" && e.payload.kind === "agent" && !e.payload.stage.branch) {
      const k = `${e.payload.stage.id}#${e.payload.stage.attempt}`;
      open.set(k, { id: e.payload.stage.id, attempt: e.payload.stage.attempt });
      if (e.payload.leaseId) lease.set(e.payload.leaseId, k);
    } else if (e.type === "stage.completed")
      open.delete(`${e.payload.stage.id}#${e.payload.stage.attempt}`);
    else if (e.type === "lease.expired") {
      const k = lease.get(e.payload.leaseId);
      if (k) open.delete(k);
    }
  }
  return [...open.values()].at(-1);
}

/** The key of the effect a run blocked as `outcome_unknown` waits on, from its last block. */
export function unknownEffect(r: AgentRun): string | undefined {
  for (let i = r.events.length - 1; i >= 0; i--) {
    const e = r.events[i];
    if (e?.type === "run.status_changed" && e.payload.to === "blocked")
      return e.payload.blocked?.effect;
  }
  return undefined;
}

/** The engine refuses `retry` on a gate failure, except after the merge (`verify_live`). */
export function retryRefusal(r: AgentRun): string | undefined {
  if (r.run.blocked?.reason !== "gate_failed") return undefined;
  if (r.run.currentStage === "verify_live") return undefined;
  return "Gate failures need guidance, a waiver or a rejection, not a retry.";
}

/** A rough class from the words of a request, for the estimate's basis. */
function classOf(request: WorkItemCreateRequest): { cls: string; risk: "low" | "medium" } {
  const text =
    `${request.title} ${request.body ?? ""} ${(request.labels ?? []).join(" ")}`.toLowerCase();
  if (/\b(doc|docs|readme|typo)\b/.test(text)) return { cls: "docs", risk: "low" };
  if (/\b(fix|bug|crash|broken|error)\b/.test(text)) return { cls: "bugfix", risk: "low" };
  return { cls: "feature", risk: "medium" };
}

export function createDemoBackend(opts: DemoBackendOptions): DemoBackend {
  const log: Log = opts.log ?? { next: 1 };
  const runs: AgentRun[] = opts.runs ?? demoRuns(opts.now(), log);
  const blobs = demoBlobs();
  const byId = (id: string) => runs.find((r) => r.run.id === id);
  const seen = new Map<string, ActionOutcome>();
  let created = 0;

  const emit = (
    r: AgentRun,
    type: FactoryEvent["type"],
    actor: FactoryEvent["actor"],
    payload: Record<string, unknown>,
  ) => {
    r.events.push(event(log, r.run.id, type, opts.now(), actor, { runId: r.run.id, ...payload }));
    r.run.updatedAt = new Date(opts.now()).toISOString();
  };
  const system: FactoryEvent["actor"] = { kind: "system", component: "coordinator" };
  const user = (p: Principal): FactoryEvent["actor"] => ({ kind: "user", id: p.id });

  function setStatus(
    r: AgentRun,
    to: RunStatus,
    extra: Record<string, unknown> = {},
    actor: FactoryEvent["actor"] = system,
  ) {
    const from = r.run.status;
    r.run.status = to;
    delete r.run.waiting;
    delete r.run.blocked;
    delete r.run.reason;
    emit(r, "run.status_changed", actor, { from, to, ...extra });
  }

  let guidanceN = 0;

  const refuse = (code: ActionRefusal, error?: string): ActionOutcome => ({
    ok: false,
    status: 409,
    error: error ?? REFUSAL_TEXT[code],
    code,
  });

  function decide(
    r: AgentRun,
    q: Extract<RunActionRequest, { kind: "decide" }>,
    actor: Principal,
  ): ActionOutcome {
    const a = r.approvals.find((x) => x.approvalId === q.approvalId);
    if (!a) return refuse("not_applicable", "This run has no such approval");
    // A decision made on a version that is no longer the approval's is never recorded
    if (!sameBindings(a.bindsTo, q.bindsTo)) return refuse("stale_binding");
    if (a.status !== "open") return refuse("already_decided");
    const rights = viewerRights(a, actor, r.workItem.requester);
    if (!webDecisions(a.rules).includes(q.decision)) return refuse("invalid_decision");
    const withdrawing = q.decision === "reject" && rights.canWithdraw;
    if (!rights.canDecide && !withdrawing) return refuse(rights.refusal ?? "not_eligible");
    const comment = q.comment?.trim() ?? "";
    // The contract: a comment is required to request changes or reject (line comments add to
    // it, they don't replace it), and a rejection's reason has at least 10 characters
    const min =
      a.rules?.reason || q.decision === "reject"
        ? MIN_REASON
        : q.decision === "request_changes"
          ? 1
          : 0;
    if (comment.length < min) return refuse("reason_required");
    a.decisions.push({
      actor,
      decision: q.decision,
      channel: "web",
      ...(comment ? { comment } : {}),
      ...(q.comments && q.comments.length > 0 ? { comments: q.comments } : {}),
      at: new Date(opts.now()).toISOString(),
    });
    emit(r, "approval.decided", user(actor), {
      approvalId: a.approvalId,
      decision: q.decision,
      bindsTo: a.bindsTo,
      channel: "web",
      ...(comment ? { comment } : {}),
    });
    const plan = a.stage.id === "plan_review";
    const card = r.evidence[0];
    if (card && !plan)
      card.approvals = [
        ...(card.approvals ?? []),
        {
          by: actor,
          decision: q.decision,
          at: new Date(opts.now()).toISOString(),
          hash: a.bindsTo[0]?.hash as string,
          stale: false,
          channel: "web",
          ...(comment ? { comment } : {}),
        },
      ];
    if (q.decision === "reject") {
      a.status = "rejected";
      setStatus(r, "rejected", { reason: "approval_rejected" });
      r.run.detail = withdrawing
        ? "Withdrawn by the requester"
        : `Rejected by ${actor.displayName ?? actor.id}`;
      r.run.stages = rail(a.stage.id, "failed", { skipPlan: r.run.riskTier === "low" });
      return { ok: true };
    }
    if (q.decision === "request_changes") {
      a.status = "changes_requested";
      const back = plan ? "plan" : "implement";
      const attempt = a.stage.attempt + 1;
      setStatus(r, "running");
      emit(r, "stage.retry_scheduled", system, {
        stage: { id: back, attempt },
        cause: "changes_requested",
        retriesUsed: attempt - 1,
        retriesMax: 2,
      });
      r.run.detail = plan
        ? "The agent is revising the plan with your comments"
        : "The agent is working on the changes you asked for";
      r.run.stages = rail(back, "running", {
        skipPlan: r.run.riskTier === "low",
        attempts: { [back]: attempt },
      });
      r.run.currentStage = back;
      return { ok: true };
    }
    const group = a.quorum.find((g) => has(g.eligible, actor));
    if (group) group.approvals++;
    const received = a.quorum.reduce((total, g) => total + Math.min(g.approvals, g.required), 0);
    if (!plan && r.run.approvals) r.run.approvals = { ...r.run.approvals, received };
    if (!plan && card?.quorum) card.quorum = { ...card.quorum, received };
    if (!a.quorum.every((g) => g.approvals >= g.required)) return { ok: true };
    a.status = "satisfied";
    emit(r, "approval.satisfied", system, { approvalId: a.approvalId, bindsTo: a.bindsTo });
    if (r.run.approvals)
      r.run.approvals = { ...r.run.approvals, received: r.run.approvals.required };
    if (card?.quorum) card.quorum = { ...card.quorum, received: card.quorum.required };
    if (plan) {
      setStatus(r, "running");
      r.run.detail = "The agent is implementing the approved plan";
      r.run.stages = rail("implement", "running");
      r.run.currentStage = "implement";
    } else {
      setStatus(r, "approved");
      r.run.detail = "Approved; the bot will merge the pull request";
      r.run.stages = rail("mark_ready", "pending", { skipPlan: r.run.riskTier === "low" });
      r.run.currentStage = "mark_ready";
    }
    return { ok: true };
  }

  /** The gate a waiver or a resolution names, on the version the person saw. */
  function gateOn(r: AgentRun, gate: string, artifactHash: string) {
    const card = r.evidence[0];
    const row = card?.gates.find((g) => g.name === gate);
    if (!card || !row)
      return {
        found: false as const,
        refusal: refuse("not_applicable", `No gate "${gate}" on this run`),
      };
    if (row.artifactHash !== artifactHash || card.approving[0]?.hash !== artifactHash)
      return { found: false as const, refusal: refuse("stale_binding") };
    return { found: true as const, card, row };
  }

  function recount(r: AgentRun, card: EvidenceCard) {
    card.gateSummary = summarize(card.gates);
    r.run.gates = card.gateSummary;
  }

  function apply(r: AgentRun, q: RunActionRequest, actor: Principal): ActionOutcome {
    const status = r.run.status;
    switch (q.kind) {
      case "decide":
        return decide(r, q, actor);
      case "answer": {
        if (status !== "awaiting_input" || r.question?.questionId !== q.questionId)
          return refuse("not_applicable", "That question is no longer open");
        if (r.question.owner.id !== actor.id && !maySteer(r, actor))
          return refuse(
            "not_eligible",
            "Only the requester, whoever started the run, or the factory's owner can do this.",
          );
        if (q.text.trim().length === 0) return refuse("reason_required", "Write an answer first");
        emit(r, "run.input_received", user(actor), { questionId: q.questionId, answer: q.text });
        const stage = r.question.stage.id;
        delete r.question;
        setStatus(r, "running");
        r.run.detail = "The agent has your answer and is working again";
        r.run.stages = rail(stage, "running", { skipPlan: false });
        return { ok: true };
      }
      case "guide": {
        if (q.live) {
          // ADR-0020 §5: guidance for the attempt running now, delivered into its session
          const stage = runningStageOf(r);
          if (status !== "running" || !stage)
            return refuse("not_applicable", "Live guidance needs an agent attempt running now");
          if (q.message.trim().length === 0)
            return refuse("reason_required", "Write the guidance first");
          if (q.message.length > 4000)
            return refuse("reason_required", "Live guidance is at most 4,000 characters");
          guidanceN++;
          emit(r, "session.guidance_sent", user(actor), {
            stage,
            guidanceId: `g_${r.run.id}_${guidanceN}`,
            message: q.message,
            mode: q.live,
          });
          return { ok: true };
        }
        if (status !== "blocked" && status !== "running")
          return refuse("not_applicable", "Only a working or blocked run takes guidance");
        if (q.message.trim().length === 0)
          return refuse("reason_required", "Write the guidance first");
        const stage = r.run.currentStage ?? "implement";
        emit(r, "stage.retry_scheduled", system, {
          stage: { id: stage, attempt: 2 },
          cause: "guidance",
          retriesUsed: 0,
          retriesMax: 2,
        });
        if (status === "blocked") setStatus(r, "running");
        r.run.detail = "The agent is working again with your guidance";
        r.run.stages = rail(stage, "running", { skipPlan: r.run.riskTier === "low" });
        return { ok: true };
      }
      case "retry": {
        if (status !== "blocked")
          return refuse("not_applicable", "Only a blocked run can be tried again");
        const budget =
          r.run.blocked?.reason === "budget_exceeded" ? r.run.blocked.budget : undefined;
        if (q.overBudget) {
          // ADR-0019 §6: past that one window, by its owner (the caller checks the role)
          if (!budget)
            return refuse(
              "not_applicable",
              "Only a run refused at admission can start over budget",
            );
          if (q.overBudget.reason.trim().length < MIN_REASON)
            return refuse("reason_required", `Say why in at least ${MIN_REASON} characters`);
          emit(r, "budget.reserved", user(actor), {
            usd: budget.expectedUsd,
            basis: "estimate",
            scopes: [budget.scope],
            override: { scope: budget.scope, window: budget.window, reason: q.overBudget.reason },
          });
          setStatus(r, "running", {}, user(actor));
          r.run.detail = "Started over budget; the agent is triaging";
          r.run.stages = rail("triage", "running", { skipPlan: r.run.riskTier === "low" });
          r.run.currentStage = "triage";
          return { ok: true };
        }
        if (budget) {
          // Admitted again by the same rule: the window hasn't room, so it blocks again
          const detail = r.run.detail ?? "It still doesn't fit its budget";
          emit(r, "run.status_changed", system, {
            from: "blocked",
            to: "blocked",
            reason: "budget_exceeded",
            detail,
            ...(r.run.waiting
              ? { waiting: { owner: r.run.waiting.owner, deadline: r.run.waiting.deadline } }
              : {}),
            blocked: { budget },
          });
          return { ok: true };
        }
        const no = retryRefusal(r);
        if (no) return refuse("not_applicable", no);
        if (r.run.blocked?.reason === "needs_connection") {
          // P2-24: a retry rechecks the connections now; the attempt starts once they are there
          const stage = r.run.currentStage ?? "implement";
          setStatus(r, "queued", {
            reason: "checking_connections",
            detail: `Checking the connections ${stage} needs.`,
            stage: { id: stage, attempt: 1 },
          });
          r.run.reason = "checking_connections";
          r.run.detail = `Checking the connections ${stage} needs.`;
          return { ok: true };
        }
        if (r.run.blocked?.reason === "outcome_unknown") {
          // ADR-0018: the stored effect again, under its own key, after a lookup
          const key = unknownEffect(r);
          if (q.effect !== undefined && q.effect !== key)
            return refuse("not_applicable", "That isn't the effect this run is blocked on");
          setStatus(r, "queued");
          r.run.detail = `Looking up ${key ?? "the effect"} first, then trying it again under the same key`;
          r.run.stages = rail(r.run.currentStage ?? "open_pr", "pending", {
            skipPlan: r.run.riskTier === "low",
          });
          return { ok: true };
        }
        setStatus(r, "queued");
        r.run.detail = "Queued to try again";
        r.run.stages = rail(r.run.currentStage ?? "implement", "pending", {
          skipPlan: r.run.riskTier === "low",
        });
        return { ok: true };
      }
      case "cancel": {
        if (FINAL.has(status) || status === "applying")
          return refuse("not_applicable", "This run has ended or is being applied");
        for (const a of r.approvals) if (a.status === "open") a.status = "invalidated";
        delete r.question;
        setStatus(r, "canceled", q.reason ? { detail: q.reason } : {});
        r.run.detail = q.reason ? `Canceled: ${q.reason}` : "Canceled";
        return { ok: true };
      }
      case "rerun_gate": {
        const card = r.evidence[0];
        if (!card || FINAL.has(status))
          return refuse("not_applicable", "There are no gates to run again");
        for (const row of card.gates)
          if (q.gate === undefined || row.name === q.gate) {
            row.state = "running";
            delete row.result;
          }
        recount(r, card);
        return { ok: true };
      }
      case "waive_gate":
      case "resolve_gate": {
        const found = gateOn(r, q.gate, q.artifactHash);
        if (!found.found) return found.refusal;
        const { card, row } = found;
        if (q.reason.trim().length < 10) return refuse("reason_required");
        // Solo mode has one person: the owner settles a soft gate on their own run (#376)
        const soloSettle =
          q.kind === "resolve_gate" &&
          !opts.team &&
          actor.id === OWNER.id &&
          row.enforcement === "soft_mandatory";
        if ((actor.id === r.workItem.requester.id && !soloSettle) || actor.kind !== "user")
          return refuse("separation_of_duties");
        if (q.kind === "waive_gate") {
          if (
            row.enforcement !== "soft_mandatory" ||
            (row.result !== "fail" && row.result !== "error")
          )
            return refuse("not_applicable", "Only a failed soft_mandatory gate can be waived");
          const previousResult = row.result;
          row.result = "waived";
          row.waiver = { by: actor, reason: q.reason, at: new Date(opts.now()).toISOString() };
          emit(r, "gate.waived", user(actor), {
            stage: { id: "verify", attempt: 1 },
            gate: q.gate,
            artifactHash: q.artifactHash,
            enforcement: "soft_mandatory",
            previousResult,
            reason: q.reason,
          });
        } else {
          if (row.result !== "inconclusive")
            return refuse("not_applicable", "Only an inconclusive gate can be settled");
          row.result = q.pass ? "pass" : "fail";
          row.summary = `settled as ${row.result} by ${actor.displayName ?? actor.id}`;
          emit(r, "gate.inconclusive_resolved", user(actor), {
            stage: { id: "verify", attempt: 1 },
            gate: q.gate,
            artifactHash: q.artifactHash,
            resolution: row.result,
            reason: q.reason,
          });
        }
        recount(r, card);
        return { ok: true };
      }
      case "revert": {
        const merged = r.events.some(
          (e) => e.type === "change.resolved" && e.payload.resolution === "merged",
        );
        const already = r.events.some(
          (e) =>
            e.type === "change.reverted" ||
            (e.type === "effect.requested" && e.payload.effect === "github.revert"),
        );
        if (!merged || already)
          return refuse(
            "not_applicable",
            already ? "A revert was already asked for" : "Only a merged change can be reverted",
          );
        if (q.reason.trim().length < 10) return refuse("reason_required");
        const key = `${r.run.id}:revert:1:github.revert`;
        const pr = r.artifacts.findLast((a) => a.pullRequest)?.pullRequest;
        emit(r, "effect.requested", user(actor), {
          stage: { id: "revert", attempt: 1 },
          idempotencyKey: key,
          effect: "github.revert",
          // An "effector" actor must name an approval, and the API's revert action has none
          kind: "outbox",
          params: { reason: q.reason },
        });
        emit(
          r,
          "effect.succeeded",
          { kind: "system", component: "outbox" },
          {
            idempotencyKey: key,
            effect: "github.revert",
            kind: "outbox",
            externalUrl: `https://github.com/${REPO}/pull/${(pr?.number ?? 1000) + 100}`,
          },
        );
        r.run.detail = "A revert pull request is open";
        return { ok: true };
      }
    }
  }

  const link = (r: AgentRun) => ({
    title: r.run.workItem.title,
    run: { id: r.run.id, status: r.run.status, ...(r.run.reason ? { reason: r.run.reason } : {}) },
    workItem: r.run.workItem,
    workflow: r.run.workflow,
    ...(r.run.riskTier ? { riskTier: r.run.riskTier } : {}),
    stages: r.run.stages,
    gates: r.run.gates,
    cost: r.run.cost,
    time: r.run.time,
  });

  function approvalItem(r: AgentRun, a: StoredApproval, viewer: Principal): ApprovalInboxItem {
    const rights = viewerRights(a, viewer, r.workItem.requester);
    const why = rights.refusal ? REFUSAL_TEXT[rights.refusal] : undefined;
    const eligible = a.quorum.flatMap((g) => g.eligible);
    const plan = a.stage.id === "plan_review";
    const approving: BoundArtifact[] = a.bindsTo.map((b) => {
      const view = r.artifacts.find((x) => x.hash === b.hash);
      const bound = r.run.artifact?.hash === b.hash ? r.run.artifact : undefined;
      return bound ?? { name: b.name, type: view?.type ?? "text/spec", hash: b.hash };
    });
    const button = (id: InboxAction["id"], label: string, extra: Partial<InboxAction> = {}) => ({
      id,
      label,
      ...extra,
      ...(why ? { disabledReason: why } : {}),
    });
    return {
      id: `approval:${a.approvalId}`,
      kind: "approval",
      ...link(r),
      owner: eligible[0] ?? OWNER,
      assignees: eligible,
      mine: rights.canDecide || rights.canWithdraw === true,
      why: plan
        ? "The agent wrote a plan. Nothing is implemented until it is approved"
        : (r.evidence[0]?.readiness?.headline ?? "A change waits for review"),
      since: r.run.waiting?.since ?? r.run.updatedAt,
      ...(a.expiresAt ? { deadline: { at: a.expiresAt, action: "expires" as const } } : {}),
      actions: [
        ...(!webChannelRestriction(a.rules?.channels)
          ? webDecisions(a.rules).map((decision) => {
              if (decision === "approve")
                return button(decision, "Approve", { primary: true, shortcut: "A" });
              return button(decision, decision === "reject" ? "Reject" : "Request changes");
            })
          : []),
        { id: "open", label: rights.canWithdraw ? "Withdraw request" : "Open", shortcut: "O" },
      ],
      approval: {
        approvalId: a.approvalId,
        policy: a.policy,
        approving,
        quorum: {
          required: a.quorum.reduce((s, g) => s + g.required, 0),
          received: a.quorum.reduce((s, g) => s + g.approvals, 0),
          groups: a.quorum.map((g) => ({
            group: g.group,
            required: g.required,
            received: g.approvals,
          })),
          eligible,
        },
        viewerApproved: a.decisions.some(
          (d) => d.actor.id === viewer.id && d.decision === "approve",
        ),
        friction: {
          viewArtifact: plan || r.run.riskTier !== "low",
          reason: a.rules?.reason ?? false,
          channels: a.rules?.channels ?? ["web", "github_review"],
        },
        ...(a.expiresAt ? { ladder: { expireAt: a.expiresAt } } : {}),
        autonomyMode: "approve",
      },
    };
  }

  function inbox(viewer: Principal): InboxItem[] {
    const out: InboxItem[] = [];
    for (const r of runs) {
      const a = openApproval(r);
      if (a && r.run.status === "awaiting_approval") out.push(approvalItem(r, a, viewer));
      if (r.question && r.run.status === "awaiting_input") {
        // The person asked, and anyone the engine lets answer (the factory's owner among them)
        const mine = r.question.owner.id === viewer.id || maySteer(r, viewer);
        const item: QuestionInboxItem = {
          id: `question:${r.question.questionId}`,
          kind: "question",
          ...link(r),
          owner: r.question.owner,
          assignees: [r.question.owner],
          mine,
          why: "The agent can't continue without an answer",
          since: r.question.askedAt,
          actions: [
            {
              id: "answer",
              label: "Answer",
              primary: true,
              ...(mine
                ? {}
                : { disabledReason: `${r.question.owner.displayName ?? "The owner"} is asked` }),
            },
            { id: "open", label: "Open" },
          ],
          question: {
            questionId: r.question.questionId,
            text: r.question.question,
            ...(r.question.options ? { options: r.question.options } : {}),
            askedAt: r.question.askedAt,
            stageId: r.question.stage.id,
          },
        };
        out.push(item);
      }
      // A run waiting on its dependencies' merges needs nobody (2d): it moves on its own
      if (
        r.run.status === "blocked" &&
        r.run.blocked &&
        r.run.blocked.reason !== "waiting_on_dependency"
      ) {
        const owner = r.run.waiting?.owner ?? OWNER;
        const item: BlockedInboxItem = {
          id: `blocked:${r.run.id}`,
          kind: "blocked",
          ...link(r),
          owner,
          assignees: [owner],
          mine: owner.id === viewer.id,
          why: r.run.detail ?? r.run.blocked.reason,
          since: r.run.waiting?.since ?? r.run.updatedAt,
          // Only what the engine accepts: a gate failure takes guidance or a waiver, not a retry;
          // a missing connection is connected (`factory connect`), then checked again
          actions:
            r.run.blocked.reason === "needs_connection"
              ? [
                  { id: "retry", label: "Check again", primary: true },
                  { id: "cancel", label: "Cancel" },
                  { id: "open", label: "Open" },
                ]
              : retryRefusal(r)
                ? [
                    { id: "guide", label: "Guide", primary: true },
                    { id: "waive", label: "Waive" },
                    { id: "cancel", label: "Cancel" },
                    { id: "open", label: "Open" },
                  ]
                : [
                    {
                      id: "retry",
                      label:
                        r.run.blocked.reason === "outcome_unknown"
                          ? "Check, then retry"
                          : "Try again",
                      primary: true,
                    },
                    { id: "guide", label: "Guide" },
                    { id: "cancel", label: "Cancel" },
                    { id: "open", label: "Open" },
                  ],
          blocked: r.run.blocked,
        };
        out.push(item);
      }
    }
    return out;
  }

  return {
    guidanceDelivered(runId, guidanceId, outcome) {
      const r = byId(runId);
      if (!r) return false;
      const sent = r.events.find(
        (e) => e.type === "session.guidance_sent" && e.payload.guidanceId === guidanceId,
      );
      const done = r.events.some(
        (e) => e.type === "session.guidance_delivered" && e.payload.guidanceId === guidanceId,
      );
      if (sent?.type !== "session.guidance_sent" || done) return false;
      emit(r, "session.guidance_delivered", system, {
        stage: sent.payload.stage,
        guidanceId,
        outcome,
      });
      return true;
    },
    has: (id) => byId(id) !== undefined,
    runs: () =>
      [...runs].sort((a, b) => b.run.createdAt.localeCompare(a.run.createdAt)).map((r) => r.run),
    detail(id, viewer) {
      const r = byId(id);
      if (!r) return null;
      return structuredClone({
        run: r.run,
        evidence: r.evidence,
        events: r.events,
        workItem: r.workItem,
        artifacts: r.artifacts,
        approvals: r.approvals.map((a) => ({
          ...a,
          viewer: viewerRights(a, viewer, r.workItem.requester),
        })),
        ...(r.question ? { question: r.question } : {}),
        ...(r.estimate ? { estimate: r.estimate } : {}),
        ...(r.limits ? { limits: r.limits } : {}),
        ...(r.transcripts ? { transcripts: r.transcripts } : {}),
      });
    },
    inbox: (viewer) => structuredClone(inbox(viewer)),
    act(runId, request, actor, key) {
      const r = byId(runId);
      if (!r) return { ok: false, status: 404, error: `no run ${runId}` };
      const idem = key === undefined ? undefined : `${runId}:${key}`;
      const earlier = idem === undefined ? undefined : seen.get(idem);
      if (earlier) return earlier;
      const outcome = apply(r, request, actor);
      if (idem !== undefined) seen.set(idem, outcome);
      return outcome;
    },
    advance(runId) {
      const r = byId(runId);
      if (!r) return false;
      if (r.run.status === "approved") {
        // Only an effector moves a run to "applying": it holds the approval it applies
        const approved = r.approvals.findLast((a) => a.status === "satisfied");
        setStatus(
          r,
          "applying",
          {},
          {
            kind: "effector",
            name: "github.merge_pull_request",
            approvalId: approved?.approvalId ?? "unknown",
          },
        );
        emit(r, "stage.started", system, {
          stage: { id: "mark_ready", attempt: 1 },
          kind: "effect",
        });
        emit(r, "stage.completed", system, {
          stage: { id: "mark_ready", attempt: 1 },
          outcome: "succeeded",
        });
        r.run.detail = "The bot is merging the pull request";
        r.run.currentStage = "merge";
        r.run.stages = rail("merge", "running", { skipPlan: r.run.riskTier === "low" });
        return true;
      }
      if (r.run.status === "applying") {
        const change = r.artifacts.findLast((a) => a.git);
        emit(r, "change.resolved", system, {
          resolution: "merged",
          headSha: change?.git?.headSha,
          ...(change ? { artifactHash: change.hash } : {}),
          by: BOT,
          ...(change?.pullRequest ? { url: change.pullRequest.url } : {}),
          observedVia: "webhook",
        });
        setStatus(r, "succeeded", { reason: "change_merged" });
        r.run.reason = "change_merged";
        r.run.detail = "Merged by the factory bot";
        r.run.completedAt = new Date(opts.now()).toISOString();
        r.run.stages = rail("verify_live", "done", { skipPlan: r.run.riskTier === "low" });
        const card = r.evidence[0];
        if (card?.readiness)
          card.readiness = {
            state: "ready",
            headline: card.readiness.headline.replace(/^Ready for review/, "Merged"),
          };
        return true;
      }
      return false;
    },
    workItems: () =>
      structuredClone(
        [...runs]
          .sort((a, b) => b.workItem.createdAt.localeCompare(a.workItem.createdAt))
          .map((r) => ({ workItem: r.workItem, runIds: [r.run.id] })),
      ),
    createWorkItem(request, requester) {
      const repo = request.repo ?? REPO;
      const twin = runs.find(
        (r) =>
          !FINAL.has(r.run.status) &&
          r.workItem.repo === repo &&
          r.workItem.title.trim().toLowerCase() === request.title.trim().toLowerCase(),
      );
      if (twin)
        return { ok: true, workItemId: twin.workItem.id, runId: twin.run.id, duplicate: true };
      created++;
      const n = `n${String(created).padStart(2, "0")}`;
      const at = new Date(opts.now()).toISOString();
      const workItem: WorkItem = {
        id: `w_${n}`,
        title: request.title.trim(),
        ...(request.body?.trim() ? { body: request.body.trim() } : {}),
        source: { type: "factory.web" },
        requester,
        domain: "software",
        repo,
        ...(request.labels && request.labels.length > 0 ? { labels: request.labels } : {}),
        ...(request.params ? { params: request.params } : {}),
        createdAt: at,
      };
      const guess = classOf(request);
      const r: AgentRun = {
        run: {
          id: `r_${n}`,
          workItem: {
            id: workItem.id,
            title: workItem.title,
            sourceType: "factory.web",
            domain: "software",
          },
          workflow: { name: request.workflow ?? WORKFLOW.name, version: WORKFLOW.version },
          status: "queued",
          detail: "Queued: triage starts next",
          autonomyMode: "approve",
          requester,
          initiator: requester,
          stages: rail("triage", "pending"),
          gates: summarize([]),
          cost: { usd: 0 },
          time: { activeMs: 0, wallMs: 0 },
          createdAt: at,
          updatedAt: at,
        },
        evidence: [],
        events: [],
        workItem,
        artifacts: [],
        approvals: [],
        estimate: estimateFor(guess.risk, guess.cls),
      };
      runs.push(r);
      r.events.push(
        event(log, r.run.id, "work_item.created", opts.now(), system, { workItem }),
        event(log, r.run.id, "run.created", opts.now(), system, {
          runId: r.run.id,
          workItemId: workItem.id,
          template: {
            name: r.run.workflow.name,
            version: r.run.workflow.version,
            digest: WORKFLOW_DIGEST,
          },
          configDigest: WORKFLOW_DIGEST,
          initiator: requester,
        }),
      );
      return { ok: true, workItemId: workItem.id, runId: r.run.id, duplicate: false };
    },
    estimate(request) {
      const guess = classOf(request);
      const finished = runs.filter((r) => FINAL.has(r.run.status)).length;
      const base = estimateFor(guess.risk, guess.cls, 12 + finished);
      // Too few finished runs of this kind to learn from: say so instead of pretending
      if (guess.cls === "docs")
        return {
          ...base,
          basis: {
            kind: "prices",
            note: "Fewer than 5 finished docs runs: from list prices and typical token counts",
          },
        };
      return base;
    },
    workflows: () => structuredClone(DEMO_WORKFLOWS),
    blob: (hash) => blobs.get(hash) ?? null,
    events: () =>
      runs.flatMap((r) => r.events).sort((a, b) => (a.seq as number) - (b.seq as number)),
    peek: byId,
  };
}
