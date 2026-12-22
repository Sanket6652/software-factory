/**
 * Demo agent runs of `dev.issue-to-pr`, one for every state a person meets (Milestone 1b): triage
 * running, a plan waiting for approval (a revision, with the plan it replaces), implementing,
 * gates failed and sent back, waiting for review with the readiness headline, waiting for an
 * answer, blocked on budget, merged, and reverted. Wave 8 adds a run in each state the engine
 * gained: stalled (its worker died), a merge in the merge queue, verifying live (post-merge CI),
 * rolling back (a revert pull request waits for review), blocked on a failed gate with its
 * retries used up, and a question asked of the requester that the factory's owner may answer.
 *
 * Written in the API's own shapes (`RunDetailResponse`, `ApprovalView`, catalog events), not the
 * UI's view types: the demo backend serves them through the same mapping as a real server, and
 * the tests validate them against the v1beta1 schemas.
 *
 * Fake data only: the repository, people and numbers are made up.
 */
import type {
  ApprovalView,
  ArtifactView,
  BoundArtifact,
  CostEstimate,
  EvidenceCard,
  FactoryEvent,
  GateRow,
  GateSummary,
  Principal,
  QuestionView,
  RiskTier,
  RunDetailResponse,
  RunStatus,
  RunSummary,
  StageRailItem,
  WorkflowsResponse,
  WorkItem,
} from "@agentrail/contracts";
import { BLOB_HASH } from "./blobs.ts";

/** An approval as the backend stores it; the viewer's rights are worked out per request. */
export type StoredApproval = Omit<ApprovalView, "viewer">;

export type AgentRun = {
  run: RunSummary;
  evidence: EvidenceCard[];
  events: FactoryEvent[];
  workItem: WorkItem;
  artifacts: ArtifactView[];
  approvals: StoredApproval[];
  question?: QuestionView;
  estimate?: CostEstimate;
  /** The run's budgets, as `RunDetailResponse.limits` names them */
  limits?: RunDetailResponse["limits"];
  /** One transcript per agent stage attempt that recorded one */
  transcripts?: NonNullable<RunDetailResponse["transcripts"]>;
};

export const OWNER: Principal = { kind: "user", id: "u_avery", displayName: "Avery Lin" };
export const REQUESTER: Principal = { kind: "user", id: "u_marco", displayName: "Marco Rossi" };
export const SECOND: Principal = { kind: "user", id: "u_priya", displayName: "Priya Nair" };
export const ESCALATED: Principal = { kind: "user", id: "u_jun", displayName: "Jun Kato" };
export const BOT: Principal = { kind: "bot", id: "a_factory", displayName: "factory agent" };

export const REPO = "acme/web";
export const WORKFLOW = { name: "dev.issue-to-pr", version: 8 } as const;
export const WORKFLOW_DIGEST = `sha256:${"8d".repeat(32)}`;
export const NODE = "demo";

const MIN = 60_000;
const iso = (t: number) => new Date(t).toISOString();
const hex = (seed: string, length: number) => {
  // Stable fake hex from a label, so the same scenario always gets the same hashes
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619) >>> 0;
  let out = "";
  for (let i = 0; out.length < length; i++) {
    h = Math.imul(h ^ (i + 0x9e3779b9), 16777619) >>> 0;
    h ^= h >>> 13;
    out += (h >>> 0).toString(16).padStart(8, "0");
  }
  return out.slice(0, length);
};
export const fakeSha = (label: string) => `sha256:${hex(label, 64)}`;
export const fakeGit = (label: string) => hex(`git:${label}`, 40);

/** The demo log: every event gets the next sequence number of one node. */
export type Log = { next: number };

type Actor = FactoryEvent["actor"];
export const COORDINATOR: Actor = { kind: "system", component: "coordinator" };
export const userActor = (p: Principal): Actor => ({ kind: "user", id: p.id });
export const agentActor = (runId: string): Actor => ({
  kind: "agent",
  runId,
  harness: "claude-code",
});

/** One catalog event. The payload's shape is checked against the schema in the tests. */
export function event(
  log: Log,
  runId: string,
  type: FactoryEvent["type"],
  at: number,
  actor: Actor,
  payload: Record<string, unknown>,
): FactoryEvent {
  const seq = log.next++;
  return {
    id: `${NODE}:${seq}`,
    node: NODE,
    seq,
    hlc: `${String(at).padStart(15, "0")}:${String(seq).padStart(6, "0")}:${NODE}`,
    type,
    typeVersion: 1,
    stream: `run:${runId}`,
    actor,
    occurredAt: iso(at),
    payload,
  } as unknown as FactoryEvent;
}

const STAGES: { id: string; kind: StageRailItem["kind"] }[] = [
  { id: "triage", kind: "agent" },
  { id: "plan", kind: "agent" },
  { id: "plan_review", kind: "approval" },
  { id: "implement", kind: "agent" },
  { id: "verify", kind: "gate" },
  { id: "open_pr", kind: "effect" },
  { id: "review", kind: "approval" },
  { id: "mark_ready", kind: "effect" },
  { id: "merge", kind: "effect" },
  { id: "verify_live", kind: "verify_live" },
];

/** The demo factory's budgets: the workflow's defaults over the factory's. */
export const DEMO_LIMITS = { maxCostUsd: 6, maxMinutes: 120, maxGateRetries: 2 } as const;

type RailState = StageRailItem["state"];

/** The stage rail: every stage up to `upTo` is done, then `state`; a low-risk run skips the plan. */
export function rail(
  upTo: string,
  state: RailState,
  opts: { skipPlan?: boolean; attempts?: Record<string, number> } = {},
): StageRailItem[] {
  const at = STAGES.findIndex((s) => s.id === upTo);
  return STAGES.map((s, i) => {
    const item: StageRailItem = {
      id: s.id,
      kind: s.kind,
      state: i < at ? "done" : i === at ? state : "pending",
    };
    if (opts.skipPlan && (s.id === "plan" || s.id === "plan_review")) {
      item.state = "skipped";
      item.note = "skipped (low)";
    }
    const attempts = opts.attempts?.[s.id];
    if (attempts !== undefined) item.attempts = attempts;
    return item;
  });
}

const GATES: { name: string; kind: GateRow["kind"]; enforcement: GateRow["enforcement"] }[] = [
  { name: "tests", kind: "command", enforcement: "hard_mandatory" },
  { name: "lint", kind: "command", enforcement: "hard_mandatory" },
  { name: "typecheck", kind: "command", enforcement: "hard_mandatory" },
  { name: "fail_to_pass", kind: "builtin.fail_to_pass", enforcement: "soft_mandatory" },
  { name: "diff_limits", kind: "builtin.diff_limits", enforcement: "hard_mandatory" },
  { name: "protected_paths", kind: "builtin.protected_paths", enforcement: "hard_mandatory" },
  { name: "secret_scan", kind: "builtin.secret_scan", enforcement: "hard_mandatory" },
  { name: "ai_review", kind: "llm_judge", enforcement: "advisory" },
];

const SUMMARY: Record<string, string> = {
  tests: "418 passed",
  lint: "no problems",
  typecheck: "no errors",
  fail_to_pass: "1 new test fails on base, passes on head",
  diff_limits: "+41 −6 in 2 files",
  protected_paths: "no protected files touched",
  secret_scan: "clean",
  ai_review: "reviewer from another vendor · no findings",
};

/** The gate rows of one change version; `over` replaces rows by gate name. */
export function gateRows(hash: string, over: Record<string, Partial<GateRow>> = {}): GateRow[] {
  return GATES.map((g) => ({
    name: g.name,
    kind: g.kind,
    enforcement: g.enforcement,
    state: "done" as const,
    result: "pass" as const,
    artifactHash: hash,
    summary: SUMMARY[g.name] ?? "",
    ...(g.kind === "command"
      ? { reproduce: `bun run ${g.name === "tests" ? "test" : g.name}` }
      : {}),
    ...(g.kind === "llm_judge" ? { judge: { model: "openai/gpt-6.2-sol", confidence: 0.82 } } : {}),
    ...over[g.name],
  }));
}

/** Counts as the server folds them: an advisory gate that didn't pass, or passed with findings. */
export function summarize(rows: readonly GateRow[]): GateSummary {
  const s: GateSummary = {
    total: 0,
    passed: 0,
    failed: 0,
    advisory: 0,
    inconclusive: 0,
    error: 0,
    waived: 0,
    pending: 0,
  };
  for (const r of rows) {
    if (r.enforcement === "shadow") continue;
    s.total++;
    if (r.state !== "done") s.pending++;
    else if (r.enforcement === "advisory" && (r.result !== "pass" || (r.findings?.length ?? 0) > 0))
      s.advisory++;
    else if (r.result === "pass") s.passed++;
    else if (r.result === "waived") s.waived++;
    else if (r.result === "fail") s.failed++;
    else if (r.result === "inconclusive") s.inconclusive++;
    else s.error++;
  }
  return s;
}

