/**
 * Who the viewer is and what they may do (ADR-0015), and the node that answered (ADR-0013), as the
 * screens need them: which buttons to show, and why one isn't there.
 *
 * Solo mode is Phase 1 exactly: the server sends no `can`, the viewer may do everything this
 * client can, and nothing here changes a single capability (`narrow` returns the same object).
 * In team mode `MeResponse.can` lists the viewer's permitted actions, with role implications
 * expanded; a server that sends roles without `can` is expanded here with ADR-0015's table. A read
 * replica takes no action from anyone (403 `read_only_replica`): every action goes to the
 * coordinator.
 *
 * The server checks every request again; this only keeps people from pressing a button that can
 * only be refused. Pure: no I/O.
 */
import type {
  AccessAction,
  AccessError,
  AccessRefusal,
  AuthChannel,
  Identity,
  MeResponse,
  NodeView,
  Role,
} from "@agentrail/contracts";
import type { Capabilities, RunAction } from "../data/client.ts";

export type Viewer = {
  mode: "solo" | "team";
  /** The viewer's principal id: a run's recorded requester is compared with it exactly. */
  id: string;
  /** The roles granted, not expanded. Empty in solo mode when the server didn't say. */
  roles: readonly Role[];
  /** What the viewer may do. Undefined in solo mode: everything. */
  can?: ReadonlySet<AccessAction>;
  via?: AuthChannel;
  identity?: Identity;
};

export const ROLES: readonly Role[] = ["admin", "maintainer", "approver", "requester", "viewer"];

/** Roles imply others: admin ⇒ maintainer ⇒ approver and requester ⇒ viewer (ADR-0015). */
const IMPLIES: Record<Role, readonly Role[]> = {
  admin: ["maintainer"],
  maintainer: ["approver", "requester"],
  approver: ["viewer"],
  requester: ["viewer"],
  viewer: [],
};

/** Each role's own actions; implied roles add theirs (ADR-0015's table). */
const GRANTS: Record<Role, readonly AccessAction[]> = {
  viewer: ["read"],
  requester: ["work_items.create", "runs.act_own"],
  approver: ["approvals.decide", "runs.revert"],
  maintainer: ["read_restricted", "runs.act_any", "gates.operate", "workflows.propose"],
  admin: ["directory.manage", "team_policy.manage", "connections.manage", "nodes.manage"],
};

/** Every role a set of granted roles amounts to. */
export function expandRoles(roles: readonly Role[]): Set<Role> {
  const out = new Set<Role>();
  const visit = (r: Role) => {
    if (out.has(r)) return;
    out.add(r);
    for (const i of IMPLIES[r] ?? []) visit(i);
  };
  for (const r of roles) visit(r);
  return out;
}

/** What a set of granted roles may do, with implications expanded. */
export function actionsOf(roles: readonly Role[]): Set<AccessAction> {
  const out = new Set<AccessAction>();
  for (const r of expandRoles(roles)) for (const a of GRANTS[r] ?? []) out.add(a);
  return out;
}

/** The viewer `GET me` describes. A bare `Principal` (a solo or Phase 1 server) is solo. */
export function viewerOf(me: MeResponse): Viewer {
  const team = me.mode === "team";
  const out: Viewer = { mode: team ? "team" : "solo", id: me.id, roles: me.roles ?? [] };
  if (team) out.can = new Set(Array.isArray(me.can) ? me.can : actionsOf(me.roles ?? []));
  if (me.via) out.via = me.via;
  if (me.identity) out.identity = me.identity;
  return out;
}

export const soloViewer = (id: string): Viewer => ({ mode: "solo", id, roles: [] });

/** The node is a read replica: every action goes to the coordinator. */
export const isReplica = (node: NodeView | undefined): boolean => node?.role === "replica";

export const may = (viewer: Viewer, action: AccessAction): boolean =>
  viewer.can === undefined || viewer.can.has(action);

/** Actions on a run that its requester may take on their own run (`runs.act_own`). */
const STEER: ReadonlySet<RunAction["kind"]> = new Set<RunAction["kind"]>([
  "answer",
  "guide",
  "retry",
  "cancel",
  "take_over",
  "pause",
  "resume",
]);

/**
 * What a run action needs (ADR-0015's route table). `runs.act_own` stands for "own run, or
 * `runs.act_any` for anyone's"; `mayAct` decides which applies.
 */
