/**
 * An in-memory FactoryClient over seeded fixtures. It plays a short live script (a fanout
 * candidate finishing, gates completing) through the same event reducer Phase 1 will use, and it
 * re-checks every decision with the model's safety rules, as the real server must.
 */
import type {
  AccessAction,
  AccessError,
  Principal as ContractPrincipal,
  NodeView,
  SessionEvent,
  WorkItem,
} from "@agentrail/contracts";
import {
  accessMessage,
  actionsOf,
  isReplica,
  may,
  mayAct,
  maySeeIdentities,
  maySeeNodes,
  needOf,
  soloViewer,
  type Viewer,
} from "../model/access.ts";
import { checkApproval, frictionFor } from "../model/approval.ts";
import { mayStartOverBudget, scopeOwner } from "../model/budgets.ts";
import { checkBulkApprove } from "../model/bulk.ts";
import { applyRunEvent, type ReduceContext, type RunEvent } from "../model/events.ts";
import { deriveInbox } from "../model/inbox.ts";
import { entriesInGroups } from "../model/insights.ts";
import type { GateEvidence, Principal, RunDetail, RunSummary } from "../model/types.ts";
import { refused, toActionRequest, toDecideRequest } from "./actions.ts";
import {
  type DecideInput,
  type FactoryClient,
  FULL_CAPABILITIES,
  NO_TEAM,
  type Result,
  type RunAction,
  type SessionHandlers,
  type Unsubscribe,
  type WorkItemRow,
} from "./client.ts";
import { toInboxItem, toRunDetail, toRunSummary } from "./contract-map.ts";
import { type ActionOutcome, createDemoBackend, runningStageOf } from "./demo/backend.ts";
import { OWNER as DEMO_OWNER, demoRuns, type Log, phase2Runs } from "./demo/scenarios.ts";
import { DEMO_DIRECTORY, demoDirectory, demoNodes, demoNodeView, demoRoles } from "./demo/team.ts";
import { wave4Runs } from "./demo/wave4.ts";
import {
  DEMO_SESSION_SCRIPT,
  guidanceScript,
  type HarnessEvent,
  sessionEvents,
  withDemoGroups,
} from "./demo/wave4-team.ts";
import { createFixtureStudio } from "./fixture-studio.ts";
import { createFixtureTeam } from "./fixture-team.ts";
import { type FixtureOptions, generateFixtures } from "./fixtures.ts";
import { createRng } from "./rng.ts";

export type Scheduler = {
  /** Runs fn after ms; returns a cancel function */
  after(ms: number, fn: () => void): () => void;
  /** Wall-clock now, epoch ms */
  now(): number;
};

export const realScheduler = (offset = 0): Scheduler => ({
  after: (ms, fn) => {
    const t = setTimeout(fn, ms);
    return () => clearTimeout(t);
  },
  now: () => Date.now() + offset,
});

export type FixtureControls = {
  /** Act as someone else, to try separation of duties */
  setActingAs(userId: string): void;
  subscribeSession(listener: () => void): Unsubscribe;
  /** Starts the live script; returns a stop function */
  startLive(): () => void;
  /** The agent pushes a new version of the artifact: approvals on the old hash go stale */
  simulateNewVersion(runId: string): void;
  /**
   * main moved and the change is rebased onto it, keeping its patch-id. Clean: approvals carry
   * over and the gates re-run. Not clean (conflicts resolved): approvals are struck out.
   */
  simulateRebase(runId: string, clean: boolean): void;
  /** Fixture time: the moment the fixtures were generated for */
  fixtureNow(): number;
  /** Team mode: someone else revises a context record, so a write on the old revision is stale */
  simulateContextEdit(recordId: string): boolean;
  /** Team mode: another admin sets a new team policy version, so a save on the old one is stale */
  simulatePolicyEdit(): void;
};

export type FixtureClient = FactoryClient & FixtureControls;

export type FixtureClientOptions = FixtureOptions & {
  scheduler?: Scheduler;
  /** Simulated server latency in ms (0 in tests) */
  latency?: number;
  /**
   * Phase 2: a team (roles, the directory, nodes; ADR-0015) instead of solo, and the node the
   * demo answers as (a read replica, stale or still copying history; ADR-0013). Absent: solo,
   * exactly as before.
   */
  team?: boolean;
  node?: "replica" | "copying";
  /** The connect flows the viewer may use (default both); `["device"]`: a browser elsewhere */
  connectFlows?: ("browser" | "device")[];
};