const NO_GATES: GateSummary = summarize([]);

export function estimateFor(risk: RiskTier, cls: string, runs = 14): CostEstimate {
  const plan = risk === "low" ? 0 : 0.42;
  const implement = risk === "low" ? 1.35 : 2.6;
  const expected = +(0.09 + plan + implement).toFixed(2);
  return {
    usd: { low: +(expected * 0.55).toFixed(2), expected, high: +(expected * 1.9).toFixed(2) },
    minutes:
      risk === "low" ? { low: 6, expected: 12, high: 26 } : { low: 14, expected: 27, high: 55 },
    basis: { kind: "history", runs, class: cls },
    byStage: [
      { stage: "triage", usd: 0.09, minutes: 1 },
      ...(risk === "low" ? [] : [{ stage: "plan", usd: plan, minutes: 5 }]),
      { stage: "implement", usd: implement, minutes: risk === "low" ? 9 : 18 },
      { stage: "verify", usd: 0, minutes: risk === "low" ? 2 : 3 },
    ],
  };
}

export type Spec = {
  n: string;
  title: string;
  body: string;
  issue: number;
  cls: string;
  risk: RiskTier;
  /** Minutes ago the run started */
  age: number;
  triage: keyof typeof BLOB_HASH;
  requester?: Principal;
};

/** What every scenario starts from: the work item, the run and a finished triage stage. */
export type Draft = AgentRun & {
  t0: number;
  spec: Spec;
  emit(
    type: FactoryEvent["type"],
    min: number,
    actor: Actor,
    payload: Record<string, unknown>,
  ): void;
  /** stage.started with its lease, where an agent stage attempt runs */
  start(stage: string, attempt: number, min: number): void;
  done(stage: string, attempt: number, min: number, usd: number, outcome?: string): void;
  status(
    from: RunStatus,
    to: RunStatus,
    min: number,
    extra?: Record<string, unknown>,
    actor?: Actor,
  ): void;
};

export function draft(log: Log, now: number, spec: Spec): Draft {
  const id = `r_${spec.n}`;
  const t0 = now - spec.age * MIN;
  const requester = spec.requester ?? REQUESTER;
  const workItem: WorkItem = {
    id: `w_${spec.n}`,
    title: spec.title,
    body: spec.body,
    source: {
      type: "github.issue_labeled",
      externalId: `#${spec.issue}`,
      url: `https://github.com/${REPO}/issues/${spec.issue}`,
    },
    requester,
    domain: "software",
    class: spec.cls,
    riskTier: spec.risk,
    repo: REPO,
    labels: ["factory"],
    createdAt: iso(t0),
  };
  const run: RunSummary = {
    id,
    workItem: {
      id: workItem.id,
      title: spec.title,
      externalId: `#${spec.issue}`,
      url: workItem.source.url as string,
      sourceType: "github.issue_labeled",
      domain: "software",
    },
    workflow: { ...WORKFLOW },
    status: "running",
    riskTier: spec.risk,
    autonomyMode: "approve",
    requester,
    initiator: BOT,
    stages: rail("triage", "done"),
    gates: NO_GATES,
    cost: { usd: 0.09 },
    time: { activeMs: MIN, wallMs: spec.age * MIN },
    isolation: "container",
    pool: "laptop",
    createdAt: iso(t0),
    updatedAt: iso(now),
  };
  const d: Draft = {
    run,
    evidence: [],
    events: [],
    workItem,
    artifacts: [],
    approvals: [],
    estimate: estimateFor(spec.risk, spec.cls),
    limits: { ...DEMO_LIMITS },
    transcripts: [],
    t0,
    spec,
    emit(type, min, actor, payload) {
      d.events.push(event(log, id, type, t0 + min * MIN, actor, payload));
    },
    start(stage, attempt, min) {
      const leaseId = `lease_${spec.n}_${stage}_${attempt}`;
      d.emit("stage.started", min, COORDINATOR, {
        runId: id,
        stage: { id: stage, attempt },
        kind: "agent",
        harness: "claude-code",
        model: "anthropic/claude-sonnet-5-5",
        pool: "laptop",
        runner: "docker-local",
        isolation: "container",
        leaseId,
      });
      d.emit("lease.granted", min, COORDINATOR, {
        leaseId,
        runId: id,
        stage: { id: stage, attempt },
        worker: "laptop-avery",
        pool: "laptop",
        epoch: 1,
        expiresAt: iso(t0 + (min + 30) * MIN),
        heartbeatSeconds: 30,
      });
    },
    done(stage, attempt, min, usd, outcome = "succeeded") {
      d.emit("stage.completed", min, COORDINATOR, {
        runId: id,
        stage: { id: stage, attempt },
        outcome,
        usage: {
          costUsd: usd,
          inputTokens: Math.round(usd * 79_000),
          outputTokens: Math.round(usd * 5_100),
          activeMs: Math.max(1, Math.round(usd * 6)) * MIN,
        },
        ...(outcome === "failed"
          ? { error: { code: "budget_exceeded", message: "The run reached its cost limit" } }
          : {}),
      });
    },
    status(from, to, min, extra = {}, actor = COORDINATOR) {
      d.emit("run.status_changed", min, actor, { runId: id, from, to, ...extra });
    },
  };
  d.emit("work_item.created", 0, COORDINATOR, { workItem });
  d.emit("run.created", 0, COORDINATOR, {
    runId: id,
    workItemId: workItem.id,
    template: { ...WORKFLOW, digest: WORKFLOW_DIGEST },
    configDigest: fakeSha("config"),
    initiator: BOT,
    limits: {
      max_cost_usd: DEMO_LIMITS.maxCostUsd,
      max_minutes: DEMO_LIMITS.maxMinutes,
      max_gate_retries: DEMO_LIMITS.maxGateRetries,
    },
  });
  d.emit("timer.set", 0, COORDINATOR, {
    timerId: `timer_${spec.n}_budget`,
    purpose: "budget_wall_clock",
    fireAt: iso(t0 + 120 * MIN),
    runId: id,
  });
  d.status("queued", "running", 0);
  d.start("triage", 1, 0);
  return d;
}

/** Triage finished: its result is an artifact, and the run's class and risk are known. */
export function triaged(d: Draft): void {
  const id = d.run.id;
  d.done("triage", 1, 1, 0.09);
  d.transcripts?.push({ stage: { id: "triage", attempt: 1 }, hash: BLOB_HASH.transcriptTriage });
  d.emit("work_item.classified", 1, agentActor(id), {
    workItemId: d.workItem.id,
    class: d.spec.cls,
    riskTier: d.spec.risk,
  });
  d.emit("run.risk_classified", 1, COORDINATOR, { runId: id, tier: d.spec.risk, rule: "default" });
  d.artifacts.push({
    name: "triage",
    type: "factory/triage",
    hash: BLOB_HASH[d.spec.triage],
    mediaType: "application/json",
    stage: { id: "triage", attempt: 1 },
    createdAt: iso(d.t0 + MIN),
  });
}

function planArtifact(d: Draft, blob: keyof typeof BLOB_HASH, attempt: number, min: number) {
  const a: ArtifactView = {
    name: "spec",
    type: "text/spec",
    hash: BLOB_HASH[blob],
    mediaType: "text/markdown",
    stage: { id: "plan", attempt },
    createdAt: iso(d.t0 + min * MIN),
  };
  d.artifacts.push(a);
  return a;
}

function approval(
  d: Draft,
  stage: string,
  n: number,
  policy: string,
  binds: { name: string; hash: string },
  min: number,
  options: Pick<Partial<StoredApproval>, "rules" | "quorum"> = {},
): StoredApproval {
  const a: StoredApproval = {
    approvalId: `ap_${d.spec.n}_${stage}_${n}`,
    stage: { id: stage, attempt: n },
    policy,
    bindsTo: [binds],
    status: "open",
    quorum: [{ group: "owners", required: 1, approvals: 0, eligible: [OWNER, SECOND] }],
    excluded: [d.workItem.requester, BOT],
    decisions: [],
    expiresAt: iso(d.t0 + (min + 7 * 24 * 60) * MIN),
    ...options,
  };
  d.approvals.push(a);
  d.emit("approval.requested", min, COORDINATOR, {
    runId: d.run.id,
    stage: a.stage,
    approvalId: a.approvalId,
    policy,
    bindsTo: a.bindsTo,
    quorum: a.quorum.map((g) => ({ group: g.group, required: g.required, eligible: g.eligible })),
    excluded: a.excluded,
    expiresAt: a.expiresAt,
    autonomyMode: "approve",
  });
  return a;
}