export function needOf(kind: RunAction["kind"]): AccessAction {
  if (STEER.has(kind)) return "runs.act_own";
  switch (kind) {
    case "rerun_gate":
    case "waive":
    case "resolve_gate":
      return "gates.operate";
    case "revert":
      return "runs.revert";
    case "connect":
      return "connections.manage";
    default:
      return "runs.act_any";
  }
}

/**
 * May the viewer take this action on a run? `requesterId` is the run's recorded requester;
 * `undefined` asks about runs in general (bulk actions), where a requester's own runs count.
 */
export function mayAct(
  viewer: Viewer,
  kind: RunAction["kind"],
  requesterId?: string | undefined,
): boolean {
  if (viewer.can === undefined) return true;
  const need = needOf(kind);
  if (need !== "runs.act_own") return viewer.can.has(need);
  if (viewer.can.has("runs.act_any")) return true;
  if (!viewer.can.has("runs.act_own")) return false;
  return requesterId === undefined || requesterId === viewer.id;
}

/**
 * The client's capabilities as this viewer, on this node, may use them for one run (or runs in
 * general). Solo on a solo node: the same object, so nothing changes.
 */
export function narrow(
  caps: Capabilities,
  viewer: Viewer,
  node: NodeView | undefined,
  requesterId?: string,
): Capabilities {
  if (isReplica(node)) {
    const text = replicaText(node);
    return {
      ...caps,
      decide: false,
      bulkApprove: false,
      actions: new Set<RunAction["kind"]>(),
      why: { decide: text, act: text },
    };
  }
  if (viewer.can === undefined) return caps;
  const own = requesterId === undefined || requesterId === viewer.id;
  const decide = may(viewer, "approvals.decide");
  const actions = new Set([...caps.actions].filter((k) => mayAct(viewer, k, requesterId)));
  const why: NonNullable<Capabilities["why"]> = {};
  if (caps.decide && !decide) why.decide = roleNeeded("approvals.decide");
  if (actions.size < caps.actions.size)
    why.act =
      may(viewer, "runs.act_own") && !own
        ? REFUSAL.not_own_run
        : "Your role doesn't allow acting on runs: it needs requester (your own runs) or maintainer";
  return {
    ...caps,
    // A requester may still withdraw their own request (reject, with a reason)
    decide: caps.decide && (decide || (own && may(viewer, "runs.act_own"))),
    bulkApprove: caps.bulkApprove && decide,
    actions,
    ...(why.decide || why.act ? { why } : {}),
  };
}

/** Why a replica takes no action, naming the coordinator when it is known. */
export function replicaText(node: NodeView | undefined): string {
  const at = node?.coordinatorUrl ?? node?.coordinator;
  return at
    ? `This is a read-only replica: act on the coordinator (${at})`
    : "This is a read-only replica: act on the coordinator";
}

/** May the viewer start work (the New work item form)? */
export const mayCreateWork = (viewer: Viewer, node: NodeView | undefined): boolean =>
  !isReplica(node) && may(viewer, "work_items.create");

/** May the viewer see the node list (`GET nodes`: maintainers)? */
export const maySeeNodes = (viewer: Viewer): boolean =>
  viewer.mode === "team" && may(viewer, "runs.act_any");

/** May the viewer see who is bound to which identity (`GET users`, `view: "full"`)? */
export const maySeeIdentities = (viewer: Viewer): boolean =>
  viewer.mode === "team" && may(viewer, "read_restricted");

/** Why a role can't do something, in a person's words. */
export function roleNeeded(action: AccessAction): string {
  switch (action) {
    case "approvals.decide":
      return "Deciding approvals needs the approver role";
    case "runs.act_own":
    case "runs.act_any":
      return "Acting on someone else's run needs the maintainer role";
    case "gates.operate":
      return "Operating gates needs the maintainer role";
    case "runs.revert":
      return "Reverting needs the approver role";
    case "work_items.create":
      return "Starting work needs the requester role";
    case "read_restricted":
      return "Identities are shown to maintainers and admins";
    default:
      return "Your role doesn't allow this";
  }
}