const SUMMARY_KEYS = [
  "id",
  "template",
  "domain",
  "title",
  "workItem",
  "state",
  "blocked",
  "risk",
  "requesterId",
  "startedById",
  "lastPusherId",
  "stages",
  "gates",
  "costUsd",
  "agentMinutes",
  "wallMinutes",
  "startedAt",
  "updatedAt",
  "autonomy",
  "parentRunId",
  "artifactHash",
  "eligibleApproverIds",
  "verifyOnly",
  "statusDetail",
] as const satisfies readonly (keyof RunSummary)[];

export function toSummary(run: RunDetail): RunSummary {
  const out: Record<string, unknown> = {};
  for (const k of SUMMARY_KEYS) if (run[k] !== undefined) out[k] = run[k];
  return out as RunSummary;
}

export function createFixtureClient(opts: FixtureClientOptions = {}): FixtureClient {
  const fixtures = generateFixtures(opts);
  const scheduler = opts.scheduler ?? realScheduler();
  const latency = opts.latency ?? 0;
  const rng = createRng((opts.seed ?? 1) * 7919);
  const runs = new Map(fixtures.runs.map((r) => [r.id, r]));
  const people = new Map(fixtures.people.map((p) => [p.id, p]));
  const ctx: ReduceContext = { people };
  const diffViews = new Map<string, Set<string>>(); // `${user}:${run}` → hashes
  const listeners = new Set<(e: RunEvent) => void>();
  const runListeners = new Map<string, Set<(e: RunEvent) => void>>();
  const sessionListeners = new Set<() => void>();
  let actingAs = fixtures.me;
  // The agent runs (Milestone 1b) live in a backend that speaks the API's own shapes; this client
  // maps its answers exactly as the HTTP client maps a server's
  const team = opts.team === true || opts.node !== undefined;
  // The team demo adds Phase 2's run blocked as outcome_unknown; the solo demo stays as it was
  const log: Log = { next: 1 };
  const agent = team
    ? createDemoBackend({
        now: () => scheduler.now(),
        log,
        team: true,
        runs: [
          ...demoRuns(scheduler.now(), log),
          ...phase2Runs(scheduler.now(), log),
          ...wave4Runs(scheduler.now(), log),
        ],
      })
    : createDemoBackend({ now: () => scheduler.now() });
  const nodeView = (): NodeView | undefined =>
    team ? demoNodeView(opts.node ?? "coordinator", scheduler.now()) : undefined;
  /** The acting person as the factory sees them: solo, or their directory roles (ADR-0015). */
  const viewerNow = (): Viewer => {
    if (!team) return soloViewer(actingAs);
    const roles = demoRoles(actingAs);
    const user = DEMO_DIRECTORY.users.find((u) => u.id === actingAs);
    const identity = user?.identities.find((i) => i.kind === "tailnet");
    return {
      mode: "team",
      id: actingAs,
      roles,
      can: actionsOf(roles),
      via: actingAs === DEMO_DIRECTORY.owner ? "owner_session" : "tailnet",
      ...(identity ? { identity } : {}),
    };
  };
  let viewerCache: { id: string; viewer: Viewer } | undefined;
  const currentViewer = (): Viewer => {
    // The same object while the acting person stays, for useSyncExternalStore
    if (viewerCache?.id !== actingAs) viewerCache = { id: actingAs, viewer: viewerNow() };
    return viewerCache.viewer;
  };
  /** What the server would refuse before any action rule (401/403), as the HTTP client says it. */
  const refusal = (need: AccessAction | "any_run_action", ok: boolean): Result | undefined => {
    const node = nodeView();
    if (isReplica(node)) {
      const e: AccessError = {
        ok: false,
        error: "read-only replica",
        code: "read_only_replica",
        coordinator: {
          node: node?.coordinator ?? "coordinator",
          ...(node?.coordinatorUrl ? { url: node.coordinatorUrl } : {}),
        },
      };
      return { ok: false, error: accessMessage(e) };
    }
    if (ok) return undefined;
    const needs: Record<string, AccessError["needs"]> = {
      "approvals.decide": ["approver"],
      "work_items.create": ["requester"],
      "gates.operate": ["maintainer"],
      "runs.revert": ["approver"],
      "runs.act_own": ["requester", "maintainer"],
      "connections.manage": ["admin"],
      any_run_action: ["maintainer"],
    };
    return {
      ok: false,
      error: accessMessage({
        ok: false,
        error: "role required",
        code: need === "any_run_action" ? "not_own_run" : "role_required",
        ...(needs[need] ? { needs: needs[need] } : {}),
      }),
    };
  };
  const requesterOf = (runId: string): string | undefined =>
    agent.detail(runId, principal())?.run.requester?.id ?? runs.get(runId)?.requesterId;
  const actRefusal = (runId: string, action: RunAction): Result | undefined => {
    if (!team) return undefined;
    const v = currentViewer();
    const ok = mayAct(v, action.kind, requesterOf(runId) ?? "");
    // Someone else's run, for a requester; no role that acts on runs at all, for anyone else
    const steer = needOf(action.kind) === "runs.act_own";
    return refusal(
      steer ? (may(v, "runs.act_own") ? "any_run_action" : "runs.act_own") : needOf(action.kind),
      ok,
    );
  };
  /** ADR-0019 §6: only the refusing window's owner starts a run over budget. */
  const overBudgetRefusal = (runId: string, action: RunAction): Result | undefined => {
    if (action.kind !== "retry" || !action.overBudget || !team) return undefined;
    const block = agent.detail(runId, principal())?.run.blocked?.budget;
    if (!block) return undefined;
    const need = scopeOwner(block.scope);
    if (mayStartOverBudget(currentViewer(), nodeView(), block)) return undefined;
    return {
      ok: false,
      error: accessMessage({
        ok: false,
        error: "role required",
        code: "role_required",
        needs: [need === "team_policy.manage" ? "admin" : "maintainer"],
      }),
    };
  };
  const decideRefusal = (runId: string): Result | undefined => {
    if (!team) return undefined;
    const v = currentViewer();
    const own = requesterOf(runId) === v.id;
    return refusal("approvals.decide", may(v, "approvals.decide") || own);
  };
  const principal = (): ContractPrincipal => {
    const p = people.get(actingAs) as Principal;
    return { kind: p.kind === "user" ? "user" : "bot", id: p.id, displayName: p.name };
  };
  /** Tells subscribers an agent run changed; they refetch, as they do after any event. */
  const touched = (runId: string) => {
    const e: RunEvent = { type: "stream.resynced", runId, at: scheduler.now() };
    for (const l of listeners) l(e);
    for (const l of runListeners.get(runId) ?? []) l(e);
  };
  const outcome = (o: ActionOutcome): Result =>
    o.ok
      ? { ok: true, value: undefined }
      : o.code
        ? refused(o.code, o.error)
        : { ok: false, error: o.error };
  /** After an approval: the bot applies and merges, one visible step at a time. */
  const settle = (runId: string) => {
    const step = () => {
      if (!agent.advance(runId)) return;
      touched(runId);
      scheduler.after(2500, step);
    };
    scheduler.after(1500, step);
  };
  /** The older demo runs as work items, so the Work items screen lists every run. */
  const legacyWorkItems = (): WorkItemRow[] =>
    [...runs.values()].map((r) => {
      const requester = people.get(r.requesterId);
      const workItem: WorkItem = {
        id: r.workItem.id,
        title: r.title,
        source: { type: r.workItem.source, externalId: r.workItem.ref },
        requester: {
          kind: "user",
          id: r.requesterId,
          displayName: requester?.name ?? r.requesterId,
        },
        domain: r.domain,
        ...(r.risk ? { riskTier: r.risk } : {}),
        createdAt: new Date(r.startedAt).toISOString(),
      };
      return { workItem, runIds: [r.id] };
    });

  const wait = <T>(v: T): Promise<T> =>
    latency > 0
      ? new Promise((resolve) => scheduler.after(latency, () => resolve(v)))
      : Promise.resolve(v);
  const me = (): Principal => people.get(actingAs) as Principal;
  // Phase 2 Wave 3: connections, web push and context records (team mode only)
  const teamCalls = createFixtureTeam({
    scheduler,
    team,
    viewer: () => currentViewer(),
    node: nodeView,
    wait,
    ...(opts.connectFlows ? { connectFlows: opts.connectFlows } : {}),
    previews: (runId) => agent.detail(runId, principal())?.run.previews ?? [],
  });
  // Wave 4: the team demo's ledger names each entry's groups (P2-44)
  const ledger = team ? withDemoGroups(fixtures.ledger) : fixtures.ledger;

  /**
   * A demo run's live session (ADR-0020 §5): its tail on joining, then a harness event every 2 s.
   * Each event gets the lease's next `seq` when it is sent, as the coordinator's ring numbers them.
   */
  type Live = {
    runId: string;
    leaseId: string;
    stage: { id: string; attempt: number };
    sent: SessionEvent[];
    /** What the agent does next, not sent yet */
    pending: HarnessEvent[];
    seq: number;
    turn: number;
    watchers: Set<SessionHandlers>;
    stop?: () => void;
  };
  const sessions = new Map<string, Live>();
  const sessionOf = (runId: string): Live | undefined => {
    const known = sessions.get(runId);
    if (known) return known;
    const r = agent.peek(runId);
    const stage = r ? runningStageOf(r) : undefined;
    if (!r || !stage) return undefined;
    const started = r.events.findLast(
      (e) =>
        e.type === "stage.started" &&
        e.payload.stage.id === stage.id &&
        e.payload.stage.attempt === stage.attempt,
    );
    const leaseId =
      (started?.type === "stage.started" ? started.payload.leaseId : undefined) ??
      `lease_${runId}_${stage.id}`;
    const tail = DEMO_SESSION_SCRIPT.slice(0, 8);
    const s: Live = {
      runId,
      leaseId,
      stage,
      sent: sessionEvents(runId, leaseId, stage, tail, 1, scheduler.now() - 60_000),
      pending: DEMO_SESSION_SCRIPT.slice(8),
      seq: tail.length + 1,
      turn: 1,
      watchers: new Set(),
    };
    sessions.set(runId, s);
    return s;
  };
  /** Sends harness events now, each with the lease's next `seq`. */
  const send = (s: Live, events: readonly HarnessEvent[]) => {
    const out = sessionEvents(s.runId, s.leaseId, s.stage, events, s.seq, scheduler.now());
    s.seq += out.length;
    for (const e of out) {
      s.sent.push(e);
      for (const w of [...s.watchers]) w.onEvent(e);
    }
  };
  const tick = (s: Live) => {
    delete s.stop;
    const next = s.pending.shift();
    if (next) send(s, [next]);
    if (s.pending.length > 0 && s.watchers.size > 0) s.stop = scheduler.after(2000, () => tick(s));
  };
  /**
   * The worker's side of a live guidance: an interrupt stops the running turn at once, `next_turn`
   * waits for it to end; either way a new turn on the same session takes the guidance, and the
   * delivery is reported once.
   */
  const deliverGuidance = (runId: string, mode: "interrupt" | "next_turn", text: string) => {
    const s = sessionOf(runId);
    const sent = agent.peek(runId)?.events.findLast((e) => e.type === "session.guidance_sent");
    if (!s || sent?.type !== "session.guidance_sent") return;
    const guidanceId = sent.payload.guidanceId;
    scheduler.after(mode === "interrupt" ? 1500 : 4000, () => {
      s.turn++;
      // The agent goes on from the guidance, not from where its script was
      s.pending.length = 0;
      send(s, guidanceScript(s.turn, text, mode === "interrupt"));
      const outcome = mode === "interrupt" ? "interrupted" : "next_turn";
      if (agent.guidanceDelivered(runId, guidanceId, outcome)) touched(runId);
    });
  };
  const clone = <T>(v: T): T => structuredClone(v);

  function emit(event: RunEvent) {
    const run = runs.get(event.runId);
    if (!run) return;
    runs.set(run.id, applyRunEvent(run, event, ctx));
    for (const l of listeners) l(event);
    for (const l of runListeners.get(event.runId) ?? []) l(event);
  }

  const at = () => scheduler.now();

  /** After a version change or a re-run: gates finish one by one, all passing. */
  function passGates(runId: string, startDelay: number) {
    const run = runs.get(runId);
    const hash = run?.artifact?.hash;
    if (!run || !hash) return;
    const pending = run.evidence.filter(
      (e) =>
        e.artifactHash === hash &&
        (e.result === "pending" ||
          e.result === "running" ||
          e.result === "not_run" ||
          e.result === "error"),
    );
    pending.forEach((e, i) => {
      scheduler.after(startDelay + i * 450, () => {
        const card: GateEvidence = {
          ...e,
          result: "pass",
          summary: e.gate === "ai_review" ? "advisory · no findings" : "passed on the new version",
        };
        if (e.gate === "ai_review") card.findings = [];
        delete card.cached;
        emit({ type: "gate.result", runId, at: at(), card });
      });
    });
  }

  /** The effector applies, then verify_live watches; each step only if nothing changed meanwhile. */
  function afterApproved(runId: string) {
    const step = (ms: number, from: RunDetail["state"], to: RunDetail["state"]) =>
      scheduler.after(ms, () => {
        if (runs.get(runId)?.state === from)
          emit({ type: "run.state_changed", runId, at: at(), state: to });
      });
    step(1500, "approved", "applying");
    step(3500, "applying", "verifying_live");
    step(6500, "verifying_live", "succeeded");
  }

  function viewed(runId: string, userId = actingAs): string[] {
    return [...(diffViews.get(`${userId}:${runId}`) ?? [])];
  }

  function decideNow(input: DecideInput): Result {
    const run = runs.get(input.runId);
    if (!run) return { ok: false, error: "No such run" };
    const user = me();
    const channel = input.channel ?? "web";
    if (input.decision === "approve") {
      const check = checkApproval({
        user,
        run,
        seenHash: input.artifactHash,
        diffOpenedHashes: viewed(run.id, user.id),
        reason: input.reason,
        channel,
      });
      if (!check.ok)
        return {
          ok: false,
          error: check.blockers[0]?.message ?? "Can't approve",
          blockers: check.blockers,
        };
    } else {
      if (run.state !== "awaiting_approval")
        return { ok: false, error: "This run isn't waiting for a decision" };
      if (run.artifact?.hash !== input.artifactHash)
        return { ok: false, error: "The artifact changed since you loaded it" };
      if (!run.policy?.eligible.includes(user.id))
        return { ok: false, error: "You aren't an approver for this run" };
      if ((input.reason ?? "").trim().length === 0)
        return { ok: false, error: "Say what should change, or why you reject it" };
    }
    emit({
      type: "approval.recorded",
      runId: run.id,
      at: at(),
      approval: {
        id: `ap_${run.id}_${run.approvals.length + 1}`,
        approverId: user.id,
        decision: input.decision,
        artifactHash: input.artifactHash,
        at: at(),
        channel,
        ...(input.reason ? { reason: input.reason } : {}),
      },
    });
    const after = runs.get(run.id);
    if (after?.state === "approved") afterApproved(run.id);
    if (input.decision === "request_changes") {
      scheduler.after(5000, () => simulateNewVersion(run.id));
    }
    return { ok: true, value: undefined };
  }

  function simulateNewVersion(runId: string) {
    const run = runs.get(runId);
    if (!run?.artifact) return;
    const prev = run.artifact;
    const hash = `sha256:${rng.hex(64)}`;
    const headSha = rng.hex(40);
    emit({
      type: "artifact.version_created",
      runId,
      at: at(),
      by: "a_factory",
      artifact: {
        ...prev,
        hash,
        patchId: rng.hex(40),
        version: prev.version + 1,
        ...(prev.pr ? { pr: { number: prev.pr.number, headSha } } : {}),
      },
      interdiff: {
        fromHash: prev.hash,
        toHash: hash,
        added: 3,
        removed: 1,
        files: 1,
        why: "the agent pushed a follow-up commit",
        diff: `--- ${run.files[0]?.path ?? "file"} (approved)\n+++ ${run.files[0]?.path ?? "file"} (now)\n@@ -1,2 +1,4 @@\n-  return value;\n+  // follow-up from review\n+  if (value === undefined) return fallback;\n+  return value;`,
      },
    });
    passGates(runId, 900);
  }

  function simulateRebase(runId: string, clean: boolean) {
    const run = runs.get(runId);
    if (!run?.artifact) return;
    const prev = run.artifact;
    const hash = `sha256:${rng.hex(64)}`;
    const headSha = rng.hex(40);
    emit({
      type: "artifact.version_created",
      runId,
      at: at(),
      by: "a_factory",
      artifact: {
        ...prev,
        hash,
        version: prev.version + 1,
        rebase: { fromHash: prev.hash, clean },
        ...(prev.pr ? { pr: { ...prev.pr, headSha } } : {}),
        ...(prev.base ? { base: { ref: prev.base.ref, sha: rng.hex(40) } } : {}),
      },
      interdiff: {
        fromHash: prev.hash,
        toHash: hash,
        added: 0,
        removed: 0,
        files: 0,
        why: clean
          ? "rebased onto main; it applied cleanly and the patch-id is unchanged"
          : "rebased onto main; it hit conflicts the agent resolved, so the approval doesn't carry over",
      },
    });
    passGates(runId, 900);
  }

  function actNow(runId: string, action: RunAction): Result {
    const run = runs.get(runId);
    if (!run) return { ok: false, error: "No such run" };
    const user = me();
    const note = (text: string, detail?: string) =>
      emit({
        type: "timeline.appended",
        runId,
        at: at(),
        entry: {
          id: `${runId}:h${run.timeline.length + 1}`,
          at: at(),
          kind: "human",
          actor: user.name,
          text,
          ...(detail ? { detail } : {}),
          event: `run.${action.kind}`,
        },
      });
    switch (action.kind) {
      case "answer":
        if (run.state !== "awaiting_input") return { ok: false, error: "No open question" };
        emit({ type: "question.answered", runId, at: at(), by: user.id, answer: action.text });
        return { ok: true, value: undefined };
      case "guide":
        if (run.state !== "blocked")
          return { ok: false, error: "Only a blocked run takes guidance" };
        note("sent guidance to the agent (one more attempt)", action.text);
        emit({ type: "run.state_changed", runId, at: at(), state: "running" });
        return { ok: true, value: undefined };
      case "take_over":
        note("took over the branch and sandbox");
        emit({ type: "run.state_changed", runId, at: at(), state: "paused" });
        return { ok: true, value: undefined };
      case "rerun_gate":
        note(`re-ran ${action.gate ?? "the failing gates"}`);
        emit({ type: "run.state_changed", runId, at: at(), state: "verifying" });
        passGates(runId, 800);
        return { ok: true, value: undefined };
      case "reroute":
        note(`re-routed to pool ${action.pool}`);
        emit({ type: "run.state_changed", runId, at: at(), state: "provisioning" });
        scheduler.after(1500, () =>
          emit({ type: "run.state_changed", runId, at: at(), state: "running" }),
        );
        return { ok: true, value: undefined };
      case "connect":
        note(`connected ${action.connection}`);
        emit({ type: "run.state_changed", runId, at: at(), state: "running" });
        return { ok: true, value: undefined };
      case "waive": {
        const hash = run.artifact?.hash;
        const gate = run.evidence.find((e) => e.gate === action.gate && e.artifactHash === hash);
        if (!gate) return { ok: false, error: "No such gate on this version" };
        if (gate.enforcement !== "soft_mandatory")
          return { ok: false, error: "Only soft_mandatory gates can be waived" };
        if (user.id === run.requesterId || user.kind === "agent")
          return { ok: false, error: "The requester and the agent can't waive a gate" };
        if (action.reason.trim().length < 10)
          return { ok: false, error: "Write a reason (at least 10 characters)" };
        emit({
          type: "gate.result",
          runId,
          at: at(),
          card: { ...gate, result: "waived", waiver: { by: user.id, reason: action.reason } },
        });
        return { ok: true, value: undefined };
      }
      case "pause":
        if (run.state === "applying")
          return { ok: false, error: "A run can't be paused while it applies" };
        note("paused the run; the sandbox is released");
        emit({ type: "run.state_changed", runId, at: at(), state: "paused" });
        return { ok: true, value: undefined };
      case "resume":
        if (run.state !== "paused") return { ok: false, error: "The run isn't paused" };
        note("resumed the run");
        emit({ type: "run.state_changed", runId, at: at(), state: "running" });
        return { ok: true, value: undefined };
      case "cancel":
        if (run.state === "applying")
          return { ok: false, error: "A run can't be canceled while it applies" };
        emit({ type: "run.state_changed", runId, at: at(), state: "canceled" });
        return { ok: true, value: undefined };
      case "retry":
        emit({ type: "run.state_changed", runId, at: at(), state: "queued" });
        return { ok: true, value: undefined };
      case "resolve_gate":
      case "revert":
        return { ok: false, error: "This demo run has no such action; try one of the agent runs" };
    }
  }

  function startLive(): () => void {
    const cancels: (() => void)[] = [];
    const perf = "r_perf";
    let cost = runs.get(perf)?.costUsd ?? 0;
    let minutes = runs.get(perf)?.agentMinutes ?? 0;
    const tick = () => {
      cost = +(cost + 0.03 + rng.next() * 0.05).toFixed(2);
      minutes += 1;
      emit({ type: "cost.updated", runId: perf, at: at(), costUsd: cost, agentMinutes: minutes });
      cancels.push(scheduler.after(4000, tick));
    };
    cancels.push(scheduler.after(4000, tick));
    cancels.push(
      scheduler.after(7000, () => {
        const b5 = runs.get(perf)?.fanout?.candidates.find((c) => c.id === "b5");
        if (b5)
          emit({
            type: "fanout.candidate_updated",
            runId: perf,
            at: at(),
            candidate: { ...b5, gatesPassed: 4 },
          });
      }),
    );
    cancels.push(
      scheduler.after(12_000, () => {
        const b5 = runs.get(perf)?.fanout?.candidates.find((c) => c.id === "b5");
        if (b5) {
          emit({
            type: "fanout.candidate_updated",
            runId: perf,
            at: at(),
            candidate: {
              ...b5,
              status: "passed",
              speedup: 1.11,
              ci: 0.04,
              gatesPassed: 5,
              endMs: 96 * 60_000,
            },
          });
          emit({
            type: "blackboard.noted",
            runId: perf,
            at: at(),
            note: {
              id: "n4",
              candidateId: "b5",
              text: "batching UTF-8 checks helps only on ASCII-heavy inputs",
              at: at(),
            },
          });
        }
      }),
    );
    // A run in "verifying" finishes its gates and lands in the Inbox
    const verifying = [...runs.values()].find((r) => r.state === "verifying");
    if (verifying) cancels.push(scheduler.after(9000, () => passGates(verifying.id, 0)));
    return () => {
      for (const c of cancels) c();
    };
  }

  const client: FixtureClient = {
    source: "fixtures",
    capabilities: FULL_CAPABILITIES,
    // The demo factory's owner: the "Acting as" switch can make someone else the viewer
    ownerId: DEMO_OWNER.id,
    connection: () => "live",
    subscribeConnection: () => () => {},
    me,
    listPeople: () => wait(clone(fixtures.people)),
    listInbox: () =>
      wait([
        ...agent.inbox(principal()).map(toInboxItem),
        ...clone(deriveInbox([...runs.values()], people)),
      ]),
    listRuns: () =>
      wait([
        ...agent.runs().map(toRunSummary),
        ...[...runs.values()].map((r) => clone(toSummary(r))),
      ]),
    getRun(id) {
      const detail = agent.detail(id, principal());
      if (detail) return wait(toRunDetail(detail, people));
      return wait(runs.has(id) ? clone(runs.get(id) as RunDetail) : null);
    },
    listLedger: (query) => wait(clone(entriesInGroups(ledger, query?.group))),
    watchSession(runId, handlers) {
      const s = sessionOf(runId);
      if (!s) {
        // No running attempt: nothing to join; the screen says the session ended
        handlers.onState?.("connecting");
        return () => {};
      }
      handlers.onState?.("live");
      for (const e of s.sent) handlers.onEvent(e);
      s.watchers.add(handlers);
      if (!s.stop && s.pending.length > 0) s.stop = scheduler.after(2000, () => tick(s));
      return () => {
        s.watchers.delete(handlers);
        if (s.watchers.size === 0) {
          s.stop?.();
          delete s.stop;
        }
      };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    subscribeRun(runId, listener) {
      const set = runListeners.get(runId) ?? new Set();
      set.add(listener);
      runListeners.set(runId, set);
      return () => set.delete(listener);
    },
    async recordDiffViewed(runId, hash) {
      const key = `${actingAs}:${runId}`;
      const set = diffViews.get(key) ?? new Set();
      const first = !set.has(hash);
      set.add(hash);
      diffViews.set(key, set);
      if (first)
        emit({ type: "artifact.viewed", runId, at: at(), by: actingAs, artifactHash: hash });
      await wait(undefined);
    },
    diffViewed: (runId) => wait(viewed(runId)),
    decide(input) {
      const no = decideRefusal(input.runId);
      if (no) return wait(no);
      if (!agent.has(input.runId)) return wait(decideNow(input));
      const mapped = toDecideRequest(input);
      if (!mapped.ok) return wait(mapped);
      const r = outcome(agent.act(input.runId, mapped.request, principal()));
      if (r.ok) {
        touched(input.runId);
        settle(input.runId);
      }
      return wait(r);
    },
    async bulkApprove(items) {
      const user = me();
      const rows = items
        .map((i) => runs.get(i.runId))
        .filter((r): r is RunDetail => r !== undefined);
      if (rows.length !== items.length)
        return wait({ ok: false as const, error: "A selected run no longer exists" });
      const check = checkBulkApprove(rows.map(toSummary), user);
      if (!check.ok) return wait({ ok: false as const, error: check.reasons.join("; ") });
      for (const i of items) {
        const run = runs.get(i.runId) as RunDetail;
        if (!frictionFor(run.risk).oneClick)
          return wait({
            ok: false as const,
            error: "Only one-click (low) tiers can be bulk approved",
          });
        if (run.artifact?.hash !== i.artifactHash)
          return wait({ ok: false as const, error: `${run.title} changed since you selected it` });
      }
      const approved: string[] = [];
      for (const i of items) {
        const r = decideNow({
          runId: i.runId,
          decision: "approve",
          artifactHash: i.artifactHash,
          channel: "web",
        });
        if (r.ok) approved.push(i.runId);
      }
      return wait({ ok: true as const, value: { approved } });
    },
    act(runId, action) {
      const no = actRefusal(runId, action) ?? overBudgetRefusal(runId, action);
      if (no) return wait(no);
      if (!agent.has(runId)) return wait(actNow(runId, action));
      const mapped = toActionRequest(action);
      if (!mapped.ok) return wait(mapped);
      const r = outcome(agent.act(runId, mapped.request, principal()));
      if (r.ok) touched(runId);
      if (r.ok && action.kind === "guide" && action.live)
        deliverGuidance(runId, action.live, action.text);
      return wait(r);
    },
    listWorkItems: () => wait([...agent.workItems(), ...legacyWorkItems()]),
    createWorkItem(request) {
      if (team) {
        const no = refusal("work_items.create", may(currentViewer(), "work_items.create"));
        if (no) return wait(no as Result<never>);
      }
      if (request.title.trim().length === 0)
        return wait({ ok: false as const, error: "Give the work item a title" });
      const made = agent.createWorkItem(request, principal());
      touched(made.runId);
      return wait({
        ok: true as const,
        value: { workItemId: made.workItemId, runId: made.runId, duplicate: made.duplicate },
      });
    },
    estimate: (request) => wait({ ok: true as const, value: agent.estimate(request) }),
    listWorkflows: () => wait(agent.workflows()),
    getBlob(hash) {
      const blob = agent.blob(hash) ?? teamCalls.findingsBlob(hash);
      return wait(
        blob
          ? { ok: true as const, value: { hash, mediaType: blob.mediaType, text: blob.text } }
          : {
              ok: false as const,
              error: "This content isn't stored (it was deleted, or no run refers to it)",
            },
      );
    },
    ...teamCalls,
    viewer: currentViewer,
    node: () => wait(nodeView()),
    getDirectory() {
      if (!team) return wait({ ok: false as const, error: NO_TEAM });
      return wait({ ok: true as const, value: demoDirectory(maySeeIdentities(currentViewer())) });
    },
    listNodes() {
      if (!team) return wait({ ok: false as const, error: NO_TEAM });
      if (!maySeeNodes(currentViewer()))
        return wait({
          ok: false as const,
          error: accessMessage({
            ok: false,
            error: "role required",
            code: "role_required",
            needs: ["maintainer"],
          }),
        });
      return wait({ ok: true as const, value: demoNodes(scheduler.now()) });
    },
    setActingAs(userId) {
      if (!people.has(userId)) return;
      actingAs = userId;
      for (const l of sessionListeners) l();
    },
    subscribeSession(listener) {
      sessionListeners.add(listener);
      return () => sessionListeners.delete(listener);
    },
    startLive,
    simulateNewVersion,
    simulateRebase,
    fixtureNow: () => fixtures.now,
    ...createFixtureStudio(),
  };
  return client;
}