type ChangeOpts = {
  attempt: number;
  min: number;
  pr?: number;
  rows?: Record<string, Partial<GateRow>>;
  readiness: NonNullable<EvidenceCard["readiness"]>;
  history?: EvidenceCard["history"];
  transcript?: keyof typeof BLOB_HASH;
  /** What the agent says about its work (shown as unverified) */
  claim?: string;
  files?: EvidenceCard["files"];
};

/** A pushed change with its evidence card. Returns the bound artifact. */
function change(d: Draft, o: ChangeOpts): BoundArtifact {
  const id = d.run.id;
  const label = `${d.spec.n}:change:${o.attempt}`;
  const hash = fakeSha(label);
  const headSha = fakeGit(label);
  const baseSha = fakeGit("main");
  const view: ArtifactView = {
    name: "change",
    type: "git/change",
    hash,
    stage: { id: "implement", attempt: o.attempt },
    createdAt: iso(d.t0 + o.min * MIN),
    git: { repo: REPO, ref: `refs/heads/factory/${id}/implement`, baseSha, headSha },
  };
  const url = o.pr ? `https://github.com/${REPO}/pull/${o.pr}` : undefined;
  if (o.pr && url) view.pullRequest = { number: o.pr, url };
  const previous = d.artifacts.findLast((a) => a.name === "change");
  if (previous) previous.supersededBy = hash;
  d.artifacts.push(view);
  const bound: BoundArtifact = {
    name: "change",
    type: "git/change",
    hash,
    version: o.attempt,
    label: o.pr ? `PR #${o.pr}` : `change v${o.attempt}`,
    ...(url ? { url } : {}),
    git: {
      repo: REPO,
      commit: headSha,
      baseRef: "main",
      baseCommit: baseSha,
      patchId: hex(`patch:${label}`, 40),
      ...(o.pr && url ? { pullRequest: { number: o.pr, url } } : {}),
    },
  };
  const files = o.files ?? [
    { path: "src/export/csv.ts", added: 9, removed: 4, status: "modified" as const },
    { path: "test/export/csv.test.ts", added: 32, removed: 2, status: "modified" as const },
  ];
  const added = files.reduce((sum, f) => sum + f.added, 0);
  const removed = files.reduce((sum, f) => sum + f.removed, 0);
  const rows = gateRows(hash, {
    diff_limits: {
      summary: `+${added} −${removed} in ${files.length} file${files.length === 1 ? "" : "s"}`,
    },
    ...o.rows,
  });
  if (d.spec.n === "a05")
    rows.push({
      name: "invite_teammate",
      kind: "builtin.agentrail_simulation",
      enforcement: "advisory",
      state: "done",
      result: "pass",
      artifactHash: hash,
      summary:
        "Example verdict · The agent sent an invitation and confirmed the teammate appeared under Pending invites.",
      metrics: { attempt: 1 },
      durationMs: 42000,
    });
  const card: EvidenceCard = {
    runId: id,
    workItem: d.run.workItem,
    workflow: d.run.workflow,
    riskTier: d.spec.risk,
    approving: [bound],
    evidenceHash: fakeSha(`${label}:evidence`),
    verifiedAt: iso(d.t0 + (o.min + 3) * MIN),
    verifier: { isolation: "container", pool: "laptop" },
    gates: rows,
    gateSummary: summarize(rows),
    readiness: o.readiness,
    claims: [{ text: o.claim ?? "Keeps a final row that has no line break.", verified: false }],
    files,
    diffStat: {
      files: files.length,
      added,
      removed,
    },
    ...(o.history ? { history: o.history } : {}),
    ...(o.transcript
      ? {
          transcript: {
            hash: BLOB_HASH[o.transcript],
            kind: "transcript" as const,
            label: "implement transcript",
            mediaType: "application/x-ndjson",
          },
        }
      : {}),
    cost: d.run.cost,
    time: d.run.time,
  };
  d.evidence.unshift(card);
  if (o.transcript)
    d.transcripts?.push({
      stage: { id: "implement", attempt: o.attempt },
      hash: BLOB_HASH[o.transcript],
    });
  d.run.artifact = bound;
  d.run.gates = card.gateSummary;
  d.emit("stage.submitted", o.min, agentActor(id), {
    runId: id,
    stage: { id: "implement", attempt: o.attempt },
    artifacts: [{ name: "change", hash }],
  });
  return bound;
}

export const waiting = (owner: Principal, since: number, days = 7) => ({
  owner,
  since: iso(since),
  deadline: iso(since + days * 24 * 60 * MIN),
  onDeadline: "expires" as const,
});

export const spend = (d: Draft, usd: number, activeMin: number) => {
  d.run.cost = { usd };
  d.run.time = { activeMs: activeMin * MIN, wallMs: d.spec.age * MIN };
  for (const c of d.evidence) {
    c.cost = d.run.cost;
    c.time = d.run.time;
  }
};

export const finish = ({
  t0: _t0,
  spec: _s,
  emit: _e,
  start: _st,
  done: _d,
  status: _x,
  ...run
}: Draft) => run as AgentRun;

/** A reviewed change, approved by the owner at `min`; the merge effector holds the approval. */
function approveForMerge(d: Draft, bound: BoundArtifact, at: number, min: number): Actor {
  const id = d.run.id;
  const a = approval(d, "review", 1, "code_review", { name: "change", hash: bound.hash }, at);
  a.status = "satisfied";
  a.quorum[0] = { ...a.quorum[0], approvals: 1 } as StoredApproval["quorum"][number];
  a.decisions.push({
    actor: OWNER,
    decision: "approve",
    channel: "web",
    at: iso(d.t0 + min * MIN),
  });
  d.status("running", "awaiting_approval", at, {
    reason: "approval_requested",
    detail: "Waiting for an approval",
    waiting: { owner: OWNER, deadline: a.expiresAt },
  });
  d.emit("approval.decided", min, userActor(OWNER), {
    runId: id,
    approvalId: a.approvalId,
    decision: "approve",
    bindsTo: a.bindsTo,
    channel: "web",
  });
  d.emit("approval.satisfied", min, COORDINATOR, {
    runId: id,
    approvalId: a.approvalId,
    bindsTo: a.bindsTo,
  });
  d.status("awaiting_approval", "approved", min);
  const merger: Actor = {
    kind: "effector",
    name: "github.merge_pull_request",
    approvalId: a.approvalId,
  };
  // Only an effector moves a run to "applying": it holds the approval it applies
  d.status("approved", "applying", min, { reason: "effect_started" }, merger);
  d.run.approvals = { required: 1, received: 1, eligible: [OWNER, SECOND] };
  d.run.lastPusher = BOT;
  const card = d.evidence[0] as EvidenceCard;
  card.quorum = d.run.approvals;
  card.approvals = [
    {
      by: OWNER,
      decision: "approve",
      at: iso(d.t0 + min * MIN),
      hash: bound.hash,
      stale: false,
      channel: "web",
    },
  ];
  return merger;
}

/** The merge landed (`effect.succeeded`, then `change.resolved`); returns the merge commit. */
function merged(d: Draft, bound: BoundArtifact, merger: Actor, min: number): string {
  const id = d.run.id;
  const mergeSha = fakeGit(`${id}:merge`);
  d.emit("effect.succeeded", min, merger, {
    runId: id,
    idempotencyKey: `${id}:merge:1:github.merge_pull_request`,
    effect: "github.merge_pull_request",
    kind: "effector",
    result: { status: "merged", mergeSha },
    externalUrl: bound.url,
  });
  d.emit("change.resolved", min, COORDINATOR, {
    runId: id,
    resolution: "merged",
    headSha: bound.git?.commit,
    artifactHash: bound.hash,
    mergeSha,
    by: BOT,
    url: bound.url,
    observedVia: "webhook",
  });
  return mergeSha;
}

const LIVE_GATE = "post_merge_ci";

/** `verify_live` starts: a post-merge pass over the merged change and its window's timer. */
function watchLive(d: Draft, bound: BoundArtifact, mergeSha: string, min: number, window = 30) {
  const id = d.run.id;
  const stage = { id: "verify_live", attempt: 1 };
  d.status("applying", "verifying_live", min, {
    reason: "stage_started",
    detail: `Watching ${LIVE_GATE} on ${mergeSha.slice(0, 12)}.`,
    stage,
  });
  d.emit("stage.started", min, COORDINATOR, { runId: id, stage, kind: "verify_live" });
  d.emit("gate.pass_started", min, COORDINATOR, {
    runId: id,
    stage,
    passId: `pass_${d.spec.n}_live_1`,
    trigger: "post_effect",
    artifactHash: bound.hash,
    gates: [LIVE_GATE],
    plan: [
      {
        gate: LIVE_GATE,
        kind: "builtin.required_checks",
        enforcement: "hard_mandatory",
        tier: "external",
      },
    ],
  });
  d.emit("timer.set", min, COORDINATOR, {
    timerId: `pass_${d.spec.n}_live_1:window`,
    purpose: "verify_live_window",
    fireAt: iso(d.t0 + (min + window) * MIN),
    runId: id,
    stage,
  });
  d.run.reason = "stage_started";
  d.run.detail = `Watching ${LIVE_GATE} on ${mergeSha.slice(0, 12)}.`;
  d.run.currentStage = "verify_live";
}

