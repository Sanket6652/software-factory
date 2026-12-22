import type {
  AccessAction,
  DirectoryAuthentication,
  Principal,
  Role,
  RunActionRequest,
} from "@agentrail/contracts";
import type { ApprovalParties } from "../contract.ts";
import { currentChange, type RunView } from "../state.ts";
import { type DecisionContext, refuse, sameAccount, samePrincipal } from "./context.ts";

/**
 * Whether two principals are one party, for exclusions. Team mode: one person by every alias
 * they have ever had (`samePerson`, ADR-0015), so a rebinding can only add exclusions. Solo
 * mode: Phase 1's account comparison.
 */
export function sameParty(
  m: DecisionContext,
  a: Principal | undefined,
  b: Principal | undefined,
): boolean {
  if (a === undefined || b === undefined) return false;
  return m.directory ? m.directory.samePerson(a, b) : sameAccount(a, b);
}

/**
 * The factory's owner: the last-resort approver and the owner of infrastructure waits. In team
 * mode it is the directory's owner as it stands now, which the owner socket's proof names.
 */
export function ownerOf(m: DecisionContext): Principal {
  return m.directory?.authenticatedPrincipal?.({ kind: "owner_socket" }) ?? m.deps.identity.owner;
}

const ROLES: readonly Role[] = ["viewer", "requester", "approver", "maintainer", "admin"];

/** Team mode: who holds each role now, for `role:` references (`resolverInputs.roles`). */
export function rolesOf(m: DecisionContext): { roles?: Partial<Record<Role, Principal[]>> } {
  if (!m.directory) return {};
  const roles: Partial<Record<Role, Principal[]>> = {};
  for (const role of ROLES) {
    const holders = m.directory.expand(`role:${role}`);
    if (holders) roles[role] = holders;
  }
  return { roles };
}

function lastPusher(m: DecisionContext): Principal | undefined {
  return currentChange(m.s) ? m.deps.identity.agent : undefined;
}

export function contributorsOf(view: RunView): Principal[] {
  return view.contributors ?? [];
}

export function parties(m: DecisionContext): ApprovalParties & { contributors: Principal[] } {
  const pusher = lastPusher(m);
  return {
    contributors: contributorsOf(m.s),
    requester: m.s.workItem.requester,
    initiator: m.s.initiator,
    agent: m.deps.identity.agent,
    ...(pusher ? { lastPusher: pusher } : {}),
  };
}

/**
 * Who may steer a run (answer, guide, retry, cancel). Solo mode: the requester, whoever started
 * the run, or the factory's owner. Team mode (ADR-0015): `runs.act_own` for exactly the requester
 * recorded on the run, never an alias of theirs, or `runs.act_any`.
 */
function isSteerer(m: DecisionContext, actor: Principal) {
  if (m.directory)
    return (
      m.directory.can(actor, "runs.act_own", { requester: m.s.workItem.requester }) ||
      m.directory.can(actor, "runs.act_any")
    );
  return [m.s.workItem.requester, m.s.initiator, m.deps.identity.owner].some((p) =>
    samePrincipal(p, actor),
  );
}

export function requireSteerer(m: DecisionContext, actor: Principal) {
  if (!isSteerer(m, actor))
    refuse(
      "not_eligible",
      m.directory
        ? "Only the run's requester or a maintainer can do this."
        : "Only the requester, whoever started the run, or the factory's owner can do this.",
    );
}

/**
 * Waivers and resolutions: an override actor independent of the work. In team mode the override
 * actor is whoever may operate gates now (a maintainer or an admin), and independence compares
 * people by every alias they have had.
 *
 * `soloSettle`: solo mode has one person, who is often the requester too, so nobody independent
 * could ever settle the gate (#376). There an override actor may settle it with a written reason
 * even when they requested or started the run; the agent, the last pusher and anyone who took
 * control still can't. Team mode ignores it.
 */
export function requireOverride(
  m: DecisionContext,
  actor: Principal,
  { soloSettle = false }: { soloSettle?: boolean } = {},
) {
  const p = parties(m);
  const solo = soloSettle && !m.directory;
  const excluded = solo
    ? [p.agent, p.lastPusher, ...p.contributors]
    : [p.requester, p.initiator, p.agent, p.lastPusher, ...p.contributors];
  if (excluded.some((x) => sameParty(m, x, actor)))
    refuse(
      "separation_of_duties",
      "Separation of duties: a contributor, requester, initiator, agent or last pusher can't override a gate.",
    );
  if (m.directory) {
    if (!m.directory.can(actor, "gates.operate"))
      refuse("not_eligible", "You don't have override rights.");
    return;
  }
  const overriders = m.deps.identity.overrideActors ?? [m.deps.identity.owner];
  if (!overriders.some((x) => samePrincipal(x, actor)))
    refuse("not_eligible", "You don't have override rights.");
}

/** What each action needs (ADR-0015's table); any one of them is enough. */
function accessFor(
  action: RunActionRequest,
  review: boolean,
): { action: AccessAction; own?: boolean }[] {
  switch (action.kind) {
    case "decide":
      // The requester may still withdraw their own request: a rejection satisfies nothing.
      return action.decision === "reject"
        ? [{ action: "approvals.decide" }, { action: "runs.act_own", own: true }]
        : [{ action: "approvals.decide" }];
    case "guide":
      // Review guidance comes from a reviewer; any other guidance from whoever steers the run.
      if (review) return [{ action: "approvals.decide" }];
      return [{ action: "runs.act_own", own: true }, { action: "runs.act_any" }];
    case "answer":
    case "retry":
    case "cancel":
      return [{ action: "runs.act_own", own: true }, { action: "runs.act_any" }];
    case "rerun_gate":
    case "waive_gate":
    case "resolve_gate":
      return [{ action: "gates.operate" }];
    case "revert":
      return [{ action: "runs.revert" }];
  }
}

/**
 * Team mode (ADR-0015): the proof the edge authenticated must still name the actor, and the
 * actor's role must allow the action, both against the directory this command's transaction
 * read. A binding that moved or a role revoked since authentication grants nothing.
 */
export function authorize(
  m: DecisionContext,
  action: RunActionRequest,
  actor: Principal,
  proof: DirectoryAuthentication | undefined,
  review: boolean,
) {
  const directory = m.directory;
  if (!directory) return;
  const canActAs = directory.canActAs;
  if (proof === undefined || !canActAs)
    refuse("not_eligible", "This action carries no authenticated identity.");
  const run = { requester: m.s.workItem.requester };
  const allowed = accessFor(action, review).some((need) =>
    canActAs?.(proof as DirectoryAuthentication, actor, need.action, need.own ? run : undefined),
  );
  if (allowed) return;
  const now = directory.authenticatedPrincipal?.(proof as DirectoryAuthentication);
  refuse(
    "not_eligible",
    now !== undefined && !samePrincipal(now, actor)
      ? "The authenticated identity no longer names this actor."
      : "Your role doesn't allow this action on this run.",
  );
}