const REFUSAL: Record<AccessRefusal, string> = {
  unauthenticated: "You aren't signed in to this factory",
  role_required: "Your role doesn't allow this",
  not_own_run: "This is someone else's run: acting on it needs the maintainer role",
  restricted: "This is restricted to maintainers and admins",
  read_only_replica: "This is a read-only replica: act on the coordinator",
  not_a_person: "Requests from a worker node can't act for a person",
  not_coordinator: "This coordinator cannot accept writes.",
  replica_syncing: "This replica is still copying history from the coordinator",
  flow_unavailable: "Signing in here works only on the coordinator's machine: use a code instead",
};

export const ACCESS_REFUSALS: ReadonlySet<string> = new Set(Object.keys(REFUSAL));

export const isAccessError = (v: unknown): v is AccessError =>
  typeof v === "object" &&
  v !== null &&
  (v as { ok?: unknown }).ok === false &&
  ACCESS_REFUSALS.has(String((v as { code?: unknown }).code));

/** An access refusal (401, 403, 503) as a sentence, naming where to go when the server said. */
export function accessMessage(e: AccessError): string {
  let text = REFUSAL[e.code] ?? e.error;
  if (e.code === "role_required" && e.needs && e.needs.length > 0)
    text = `${text}: it needs ${e.needs.join(" or ")}`;
  const at = e.coordinator?.url ?? e.coordinator?.node;
  if (at && (e.code === "read_only_replica" || e.code === "replica_syncing"))
    text = `${text} (${at})`;
  return text;
}

/* ------------------------------------------------------------------ the replica banner */

export type ReplicaBanner = {
  /** "copying": the baseline isn't held yet, so anything shown could be partial */
  state: "copying" | "fresh" | "stale";
  headline: string;
  detail: string;
  coordinator?: { node?: string; url?: string };
};

/** A replica is stale once its last page from the coordinator is this old. */
export const STALE_AFTER_MS = 60_000;

const ago = (ms: number): string => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
};

/**
 * What the replica banner says (ADR-0013): how stale this copy is, and "still copying history"
 * until it holds the coordinator's baseline. Undefined on anything but a replica.
 */
export function replicaBanner(node: NodeView | undefined, now: number): ReplicaBanner | undefined {
  if (node?.role !== "replica") return undefined;
  const coordinator =
    node.coordinator || node.coordinatorUrl
      ? {
          ...(node.coordinator ? { node: node.coordinator } : {}),
          ...(node.coordinatorUrl ? { url: node.coordinatorUrl } : {}),
        }
      : undefined;
  const base = coordinator ? { coordinator } : {};
  if (node.baseline === "copying")
    return {
      state: "copying",
      headline: "Still copying history from the coordinator",
      detail:
        "This replica doesn't hold the whole history yet, so what it shows could be partial. Read from the coordinator meanwhile.",
      ...base,
    };
  const synced = node.syncedAt ? Date.parse(node.syncedAt) : Number.NaN;
  const lag = node.lagCommits ?? 0;
  const age = Number.isFinite(synced) ? now - synced : undefined;
  const stale = age === undefined || age > STALE_AFTER_MS || lag > 0;
  const parts = [
    // A whole copy with no kept time (made before replicas kept one, or its first write failed)
    // has synced, just not when we can say: never "never synced" for it (P2-R2e E4).
    age !== undefined
      ? `synced ${ago(age)}`
      : node.baseline === "complete"
        ? "last sync time unknown"
        : "never synced",
    lag > 0 ? `${lag} ${lag === 1 ? "commit" : "commits"} behind` : undefined,
  ].filter((p): p is string => p !== undefined);
  return {
    state: stale ? "stale" : "fresh",
    headline: stale ? "Read-only replica, behind the coordinator" : "Read-only replica",
    detail: `${parts.join(" · ")}. Actions go to the coordinator.`,
    ...base,
  };
}

/**
 * Why the viewer can't settle this inconclusive gate on a run they requested, or undefined when
 * they may (#376). Solo mode has one person, so its owner may settle a soft_mandatory gate on
 * their own run; team mode and hard gates keep separation of duties. The server decides.
 */
export function selfResolveRefusal(
  viewer: Viewer,
  enforcement: string,
  requesterId: string | undefined,
): string | undefined {
  if (viewer.id !== requesterId) return undefined;
  if (viewer.mode === "solo" && enforcement === "soft_mandatory") return undefined;
  return "The requester can't settle a gate on their own run";
}