/** The live gate's row on the merged change's card. */
function liveRow(d: Draft, bound: BoundArtifact, row: Partial<GateRow>) {
  const card = d.evidence[0] as EvidenceCard;
  card.gates.push({
    name: LIVE_GATE,
    kind: "builtin.required_checks",
    enforcement: "hard_mandatory",
    state: "running",
    artifactHash: bound.hash,
    summary: "required checks on the merge commit",
    ...row,
  });
  card.gateSummary = summarize(card.gates);
  d.run.gates = card.gateSummary;
}

/** An invite change waiting on a review of its draft pull request. */
function waitingForReview(d: Draft): AgentRun {
  const id = d.run.id;
  triaged(d);
  d.start("implement", 1, 2);
  const bound = change(d, {
    attempt: 1,
    min: 12,
    pr: d.spec.issue + 27,
    rows: {
      ai_review: {
        summary: "1 finding",
        findings: [
          {
            severity: "low",
            message: "The trimmed address isn't lower-cased; other callers do both.",
            path: "src/invites/send.ts",
            line: 27,
          },
        ],
      },
    },
    readiness: {
      state: "ready",
      headline: "Ready for review: 7 of 7 required checks passed, 1 advisory warning",
    },
    history: [{ attempt: 1, outcome: "passed", summary: "every mandatory gate passed" }],
    transcript: "transcriptInvite",
    claim: "Invite addresses are trimmed before they are validated.",
    files: [
      { path: "src/invites/send.ts", added: 3, removed: 1, status: "modified" },
      { path: "test/invites/send.test.ts", added: 18, removed: 0, status: "modified" },
    ],
  });
  d.done("implement", 1, 12, 0.88);
  d.emit(
    "effect.succeeded",
    16,
    { kind: "system", component: "outbox" },
    {
      runId: id,
      idempotencyKey: `${id}:open_pr:1:github.open_pull_request`,
      effect: "github.open_pull_request",
      // No approval precedes the draft pull request, and an "effector" actor must name one
      kind: "outbox",
      externalUrl: bound.url,
    },
  );
  const high = d.spec.risk === "high";
  const own = d.workItem.requester.id === OWNER.id;
  const reviewer = own ? SECOND : OWNER;
  const a = approval(
    d,
    "review",
    1,
    high ? "review_high" : "code_review",
    { name: "change", hash: bound.hash },
    16,
    {
      quorum: [
        {
          group: "owners",
          required: high ? 2 : 1,
          approvals: 0,
          eligible: own ? [SECOND] : [OWNER, SECOND],
        },
      ],
      ...(high
        ? { rules: { reason: true, channels: ["web"], decisions: ["approve", "reject"] } }
        : {}),
    },
  );
  d.status("running", "awaiting_approval", 16, {
    reason: "approval_requested",
    detail: "Waiting for an approval",
    waiting: { owner: reviewer, deadline: a.expiresAt },
  });
  if (own) {
    d.emit("approval.escalated", 16 + 3 * 24 * 60, COORDINATOR, {
      runId: id,
      approvalId: a.approvalId,
      to: [ESCALATED],
    });
    a.quorum[0]?.eligible.push(ESCALATED);
  }
  d.run.status = "awaiting_approval";
  d.run.reason = "approval_requested";
  d.run.detail = "Every required check passed; the draft pull request waits for review";
  d.run.waiting = waiting(reviewer, d.t0 + 16 * MIN);
  d.run.stages = rail("review", "waiting", { skipPlan: !high });
  d.run.currentStage = "review";
  d.run.approvals = {
    required: high ? 2 : 1,
    received: 0,
    eligible: a.quorum.flatMap((g) => g.eligible),
  };
  d.run.lastPusher = BOT;
  spend(d, 0.97, 11);
  (d.evidence[0] as EvidenceCard).quorum = d.run.approvals;
  return finish(d);
}

/** `now` anchors every timestamp in the demo. */
export function demoRuns(now: number, log: Log = { next: 1 }): AgentRun[] {
  const out: AgentRun[] = [];

  // 1. Triage running
  {
    const d = draft(log, now, {
      n: "a01",
      title: "Show the last sync time on the integrations page",
      body: "People can't tell whether an integration is stale. Show when each one last synced.",
      issue: 1061,
      cls: "feature",
      risk: "low",
      age: 1,
      triage: "triageWebhook",
    });
    d.run.stages = rail("triage", "running");
    d.run.currentStage = "triage";
    d.run.detail = "The triage agent is reading the issue";
    delete d.run.riskTier;
    delete d.workItem.riskTier;
    delete d.workItem.class;
    d.run.cost = { usd: 0.03 };
    out.push(finish(d));
  }

  // 2. A plan waiting for approval: the second version, after changes were requested on the first
  {
    const d = draft(log, now, {
      n: "a02",
      title: "Retry webhook deliveries with backoff",
      body: "A webhook delivery that fails is lost. Retry it a few times before giving up, and keep a record of the ones that never arrive.",
      issue: 1048,
      cls: "feature",
      risk: "medium",
      age: 95,
      triage: "triageWebhook",
    });
    const id = d.run.id;
    triaged(d);
    d.start("plan", 1, 2);
    const v1 = planArtifact(d, "planWebhookV1", 1, 8);
    d.done("plan", 1, 8, 0.38);
    const first = approval(d, "plan_review", 1, "plan_review", { name: "spec", hash: v1.hash }, 8);
    d.status("running", "awaiting_approval", 8, {
      reason: "approval_requested",
      detail: "Waiting for an approval",
      waiting: { owner: OWNER, deadline: first.expiresAt },
    });
    const comment = "Don't retry forever, and don't retry a 4xx. Where do failed deliveries go?";
    const comments = [
      {
        line: 13,
        quote: "4. Keep retrying until the delivery succeeds.",
        text: "Cap the attempts. Six is plenty.",
      },
      {
        line: 12,
        quote: "3. Retry after 30 seconds, then double the wait each time.",
        text: "Add jitter so retries don't line up.",
      },
    ];
    first.status = "changes_requested";
    first.decisions.push({
      actor: OWNER,
      decision: "request_changes",
      channel: "web",
      comment,
      comments,
      at: iso(d.t0 + 40 * MIN),
    });
    d.emit("approval.decided", 40, userActor(OWNER), {
      runId: id,
      approvalId: first.approvalId,
      decision: "request_changes",
      bindsTo: first.bindsTo,
      channel: "web",
      comment,
    });
    d.status("awaiting_approval", "running", 40);
    d.emit("stage.retry_scheduled", 40, COORDINATOR, {
      runId: id,
      stage: { id: "plan", attempt: 2 },
      cause: "changes_requested",
      retriesUsed: 1,
      retriesMax: 2,
    });
    d.start("plan", 2, 41);
    const v2 = planArtifact(d, "planWebhookV2", 2, 47);
    v1.supersededBy = v2.hash;
    d.done("plan", 2, 47, 0.29);
    const second = approval(
      d,
      "plan_review",
      2,
      "plan_review",
      { name: "spec", hash: v2.hash },
      47,
    );
    d.status("running", "awaiting_approval", 47, {
      reason: "approval_requested",
      detail: "Waiting for an approval",
      waiting: { owner: OWNER, deadline: second.expiresAt },
    });
    d.run.status = "awaiting_approval";
    d.run.reason = "approval_requested";
    d.run.detail = "The plan was revised after your comments and waits for approval";
    d.run.waiting = waiting(OWNER, d.t0 + 47 * MIN);
    d.run.stages = rail("plan_review", "waiting", { attempts: { plan: 2 } });
    d.run.currentStage = "plan_review";
    d.run.approvals = { required: 1, received: 0, eligible: [OWNER, SECOND] };
    d.run.artifact = {
      name: "spec",
      type: "text/spec",
      hash: v2.hash,
      version: 2,
      label: "Plan v2",
    };
    spend(d, 0.76, 13);
    out.push(finish(d));
  }

  // 3. Implementing, after the plan was approved
  {
    const d = draft(log, now, {
      n: "a03",
      title: "Per-key rate limits on the public API",
      body: "Every API key shares one limit. Give each key its own, from its plan.",
      issue: 1052,
      cls: "feature",
      risk: "medium",
      age: 38,
      triage: "triageRateLimit",
    });
    triaged(d);
    d.start("plan", 1, 2);
    const plan = planArtifact(d, "planRateLimit", 1, 7);
    d.done("plan", 1, 7, 0.41);
    const a = approval(d, "plan_review", 1, "plan_review", { name: "spec", hash: plan.hash }, 7);
    a.status = "satisfied";
    a.quorum[0] = { ...a.quorum[0], approvals: 1 } as StoredApproval["quorum"][number];
    a.decisions.push({
      actor: OWNER,
      decision: "approve",
      channel: "web",
      at: iso(d.t0 + 19 * MIN),
    });
    d.emit("approval.decided", 19, userActor(OWNER), {
      runId: d.run.id,
      approvalId: a.approvalId,
      decision: "approve",
      bindsTo: a.bindsTo,
      channel: "web",
    });
    d.emit("approval.satisfied", 19, COORDINATOR, {
      runId: d.run.id,
      approvalId: a.approvalId,
      bindsTo: a.bindsTo,
    });
    d.start("implement", 1, 20);
    d.run.stages = rail("implement", "running");
    d.run.currentStage = "implement";
    d.run.detail = "The agent is implementing the approved plan";
    d.run.artifact = {
      name: "spec",
      type: "text/spec",
      hash: plan.hash,
      version: 1,
      label: "Plan v1",
    };
    spend(d, 1.34, 21);
    out.push(finish(d));
  }

  // 4. Gates failed on the first attempt; the agent has the feedback and is on attempt 2
  {
    const d = draft(log, now, {
      n: "a04",
      title: "CSV export drops the last row",
      body: "Exports are missing their final row when the file has no trailing newline.",
      issue: 1039,
      cls: "bugfix",
      risk: "low",
      age: 24,
      triage: "triageCsv",
    });
    triaged(d);
    d.start("implement", 1, 2);
    change(d, {
      attempt: 1,
      min: 11,
      rows: {
        tests: {
          result: "fail",
          summary: "2 failed · 416 passed",
          detail:
            "✕ csv › keeps a quoted field that ends in a newline\n✕ csv › round-trips an empty last field",
          findings: [
            {
              severity: "high",
              message: "expected 3 rows, got 4",
              path: "test/export/csv.test.ts",
              line: 88,
              test: "keeps a quoted field that ends in a newline",
            },
          ],
        },
        ai_review: { state: "pending", result: undefined, summary: undefined },
      },
      readiness: { state: "not_ready", headline: "Not ready: tests fail on head (2 failures)" },
      history: [
        {
          attempt: 1,
          outcome: "gate_failed",
          summary: "tests failed: 2 failures in the CSV reader",
          failedGates: ["tests"],
          feedbackSent: true,
        },
        { attempt: 2, outcome: "running", summary: "working on the failures" },
      ],
      transcript: "transcriptCsv",
    });
    d.done("implement", 1, 11, 0.61);
    d.emit("stage.retry_scheduled", 14, COORDINATOR, {
      runId: d.run.id,
      stage: { id: "implement", attempt: 2 },
      cause: "gate_failed",
      gate: "tests",
      retriesUsed: 1,
      retriesMax: 2,
    });
    d.start("implement", 2, 15);
    d.run.stages = rail("implement", "running", { skipPlan: true, attempts: { implement: 2 } });
    d.run.currentStage = "implement";
    d.run.detail = "Sent back to the agent with the failing tests (attempt 2 of 3)";
    spend(d, 0.93, 16);
    out.push(finish(d));
  }

  // 5. Waiting for review: every gate passed, the draft pull request is open
  out.push(
    waitingForReview(
      draft(log, now, {
        n: "a05",
        title: "Trim whitespace from invite emails",
        body: "Invites to ' ana@example.com' fail. Trim the address before validating it.",
        issue: 1044,
        cls: "bugfix",
        risk: "low",
        age: 52,
        triage: "triageInvite",
      }),
    ),
  );

  // 6. Waiting for an answer: the planning agent asked the requester's team a question
  {
    const d = draft(log, now, {
      n: "a06",
      title: "Archive projects instead of deleting them",
      body: "Deleting a project is permanent. Make it an archive that can be undone.",
      issue: 1057,
      cls: "feature",
      risk: "medium",
      age: 17,
      triage: "triageArchive",
    });
    triaged(d);
    d.start("plan", 1, 2);
    const q: QuestionView = {
      questionId: "q_a06_1",
      stage: { id: "plan", attempt: 1 },
      question: "Should archived projects still count against the plan's project limit?",
      options: ["Yes, they count", "No, only active projects count"],
      askedAt: iso(d.t0 + 6 * MIN),
      owner: OWNER,
    };
    d.question = q;
    d.emit("run.input_requested", 6, agentActor(d.run.id), {
      runId: d.run.id,
      stage: q.stage,
      questionId: q.questionId,
      question: q.question,
      options: q.options,
    });
    d.status("running", "awaiting_input", 6, {
      reason: "input_requested",
      detail: "The agent asked a question",
      waiting: { owner: OWNER, deadline: iso(d.t0 + (6 + 3 * 24 * 60) * MIN) },
    });
    d.run.status = "awaiting_input";
    d.run.reason = "input_requested";
    d.run.detail = "The agent asked a question and waits for the answer";
    d.run.waiting = waiting(OWNER, d.t0 + 6 * MIN, 3);
    d.run.stages = rail("plan", "waiting");
    d.run.currentStage = "plan";
    spend(d, 0.31, 5);
    out.push(finish(d));
  }

  // 7. Blocked: the run reached its cost limit while implementing
  {
    const d = draft(log, now, {
      n: "a07",
      title: "Replace the date helper with Temporal",
      body: "Swap formatDate() for Temporal everywhere and delete the helper.",
      issue: 1033,
      cls: "refactor",
      risk: "low",
      age: 71,
      triage: "triageDates",
    });
    triaged(d);
    d.start("implement", 1, 2);
    d.done("implement", 1, 44, 5.93, "failed");
    d.status("running", "blocked", 44, {
      reason: "budget_exceeded",
      detail: "The run reached its cost limit of $6.00 with the change unfinished",
      waiting: { owner: OWNER, deadline: iso(d.t0 + (44 + 7 * 24 * 60) * MIN) },
      blocked: {},
    });
    d.run.status = "blocked";
    d.run.reason = "budget_exceeded";
    d.run.detail = "The run reached its cost limit of $6.00 with the change unfinished";
    d.run.blocked = { reason: "budget_exceeded" };
    d.run.waiting = waiting(OWNER, d.t0 + 44 * MIN);
    d.run.stages = rail("implement", "failed", { skipPlan: true });
    d.run.currentStage = "implement";
    d.estimate = estimateFor("low", "refactor", 3);
    spend(d, 6.02, 42);
    out.push(finish(d));
  }

  // 8. Merged, and 9. merged then reverted
  for (const reverted of [false, true]) {
    const d = draft(log, now, {
      n: reverted ? "a09" : "a08",
      title: reverted ? "Cache the pricing table for an hour" : "Fix the README's install flag",
      body: reverted
        ? "The pricing page reads the table on every request. Cache it."
        : "The README still says --token-file. The flag is --credentials now.",
      issue: reverted ? 1012 : 1029,
      cls: reverted ? "bugfix" : "docs",
      risk: "low",
      age: reverted ? 26 * 60 : 5 * 60,
      triage: reverted ? "triagePricing" : "triageReadme",
    });
    const id = d.run.id;
    const pr = reverted ? 1066 : 1069;
    triaged(d);
    d.start("implement", 1, 2);
    const bound = change(d, {
      attempt: 1,
      min: 9,
      pr,
      readiness: { state: "ready", headline: "Merged: 7 of 7 required checks passed" },
      history: [{ attempt: 1, outcome: "passed", summary: "every mandatory gate passed" }],
      claim: reverted
        ? "The pricing table is read once an hour instead of on every request."
        : "Every mention of --token-file now says --credentials.",
      files: reverted
        ? [{ path: "src/pricing/table.ts", added: 14, removed: 3, status: "modified" }]
        : [{ path: "README.md", added: 4, removed: 4, status: "modified" }],
    });
    d.done("implement", 1, 9, 0.52);
    const a = approval(d, "review", 1, "code_review", { name: "change", hash: bound.hash }, 13);
    a.status = "satisfied";
    a.quorum[0] = { ...a.quorum[0], approvals: 1 } as StoredApproval["quorum"][number];
    a.decisions.push({
      actor: OWNER,
      decision: "approve",
      channel: "web",
      at: iso(d.t0 + 31 * MIN),
    });
    d.status("running", "awaiting_approval", 13, {
      reason: "approval_requested",
      detail: "Waiting for an approval",
      waiting: { owner: OWNER, deadline: a.expiresAt },
    });
    d.emit("approval.decided", 31, userActor(OWNER), {
      runId: id,
      approvalId: a.approvalId,
      decision: "approve",
      bindsTo: a.bindsTo,
      channel: "web",
    });
    d.emit("approval.satisfied", 31, COORDINATOR, {
      runId: id,
      approvalId: a.approvalId,
      bindsTo: a.bindsTo,
    });
    d.status("awaiting_approval", "approved", 31);
    const merger: Actor = {
      kind: "effector",
      name: "github.merge_pull_request",
      approvalId: a.approvalId,
    };
    // Only an effector moves a run to "applying": it holds the approval it applies
    d.status("approved", "applying", 31, {}, merger);
    d.emit("effect.succeeded", 32, merger, {
      runId: id,
      idempotencyKey: `${id}:merge:1:github.merge_pull_request`,
      effect: "github.merge_pull_request",
      kind: "effector",
      externalUrl: bound.url,
    });
    d.emit("change.resolved", 32, COORDINATOR, {
      runId: id,
      resolution: "merged",
      headSha: bound.git?.commit,
      artifactHash: bound.hash,
      mergeSha: fakeGit(`${id}:merge`),
      by: BOT,
      url: bound.url,
      observedVia: "webhook",
    });
    d.status("applying", "succeeded", 32, { reason: "change_merged" });
    if (reverted)
      d.emit("change.reverted", 9 * 60, userActor(SECOND), {
        runId: id,
        revertSha: fakeGit(`${id}:revert`),
        by: SECOND,
        url: `https://github.com/${REPO}/pull/1074`,
        detectedBy: "observer",
        reason: "stale_prices_after_update",
      });
    d.run.status = "succeeded";
    d.run.reason = "change_merged";
    d.run.detail = reverted
      ? "Merged, then reverted nine hours later"
      : "Merged by the factory bot";
    d.run.stages = rail("verify_live", "done", { skipPlan: true });
    d.run.approvals = { required: 1, received: 1, eligible: [OWNER, SECOND] };
    d.run.lastPusher = BOT;
    d.run.completedAt = iso(d.t0 + 32 * MIN);
    spend(d, 0.61, 8);
    const card = d.evidence[0] as EvidenceCard;
    card.quorum = d.run.approvals;
    card.approvals = [
      {
        by: OWNER,
        decision: "approve",
        at: iso(d.t0 + 31 * MIN),
        hash: bound.hash,
        stale: false,
        channel: "web",
      },
    ];
    out.push(finish(d));
  }

  // 10. Stalled: the worker running the implement stage stopped renewing its lease
  {
    const d = draft(log, now, {
      n: "a10",
      title: "Keep sessions in Redis",
      body: "Sessions are lost on every deploy. Store them in Redis behind the session interface.",
      issue: 1063,
      cls: "refactor",
      risk: "low",
      age: 34,
      triage: "triageSessions",
    });
    const id = d.run.id;
    triaged(d);
    d.start("implement", 1, 2);
    d.emit("lease.expired", 20, COORDINATOR, {
      leaseId: `lease_${d.spec.n}_implement_1`,
      runId: id,
      epoch: 1,
      lastHeartbeatAt: iso(d.t0 + 19 * MIN),
    });
    const detail =
      "The worker running implement (laptop-avery) stopped renewing its lease; the attempt runs again when a worker is free.";
    d.status("running", "stalled", 20, {
      reason: "lease_expired",
      detail,
      stage: { id: "implement", attempt: 1 },
      waiting: { owner: OWNER, deadline: iso(d.t0 + (20 + 7 * 24 * 60) * MIN) },
    });
    d.run.status = "stalled";
    d.run.reason = "lease_expired";
    d.run.detail = detail;
    d.run.waiting = waiting(OWNER, d.t0 + 20 * MIN);
    d.run.stages = rail("implement", "running", { skipPlan: true });
    d.run.currentStage = "implement";
    spend(d, 0.64, 17);
    out.push(finish(d));
  }

  // 11. Merge queued: approved, and the base branch has a merge queue
  {
    const d = draft(log, now, {
      n: "a11",
      title: "Run scheduled reports on the calendar day",
      body: "Reports scheduled for 9:00 run at 10:00 after the clocks change.",
      issue: 1059,
      cls: "bugfix",
      risk: "low",
      age: 48,
      triage: "triageTimezone",
    });
    const id = d.run.id;
    triaged(d);
    d.start("implement", 1, 2);
    const bound = change(d, {
      attempt: 1,
      min: 10,
      pr: 1077,
      readiness: { state: "ready", headline: "Approved: 7 of 7 required checks passed" },
      history: [{ attempt: 1, outcome: "passed", summary: "every mandatory gate passed" }],
      claim: "A daily schedule adds one calendar day in the report's time zone.",
      files: [
        { path: "src/reports/schedule.ts", added: 6, removed: 2, status: "modified" },
        { path: "test/reports/schedule.test.ts", added: 24, removed: 0, status: "modified" },
      ],
    });
    d.done("implement", 1, 10, 0.57);
    const merger = approveForMerge(d, bound, 14, 40);
    d.emit("effect.succeeded", 41, merger, {
      runId: id,
      idempotencyKey: `${id}:merge:1:github.merge_pull_request`,
      effect: "github.merge_pull_request",
      kind: "effector",
      result: { status: "queued", number: 1077, url: bound.url, queueEntryId: "MQE_1077" },
      externalUrl: bound.url,
    });
    d.emit("timer.set", 41, COORDINATOR, {
      timerId: `${id}:queue:1`,
      purpose: "wait",
      fireAt: iso(d.t0 + (41 + 24 * 60) * MIN),
      runId: id,
      stage: { id: "merge", attempt: 1 },
    });
    d.run.status = "applying";
    // The engine keeps the run `applying` with its entry reason; the queue shows in the events.
    // A server that names it gives this reason, so list views can say so too.
    d.run.reason = "merge_queued";
    d.run.detail = "PR #1077 is in the merge queue; it lands when the queue merges it";
    d.run.stages = rail("merge", "running", { skipPlan: true });
    d.run.currentStage = "merge";
    spend(d, 0.66, 8);
    out.push(finish(d));
  }

  // 12. Verifying live: merged; post-merge CI is watched on the merge commit
  {
    const d = draft(log, now, {
      n: "a12",
      title: "Label the audit log's time zone",
      body: "The audit log shows UTC times without saying so.",
      issue: 1065,
      cls: "bugfix",
      risk: "low",
      age: 45,
      triage: "triageAudit",
    });
    triaged(d);
    d.start("implement", 1, 2);
    const bound = change(d, {
      attempt: 1,
      min: 9,
      pr: 1079,
      readiness: { state: "ready", headline: "Merged: 7 of 7 required checks passed" },
      history: [{ attempt: 1, outcome: "passed", summary: "every mandatory gate passed" }],
      claim: "Every audit time now ends in UTC.",
      files: [
        { path: "src/audit/format.ts", added: 2, removed: 1, status: "modified" },
        { path: "test/audit/__snapshots__/format.snap", added: 6, removed: 6, status: "modified" },
      ],
    });
    d.done("implement", 1, 9, 0.41);
    const merger = approveForMerge(d, bound, 13, 30);
    const mergeSha = merged(d, bound, merger, 31);
    watchLive(d, bound, mergeSha, 31);
    liveRow(d, bound, { state: "running" });
    d.run.status = "verifying_live";
    d.run.stages = rail("verify_live", "running", { skipPlan: true });
    spend(d, 0.5, 7);
    out.push(finish(d));
  }

  // 13. Rolling back: post-merge CI failed; the revert pull request waits for review
  {
    const d = draft(log, now, {
      n: "a13",
      title: "Find accented words without the accent",
      body: "Searching 'cafe' doesn't find 'café'.",
      issue: 1054,
      cls: "bugfix",
      risk: "low",
      age: 70,
      triage: "triageSearch",
    });
    const id = d.run.id;
    triaged(d);
    d.start("implement", 1, 2);
    const bound = change(d, {
      attempt: 1,
      min: 12,
      pr: 1073,
      readiness: {
        state: "not_ready",
        headline: "Merged, then post_merge_ci failed on the merge commit",
      },
      history: [{ attempt: 1, outcome: "passed", summary: "every mandatory gate passed" }],
      claim: "The query and the index are both normalized without diacritics.",
      files: [
        { path: "src/search/normalize.ts", added: 11, removed: 2, status: "modified" },
        { path: "test/search/normalize.test.ts", added: 19, removed: 0, status: "modified" },
      ],
    });
    d.done("implement", 1, 12, 0.79);
    const merger = approveForMerge(d, bound, 16, 25);
    const mergeSha = merged(d, bound, merger, 26);
    watchLive(d, bound, mergeSha, 26);
    const stage = { id: "verify_live", attempt: 1 };
    const passId = `pass_${d.spec.n}_live_1`;
    d.emit("gate.result_recorded", 39, COORDINATOR, {
      runId: id,
      stage,
      passId,
      gate: LIVE_GATE,
      kind: "builtin.required_checks",
      enforcement: "hard_mandatory",
      result: "fail",
      artifactHash: bound.hash,
      baseSha: mergeSha,
      definitionDigest: fakeSha("gate:post_merge_ci"),
      cached: false,
      summary: "search-index rebuild failed on main",
      evidence: [],
    });
    d.emit("gate.pass_completed", 39, COORDINATOR, {
      runId: id,
      stage,
      passId,
      artifactHash: bound.hash,
      outcome: "failed",
      stoppedAt: LIVE_GATE,
    });
    d.emit("stage.completed", 39, COORDINATOR, {
      runId: id,
      stage,
      outcome: "failed",
      error: { code: "verify_live_failed", message: `${LIVE_GATE} failed after the merge.` },
    });
    const detail = `${LIVE_GATE} failed after the merge: a revert pull request is opened for review.`;
    d.status("verifying_live", "rolling_back", 39, { reason: "verify_live_failed", detail, stage });
    const key = `${id}:revert:1:github.revert`;
    d.emit("effect.requested", 39, COORDINATOR, {
      runId: id,
      stage: { id: "revert", attempt: 1 },
      idempotencyKey: key,
      effect: "github.revert",
      kind: "outbox",
      params: { reason: `${LIVE_GATE} failed after the merge.` },
    });
    d.emit(
      "effect.succeeded",
      40,
      { kind: "system", component: "outbox" },
      {
        runId: id,
        idempotencyKey: key,
        effect: "github.revert",
        kind: "outbox",
        externalUrl: `https://github.com/${REPO}/pull/1081`,
      },
    );
    liveRow(d, bound, {
      state: "done",
      result: "fail",
      summary: "search-index rebuild failed on main",
    });
    d.run.status = "rolling_back";
    d.run.reason = "verify_live_failed";
    d.run.detail = detail;
    d.run.stages = rail("verify_live", "failed", { skipPlan: true });
    d.run.currentStage = "verify_live";
    spend(d, 0.88, 11);
    out.push(finish(d));
  }

  // 14. Blocked on a failed gate: fail_to_pass failed three times, the retries are used up
  {
    const d = draft(log, now, {
      n: "a14",
      title: "Compare webhook signatures in constant time",
      body: "Webhook signatures are compared with ===. Use a constant-time comparison.",
      issue: 1046,
      cls: "bugfix",
      risk: "low",
      age: 63,
      triage: "triageSignature",
    });
    const id = d.run.id;
    triaged(d);
    const failing = {
      fail_to_pass: {
        result: "fail" as const,
        summary: "the new test passes on base too",
        detail:
          "verify › rejects a forged signature: passes before the change, so it doesn't show the fix",
      },
    };
    for (const attempt of [1, 2, 3]) {
      d.start("implement", attempt, 2 + (attempt - 1) * 14);
      change(d, {
        attempt,
        min: 10 + (attempt - 1) * 14,
        rows: failing,
        readiness: {
          state: "not_ready",
          headline: "Not ready: fail_to_pass failed on every attempt (retries used up)",
        },
        history: [1, 2, 3]
          .filter((n) => n <= attempt)
          .map((n) => ({
            attempt: n,
            outcome: "gate_failed" as const,
            summary: "fail_to_pass: the new test passes on base too",
            failedGates: ["fail_to_pass"],
            feedbackSent: n < 3,
          })),
        claim: "Signatures are compared with timingSafeEqual.",
        files: [
          { path: "src/webhooks/verify.ts", added: 5, removed: 2, status: "modified" },
          { path: "test/webhooks/verify.test.ts", added: 21, removed: 0, status: "modified" },
        ],
      });
      d.done("implement", attempt, 10 + (attempt - 1) * 14, 0.42);
      if (attempt < 3)
        d.emit("stage.retry_scheduled", 13 + (attempt - 1) * 14, COORDINATOR, {
          runId: id,
          stage: { id: "implement", attempt: attempt + 1 },
          cause: "gate_failed",
          gate: "fail_to_pass",
          retriesUsed: attempt,
          retriesMax: 2,
        });
    }
    const detail =
      "fail_to_pass failed on all three attempts: the new test passes on base too. Guide the agent, waive the gate, or end the run.";
    d.status("running", "blocked", 41, {
      reason: "gate_failed",
      detail,
      waiting: { owner: REQUESTER, deadline: iso(d.t0 + (41 + 7 * 24 * 60) * MIN) },
      blocked: { gate: "fail_to_pass", retriesUsed: 2 },
    });
    d.run.status = "blocked";
    d.run.reason = "gate_failed";
    d.run.detail = detail;
    d.run.blocked = { reason: "gate_failed", gate: "fail_to_pass", retries: { used: 2, max: 2 } };
    d.run.waiting = waiting(REQUESTER, d.t0 + 41 * MIN);
    d.run.stages = rail("implement", "failed", { skipPlan: true, attempts: { implement: 3 } });
    d.run.currentStage = "implement";
    spend(d, 1.35, 22);
    out.push(finish(d));
  }

  // 15. A question asked of the requester; the factory's owner may answer it too
  {
    const d = draft(log, now, {
      n: "a15",
      title: "Format invoices in the customer's locale",
      body: "Invoices always use en-US number and date formats.",
      issue: 1067,
      cls: "feature",
      risk: "low",
      age: 12,
      triage: "triageLocale",
    });
    triaged(d);
    d.start("implement", 1, 2);
    const q: QuestionView = {
      questionId: "q_a15_1",
      stage: { id: "implement", attempt: 1 },
      question:
        "Should the currency follow the customer's locale too, or stay the account's currency?",
      options: ["Follow the locale", "Keep the account's currency"],
      askedAt: iso(d.t0 + 5 * MIN),
      owner: REQUESTER,
    };
    d.question = q;
    d.emit("run.input_requested", 5, agentActor(d.run.id), {
      runId: d.run.id,
      stage: q.stage,
      questionId: q.questionId,
      question: q.question,
      options: q.options,
    });
    d.status("running", "awaiting_input", 5, {
      reason: "input_requested",
      detail: "The agent asked a question",
      waiting: { owner: REQUESTER, deadline: iso(d.t0 + (5 + 3 * 24 * 60) * MIN) },
    });
    d.run.status = "awaiting_input";
    d.run.reason = "input_requested";
    d.run.detail = "The agent asked the requester a question and waits for the answer";
    d.run.waiting = waiting(REQUESTER, d.t0 + 5 * MIN, 3);
    d.run.stages = rail("implement", "waiting", { skipPlan: true });
    d.run.currentStage = "implement";
    spend(d, 0.22, 4);
    out.push(finish(d));
  }

  out.push(
    waitingForReview(
      draft(log, now, {
        n: "a16",
        title: "Normalize invite addresses for the identity migration",
        body: "Review invite email normalization before it is enabled for all tenants.",
        issue: 1063,
        cls: "bugfix",
        risk: "high",
        age: 85,
        triage: "triageInvite",
      }),
    ),
    waitingForReview(
      draft(log, now, {
        n: "a17",
        title: "Trim invite addresses on the legacy path",
        body: "Apply the same whitespace handling to legacy invitations.",
        issue: 1053,
        cls: "bugfix",
        risk: "low",
        age: 4 * 24 * 60,
        triage: "triageInvite",
        requester: OWNER,
      }),
    ),
  );

  // 18. A docs-only change the owner labelled: fail_to_pass can't decide, and a person settles it
  {
    const d = draft(log, now, {
      n: "a30",
      title: "Rename --token-file to --credentials in the README",
      body: "The README's install section still names the old CLI flag.",
      issue: 1071,
      cls: "docs",
      risk: "low",
      age: 9,
      triage: "triageReadme",
      requester: OWNER,
    });
    triaged(d);
    d.start("implement", 1, 2);
    change(d, {
      attempt: 1,
      min: 6,
      rows: {
        fail_to_pass: {
          result: "inconclusive",
          summary: "no new or changed test file, so there is nothing to run on base",
          detail: "README.md is the only file changed; fail_to_pass needs a test to compare.",
        },
        diff_limits: { summary: "+4 −4 in 1 file" },
      },
      readiness: {
        state: "not_ready",
        headline: "Waiting for a person: fail_to_pass is inconclusive",
      },
      claim: "The README names --credentials in all four places.",
      files: [{ path: "README.md", added: 4, removed: 4, status: "modified" }],
    });
    d.done("implement", 1, 6, 0.08);
    const detail = "fail_to_pass could not decide; a person settles it.";
    d.status("running", "awaiting_input", 7, {
      reason: "gate_inconclusive",
      detail,
      waiting: { owner: OWNER, deadline: iso(d.t0 + (7 + 7 * 24 * 60) * MIN) },
    });
    d.run.status = "awaiting_input";
    d.run.reason = "gate_inconclusive";
    d.run.detail = detail;
    d.run.waiting = waiting(OWNER, d.t0 + 7 * MIN);
    d.run.stages = rail("implement", "waiting", { skipPlan: true });
    d.run.currentStage = "implement";
    spend(d, 0.08, 5);
    out.push(finish(d));
  }

  return out;
}

/** The idempotency key of the demo run whose pull request may or may not have been opened. */
export const UNKNOWN_EFFECT_KEY = "r_a18:open_pr:1:github.open_pull_request";

/**
 * Phase 2 (ADR-0018): opening the pull request failed three times on a transport error, and its
 * lookup couldn't tell whether the first call landed, so the run is blocked as `outcome_unknown`
 * with the effect's key. `retry` with that key looks it up again first, then re-requests it under
 * the same key: it can't open a second pull request. Not part of `demoRuns`, so the Milestone 1b
 * demo stays as it is; the team-mode demo adds it.
 */
export function outcomeUnknownRun(now: number, log: Log): AgentRun {
  const d = draft(log, now, {
    n: "a18",
    title: "Show the build number in the footer",
    body: "Support asks which build a customer is on. Show it in the footer.",
    issue: 1071,
    cls: "feature",
    risk: "low",
    age: 38,
    triage: "triageReadme",
  });
  const id = d.run.id;
  triaged(d);
  d.start("implement", 1, 2);
  change(d, {
    attempt: 1,
    min: 9,
    readiness: { state: "ready", headline: "Ready: 7 of 7 required checks passed" },
    claim: "The footer shows the build number from the release manifest.",
    files: [
      { path: "src/layout/footer.tsx", added: 6, removed: 1, status: "modified" },
      { path: "test/layout/footer.test.tsx", added: 14, removed: 0, status: "modified" },
    ],
  });
  d.done("implement", 1, 10, 0.51);
  const stage = { id: "open_pr", attempt: 1 };
  const opener: Actor = { kind: "system", component: "coordinator" };
  d.emit("effect.requested", 14, opener, {
    runId: id,
    stage,
    idempotencyKey: UNKNOWN_EFFECT_KEY,
    effect: "github.open_pull_request",
    kind: "outbox",
  });
  for (const [n, min] of [
    [1, 14],
    [2, 16],
    [3, 18],
  ] as const)
    d.emit("effect.failed", min, opener, {
      runId: id,
      idempotencyKey: UNKNOWN_EFFECT_KEY,
      effect: "github.open_pull_request",
      kind: "outbox",
      error:
        n < 3
          ? { code: "transport", message: "The connection to GitHub dropped before an answer" }
          : {
              code: "outcome_unknown",
              message: "Three lookups couldn't tell whether the pull request was opened",
            },
      retryable: n < 3,
    });
  const detail =
    "Opening the pull request timed out three times, and GitHub couldn't say whether the first try landed. Check, then retry: the factory looks it up first, so it never opens two.";
  d.status("running", "blocked", 18, {
    reason: "outcome_unknown",
    detail,
    stage,
    waiting: { owner: OWNER, deadline: iso(d.t0 + (18 + 7 * 24 * 60) * MIN) },
    blocked: { effect: UNKNOWN_EFFECT_KEY },
  });
  d.run.status = "blocked";
  d.run.reason = "outcome_unknown";
  d.run.detail = detail;
  d.run.blocked = { reason: "outcome_unknown" };
  d.run.waiting = waiting(OWNER, d.t0 + 18 * MIN);
  d.run.stages = rail("open_pr", "failed", { skipPlan: true });
  d.run.currentStage = "open_pr";
  spend(d, 0.6, 9);
  return finish(d);
}

/** The MCP server the demo's blocked investigation needs (P2-24, `blocked.connection`). */
export const MISSING_CONNECTION = "sentry";

/**
 * Phase 2 (P2-24): the attempt's connection check couldn't run yet, so the run waits `queued`
 * with reason `checking_connections`, and `detail` says why; it is tried again until it can.
 */
export function checkingConnectionsRun(now: number, log: Log): AgentRun {
  const d = draft(log, now, {
    n: "a19",
    title: "Summarize last week's checkout errors",
    body: "Pull the top checkout errors from Sentry and group them by cause.",
    issue: 1074,
    cls: "feature",
    risk: "low",
    age: 6,
    triage: "triageLocale",
  });
  triaged(d);
  const stage = { id: "implement", attempt: 1 };
  d.status("running", "queued", 2, {
    reason: "checking_connections",
    detail: "Checking the connections implement needs.",
    stage,
  });
  const detail =
    "The connection check for implement couldn't run (the broker didn't answer); it is tried again until it can.";
  d.status("queued", "queued", 3, { reason: "checking_connections", detail, stage });
  d.run.status = "queued";
  d.run.reason = "checking_connections";
  d.run.detail = detail;
  d.run.stages = rail("implement", "pending", { skipPlan: true });
  d.run.currentStage = "implement";
  spend(d, 0.09, 1);
  return finish(d);
}

/**
 * Phase 2 (P2-24): the attempt needs an MCP server nobody connected, so the run is blocked
 * `needs_connection` with `blocked.connection` naming it. Connecting it (`factory connect`) and
 * a recheck, every minute or at once when a connection changes, let the run continue.
 */
export function needsConnectionRun(now: number, log: Log): AgentRun {
  const d = draft(log, now, {
    n: "a20",
    title: "Find why checkout p99 latency doubled",
    body: "Checkout p99 went from 400 ms to 900 ms after Tuesday's deploy.",
    issue: 1075,
    cls: "bugfix",
    risk: "low",
    age: 25,
    triage: "triageReadme",
  });
  triaged(d);
  const stage = { id: "implement", attempt: 1 };
  d.status("running", "queued", 2, {
    reason: "checking_connections",
    detail: "Checking the connections implement needs.",
    stage,
  });
  const detail = `implement needs a connection to ${MISSING_CONNECTION} for bot:acme. Connect it, and the run continues.`;
  d.status("queued", "blocked", 2, {
    reason: "needs_connection",
    detail,
    stage,
    waiting: { owner: OWNER, deadline: iso(d.t0 + (2 + 7 * 24 * 60) * MIN) },
    blocked: { connection: MISSING_CONNECTION, connectionScope: "team" },
  });
  d.run.status = "blocked";
  d.run.reason = "needs_connection";
  d.run.detail = detail;
  d.run.blocked = {
    reason: "needs_connection",
    connection: MISSING_CONNECTION,
    connectionScope: "team",
  };
  d.run.waiting = waiting(OWNER, d.t0 + 2 * MIN);
  d.run.stages = rail("implement", "pending", { skipPlan: true });
  d.run.currentStage = "implement";
  spend(d, 0.09, 1);
  return finish(d);
}

/** Every Phase 2 demo run: the team demo adds them; the solo demo stays as it was. */
export function phase2Runs(now: number, log: Log): AgentRun[] {
  return [
    outcomeUnknownRun(now, log),
    checkingConnectionsRun(now, log),
    needsConnectionRun(now, log),
  ];
}

/** The effective workflows of the demo factory, as GET workflows serves them. */
export const DEMO_WORKFLOWS: WorkflowsResponse = [
  {
    name: WORKFLOW.name,
    version: WORKFLOW.version,
    digest: WORKFLOW_DIGEST,
    description: "An issue becomes a reviewed, gated pull request, merged by the bot.",
    source: { path: ".factory/workflows/dev.issue-to-pr.yaml", extends: "builtin:dev.issue-to-pr" },
    stages: [
      { id: "triage", kind: "agent", agent: "triage" },
      { id: "plan", kind: "agent", agent: "plan", when: "run.risk != 'low'" },
      { id: "plan_review", kind: "approval", approval: "plan_review", when: "run.risk != 'low'" },
      {
        id: "implement",
        kind: "agent",
        agent: "implement",
        gates: [
          "tests",
          "lint",
          "typecheck",
          "fail_to_pass",
          "diff_limits",
          "protected_paths",
          "secret_scan",
          "ai_review",
        ],
      },
      { id: "open_pr", kind: "effect", effector: "github.open_pull_request" },
      { id: "review", kind: "approval", approval: "code_review" },
      { id: "mark_ready", kind: "effect", effector: "github.mark_ready" },
      { id: "merge", kind: "effect", effector: "github.merge_pull_request" },
      { id: "verify_live", kind: "verify_live", gates: ["post_merge_ci"] },
    ],
    intake: [
      { source: "github.issue_labeled", filter: "label = factory" },
      { source: "github.issue_assigned", filter: "assignee = the factory bot" },
      { source: "web" },
    ],
  },
  {
    name: "verify.pull_request",
    version: 1,
    digest: `sha256:${"1a".repeat(32)}`,
    description: "Run the gates on an existing pull request and report the evidence card.",
    source: { path: "builtin:verify.pull_request" },
    stages: [{ id: "verify", kind: "gate", gates: ["required_checks", "tests", "ai_review"] }],
    intake: [{ source: "github.pull_request_labeled", filter: "label = factory:verify" }],
  },
];
