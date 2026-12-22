/**
 * The run decider's identity checks in team mode (ADR-0015, P2-24): the directory's domain runs
 * in the workflow engine beside the run domain, and every action is decided against the
 * directory its own transaction read. The proof the edge authenticated must still name the actor
 * (`canActAs`); steering, overriding a gate and escalation go through `DirectoryView`. Without a
 * directory, every check is Phase 1's.
 *
 * Actions are sent as the engine's `action` command with `authenticatedBy`, the way
 * `Coordinator.act` will carry `via.authenticatedBy`.
 */
import { approvalPolicies } from "@agentrail/approvals";
import type {
  DirectoryAuthentication,
  GithubIdentity,
  Identity,
  Principal,
  Role,
  RunActionRequest,
} from "@agentrail/contracts";
import {
  type DirectorySnapshot,
  decideDirectory,
  directoryDomain,
  directoryView,
  foldDirectory,
  soloDirectory,
  type TeamCommand,
} from "@agentrail/directory";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type ApprovalPolicies,
  decideRun,
  type FactoryDocument,
  type RunCommand,
  type RunView,
  runStream,
  userActor,
  type WorkflowEngineOptions,
} from "../src/index.ts";
import { owner, requester, reviewer, type SetupOptions, setup } from "./fixture.ts";

const person = (id: string): Principal => ({ kind: "user", id });
const github = (login: string, id: number): GithubIdentity & { id: number } => ({
  kind: "github",
  login,
  id,
});

const OLIVIA = person("olivia.owner");
const PRIYA = person("priya.patel");
const DEV = person("dev.shah");
const RHEA = person("rhea.reviewer");
const MAX = person("max.maintainer");
const VIK = person("vik.viewer");
const PROOF = {
  olivia: github("olivia", 1),
  priya: github("priya", 2),
  dev: github("dev", 5),
  rhea: github("rhea", 3),
  max: github("max", 4),
  vik: github("vik", 6),
  socket: { kind: "owner_socket" },
} as const satisfies Record<string, DirectoryAuthentication>;
const SLACK: Identity = { kind: "slack", team: "TACME", user: "UPRIYA" };
const HOUR = 3_600_000;

/** How `factory up` gives the engine the directory: its domain, and a view of its row. */
const directoryOption: NonNullable<WorkflowEngineOptions["directory"]> = {
  domain: directoryDomain(),
  view: (views) =>
    views.directory ? directoryView(views.directory as DirectorySnapshot) : undefined,
  approvals: (directory) => approvalPolicies({ directory }) as ApprovalPolicies,
};

/** The review falls back to whoever holds the approver role; a slow one escalates to maintainers. */
const teamFlow: FactoryDocument = {
  file: ".factory/workflows/team.yaml",
  data: {
    apiVersion: "factory/v1beta1",
    kind: "WorkflowTemplate",
    metadata: { name: "team.fixture", version: 1 },
    extends: "dev.issue-to-pr@1",
    spec: {
      approvals: {
        review: {
          approvers: { resolver: "codeowners", fallback: "role:approver" },
          timeout: { escalate_after: "1h", escalate_to: { static: ["role:maintainer"] } },
        },
      },
    },
  },
};

async function team(options: SetupOptions = {}) {
  const t = await setup({
    ...options,
    docs: [teamFlow, ...(options.docs ?? [])],
    engine: { directory: directoryOption },
  });
  let keys = 0;
  /** A directory change, as the admin on the owner socket. */
  const admin = async (command: TeamCommand) => {
    const result = await t.engine.core.handle({
      key: `directory:${++keys}`,
      stream: "directory",
      actor: userActor(OLIVIA),
      body: { ...command, authenticatedBy: PROOF.socket } as never,
    });
    if (!result.ok) throw new Error(result.error);
  };
  await admin({ kind: "initialize", id: OLIVIA.id, github: { ...PROOF.olivia } });
  const add = (who: Principal, roles: Role[], identities: Identity[]) =>
    admin({ kind: "add_user", user: { id: who.id, roles, identities } });
  await add(PRIYA, ["requester"], [PROOF.priya, SLACK]);
  await add(DEV, ["requester"], [PROOF.dev]);
  await add(RHEA, ["approver"], [PROOF.rhea]);
  await add(MAX, ["maintainer"], [PROOF.max]);
  await add(VIK, ["viewer"], [PROOF.vik]);

  const command = (
    action: RunActionRequest,
    actor: Principal,
    proof?: DirectoryAuthentication,
  ): RunCommand => ({
    type: "action",
    action,
    actor,
    ...(proof ? { authenticatedBy: proof } : {}),
  });
  /** What the decider would say now, without recording anything. */
  const preview = async (
    runId: string,
    action: RunActionRequest,
    actor: Principal,
    proof?: DirectoryAuthentication,
  ) => {
    const decision = await t.engine.preview(runId, command(action, actor, proof), userActor(actor));
    return "refusal" in decision ? decision.refusal.code : "ok";
  };
  /** Records the action: how many events its transaction wrote (0: refused there). */
  const act = async (
    runId: string,
    action: RunActionRequest,
    actor: Principal,
    proof?: DirectoryAuthentication,
  ) => {
    const result = await t.engine.handle({
      key: `action:${++keys}`,
      stream: runStream(runId),
      actor: userActor(actor),
      body: command(action, actor, proof) as never,
    });
    if (!result.ok) throw new Error(result.error);
    return result.ids.length;
  };
  const why = async (
    runId: string,
    action: RunActionRequest,
    actor: Principal,
    proof?: DirectoryAuthentication,
  ) => {
    const decision = await t.engine.preview(runId, command(action, actor, proof), userActor(actor));
    return "refusal" in decision ? decision.refusal.message : "";
  };
  const submit = async (by: Principal = PRIYA, key = "team-1") => {
    const runId = await t.submit({ workflow: "team.fixture", requester: by, dedupeKey: key });
    await t.drain();
    return runId;
  };
  return { t, admin, preview, act, why, submit };
}

const CANCEL: RunActionRequest = { kind: "cancel" };

describe("team mode: every action's proof and role, read in the action's transaction", () => {
  it("refuses an action that carries no proof, or a proof that names someone else", async () => {
    const { preview, why, submit } = await team();
    const runId = await submit();
    expect(await preview(runId, CANCEL, PRIYA)).toBe("not_eligible");
    expect(await why(runId, CANCEL, PRIYA)).toBe("This action carries no authenticated identity.");
    expect(await preview(runId, CANCEL, PRIYA, PROOF.rhea)).toBe("not_eligible");
    expect(await why(runId, CANCEL, PRIYA, PROOF.rhea)).toBe(
      "The authenticated identity no longer names this actor.",
    );
    // An identity the directory doesn't bind proves nothing about a directory user.
    expect(await preview(runId, CANCEL, PRIYA, github("priya-lookalike", 99))).toBe("not_eligible");
    expect(await preview(runId, CANCEL, PRIYA, PROOF.priya)).toBe("ok");
  });

  it("passes Coordinator.act's via.authenticatedBy to the decider", async () => {
    const { t, submit } = await team();
    const runId = await submit();
    const without = await t.coordinator.act(runId, CANCEL, PRIYA, "no-proof", { channel: "web" });
    expect(without.ok).toBe(false);
    const other = await t.coordinator.act(runId, CANCEL, PRIYA, "other-proof", {
      channel: "web",
      authenticatedBy: PROOF.rhea,
    });
    expect(other.ok).toBe(false);
    expect((await t.view(runId)).status).not.toBe("canceled");
    const done = await t.coordinator.act(runId, CANCEL, PRIYA, "proof", {
      channel: "web",
      authenticatedBy: PROOF.priya,
    });
    expect(done.ok).toBe(true);
    expect((await t.view(runId)).status).toBe("canceled");
  });

  it("lets the requester steer their own run, a maintainer any run, and nobody else", async () => {
    const { t, preview, act, why, submit } = await team();
    const runId = await submit();
    expect(await preview(runId, CANCEL, PRIYA, PROOF.priya)).toBe("ok");
    expect(await preview(runId, CANCEL, MAX, PROOF.max)).toBe("ok");
    expect(await preview(runId, CANCEL, OLIVIA, PROOF.olivia)).toBe("ok");
    expect(await preview(runId, CANCEL, OLIVIA, PROOF.socket)).toBe("ok");
    // Another requester, an approver and a viewer have no say on Priya's run.
    for (const [who, proof] of [
      [DEV, PROOF.dev],
      [RHEA, PROOF.rhea],
      [VIK, PROOF.vik],
    ] as const) {
      expect(await preview(runId, CANCEL, who, proof)).toBe("not_eligible");
      expect(await why(runId, CANCEL, who, proof)).toBe(
        "Your role doesn't allow this action on this run.",
      );
      expect(await act(runId, CANCEL, who, proof)).toBe(0);
    }
    // Phase 1's steerers are not the directory's: the solo owner principal is nobody here, and
    // the owner socket names the directory's owner, not it.
    expect(await preview(runId, CANCEL, owner, PROOF.socket)).toBe("not_eligible");
    expect(await act(runId, CANCEL, PRIYA, PROOF.priya)).toBeGreaterThan(0);
    expect((await t.view(runId)).status).toBe("canceled");
    expect((await t.checkLog()).matches).toBe(true);
  });

  it("gives a moved identity nothing: not the old user's proof, not the new user's ownership", async () => {
    const { admin, preview, submit } = await team();
    const runId = await submit();
    // Priya, authenticated by her Slack identity.
    expect(await preview(runId, CANCEL, PRIYA, SLACK)).toBe("ok");
    // The identity moves to Dev between authentication and decision.
    await admin({ kind: "unbind_identity", id: PRIYA.id, identity: SLACK });
    await admin({ kind: "bind_identity", id: DEV.id, identity: SLACK });
    // The edge resolved Priya; the proof no longer names her.
    expect(await preview(runId, CANCEL, PRIYA, SLACK)).toBe("not_eligible");
    // It names Dev now, and Dev owns none of Priya's runs: ownership is exact, never an alias.
    expect(await preview(runId, CANCEL, DEV, SLACK)).toBe("not_eligible");
    // Priya's own, current identity still works.
    expect(await preview(runId, CANCEL, PRIYA, PROOF.priya)).toBe("ok");
  });

  it("counts a role revoked after the preview: the command's own transaction refuses it", async () => {
    const { t, admin, preview, act, submit } = await team();
    const runId = await submit();
    expect(await preview(runId, CANCEL, MAX, PROOF.max)).toBe("ok");
    await admin({ kind: "set_roles", id: MAX.id, roles: ["viewer"] });
    // The same command, decided now: nothing is recorded.
    expect(await act(runId, CANCEL, MAX, PROOF.max)).toBe(0);
    expect((await t.view(runId)).status).toBe("awaiting_approval");
    expect(await preview(runId, CANCEL, MAX, PROOF.max)).toBe("not_eligible");
    // A deactivated user holds no role either.
    await admin({ kind: "deactivate_user", id: PRIYA.id, reason: "left" });
    expect(await preview(runId, CANCEL, PRIYA, PROOF.priya)).toBe("not_eligible");
    // And a role granted takes effect at the next command.
    await admin({ kind: "set_roles", id: DEV.id, roles: ["maintainer"] });
    expect(await act(runId, CANCEL, DEV, PROOF.dev)).toBeGreaterThan(0);
  });

  it("checks each kind of action against its row of the permission table", async () => {
    const { preview, submit } = await team();
    const runId = await submit();
    const rerun: RunActionRequest = { kind: "rerun_gate" };
    const revert: RunActionRequest = { kind: "revert", reason: "It broke the nightly build." };
    const allowed = async (action: RunActionRequest, who: Principal, proof: Identity) =>
      (await preview(runId, action, who, proof)) !== "not_eligible";
    // gates.operate: maintainers and admins.
    expect(await allowed(rerun, MAX, PROOF.max)).toBe(true);
    expect(await allowed(rerun, PRIYA, PROOF.priya)).toBe(false);
    expect(await allowed(rerun, RHEA, PROOF.rhea)).toBe(false);
    // runs.revert: approvers and up, not the requester.
    expect(await allowed(revert, RHEA, PROOF.rhea)).toBe(true);
    expect(await allowed(revert, PRIYA, PROOF.priya)).toBe(false);
    // runs.act_own / runs.act_any.
    expect(await allowed({ kind: "retry" }, PRIYA, PROOF.priya)).toBe(true);
    expect(await allowed({ kind: "retry" }, RHEA, PROOF.rhea)).toBe(false);
  });
});

describe("team mode: approvals over the directory the transaction read", () => {
  it("lets a current approver decide, and the requester only withdraw", async () => {
    const { t, preview, act, submit } = await team();
    const runId = await submit();
    const v = await t.view(runId);
    const approval = Object.values(v.approvals).at(-1);
    if (!approval) throw new Error("no approval");
    // `role:approver`, resolved through the directory: everyone who may decide, never the requester.
    const eligible = approval.quorum.flatMap((q) => q.eligible ?? []).map((p) => p.id);
    expect(new Set(eligible)).toEqual(new Set([RHEA.id, MAX.id, OLIVIA.id]));
    const decide = (decision: "approve" | "reject", comment?: string): RunActionRequest => ({
      kind: "decide",
      approvalId: approval.approvalId,
      decision,
      bindsTo: approval.bindsTo,
      ...(comment ? { comment } : {}),
    });
    // The requester can't approve their own request, by role or by policy; nor can a stranger.
    expect(await preview(runId, decide("approve"), PRIYA, PROOF.priya)).toBe("not_eligible");
    expect(await preview(runId, decide("approve"), DEV, PROOF.dev)).toBe("not_eligible");
    expect(await preview(runId, decide("reject", "Not this run."), DEV, PROOF.dev)).toBe(
      "not_eligible",
    );
    // But the requester may withdraw it.
    expect(await preview(runId, decide("reject", "Not needed any more."), PRIYA, PROOF.priya)).toBe(
      "ok",
    );
    // An approver without the proof, or with a proof for another channel's identity, is refused.
    expect(await preview(runId, decide("approve"), RHEA)).toBe("not_eligible");
    expect(await preview(runId, decide("approve"), RHEA, PROOF.max)).toBe("not_eligible");
    expect(await act(runId, decide("approve"), RHEA, PROOF.rhea)).toBeGreaterThan(0);
    expect((await t.view(runId)).approvals[approval.approvalId]?.status).toBe("satisfied");
    expect((await t.checkLog()).matches).toBe(true);
  });

  it("refuses an approver whose role was revoked after the approval opened", async () => {
    const { t, admin, act, preview, submit } = await team();
    const runId = await submit();
    const approval = Object.values((await t.view(runId)).approvals).at(-1);
    if (!approval) throw new Error("no approval");
    const approve: RunActionRequest = {
      kind: "decide",
      approvalId: approval.approvalId,
      decision: "approve",
      bindsTo: approval.bindsTo,
    };
    expect(await preview(runId, approve, RHEA, PROOF.rhea)).toBe("ok");
    await admin({ kind: "set_roles", id: RHEA.id, roles: ["viewer"] });
    expect(await act(runId, approve, RHEA, PROOF.rhea)).toBe(0);
    expect((await t.view(runId)).approvals[approval.approvalId]?.status).toBe("open");
  });

  it("escalates to the people who may decide now, never to an alias of an excluded party", async () => {
    const { t, admin, submit } = await team();
    // The run was requested by Max's GitHub login, before the directory knew him by it: an
    // identity principal. His user is the same person, by the binding.
    await admin({ kind: "add_user", user: { id: "nia.maintainer", roles: ["maintainer"] } });
    await admin({ kind: "add_user", user: { id: "old.maintainer", roles: ["maintainer"] } });
    await admin({ kind: "deactivate_user", id: "old.maintainer", reason: "left" });
    const runId = await submit(person("max"), "team-escalation");
    t.clock.now += HOUR;
    await t.drain();
    const escalated = (await t.events(runId)).find((e) => e.type === "approval.escalated");
    if (!escalated) throw new Error("the approval didn't escalate");
    const to = (escalated.payload as { to: Principal[] }).to.map((p) => p.id);
    expect(new Set(to)).toEqual(new Set([OLIVIA.id, "nia.maintainer"]));
    expect((await t.checkLog()).matches).toBe(true);
  });
});

describe("team mode: overriding a gate", () => {
  const big = { outcome: "failed", gate: "diff_limits", fingerprint: "diff_limits:big" } as const;

  it("needs gates.operate and independence from the work, by every alias", async () => {
    const { t, preview, act, why, submit } = await team({ gates: [big, big, "satisfied"] });
    // Requested by Max's GitHub login (an identity principal bound to his user).
    const runId = await submit(person("max"), "team-waive");
    const v = await t.view(runId);
    expect(v.current).toMatchObject({ kind: "blocked", reason: "gate_failed" });
    const waive: RunActionRequest = {
      kind: "waive_gate",
      gate: "diff_limits",
      artifactHash: v.artifacts.change?.hash as string,
      reason: "A generated lockfile; reviewed by hand.",
    };
    // No gates.operate: a requester, an approver.
    expect(await preview(runId, waive, PRIYA, PROOF.priya)).toBe("not_eligible");
    expect(await preview(runId, waive, RHEA, PROOF.rhea)).toBe("not_eligible");
    // Max operates gates, but he is the requester under another name.
    expect(await preview(runId, waive, MAX, PROOF.max)).toBe("separation_of_duties");
    // Phase 1's override actor (the solo owner) is nobody in the directory.
    expect(await preview(runId, waive, owner, PROOF.socket)).toBe("not_eligible");
    expect(await why(runId, waive, owner, PROOF.socket)).toBe(
      "The authenticated identity no longer names this actor.",
    );
    expect(await act(runId, waive, OLIVIA, PROOF.olivia)).toBeGreaterThan(0);
    expect((await t.events(runId)).some((e) => e.type === "gate.waived")).toBe(true);
    expect((await t.checkLog()).matches).toBe(true);
  });

  it("keeps independence for an inconclusive soft gate, unlike solo mode (#376)", async () => {
    const { t, preview, act, submit } = await team({
      gates: [{ outcome: "inconclusive", gate: "fail_to_pass" }],
    });
    const runId = await submit(MAX, "team-resolve");
    const v = await t.view(runId);
    expect(v.current.kind).toBe("inconclusive");
    const resolve: RunActionRequest = {
      kind: "resolve_gate",
      gate: "fail_to_pass",
      artifactHash: v.artifacts.change?.hash as string,
      pass: true,
      reason: "Docs-only change; no test can fail before it.",
    };
    // Max operates gates, but requested this run.
    expect(await preview(runId, resolve, MAX, PROOF.max)).toBe("separation_of_duties");
    expect(await preview(runId, resolve, RHEA, PROOF.rhea)).toBe("not_eligible");
    expect(await act(runId, resolve, OLIVIA, PROOF.olivia)).toBeGreaterThan(0);
    expect((await t.events(runId)).some((e) => e.type === "gate.inconclusive_resolved")).toBe(true);
    expect((await t.checkLog()).matches).toBe(true);
  });
});

describe("solo mode is Phase 1's", () => {
  it("keeps every check as it was while the engine has a directory domain and no directory", async () => {
    const t = await setup({ engine: { directory: directoryOption } });
    const runId = await t.submit();
    await t.drain();
    // No proof anywhere: the requester, the initiator and the owner steer; nobody else does.
    expect(await t.act(runId, { kind: "cancel" }, reviewer)).toMatchObject({
      ok: false,
      error: { code: "not_eligible" },
    });
    expect((await t.decide(runId, "approve", reviewer)).ok).toBe(true);
    await t.drain();
    expect((await t.view(runId)).status).toBe("succeeded");
    expect((await t.checkLog()).matches).toBe(true);
  });

  it("records the same events with a solo view as with none", async () => {
    const shape = async (options: SetupOptions) => {
      const t = await setup(options);
      const runId = await t.submit();
      await t.drain();
      expect((await t.act(runId, { kind: "cancel" }, requester)).ok).toBe(true);
      return (await t.events(runId)).map((e) => [e.type, e.actor, e.payload]);
    };
    const solo = await shape({
      engine: {
        directory: { domain: directoryDomain(), view: () => soloDirectory(owner) },
      },
    });
    expect(solo).toEqual(await shape({}));
  });
});

describe("team mode: the decider agrees with the directory, whatever its history", () => {
  const ROLES: Role[] = ["viewer", "requester", "approver", "maintainer", "admin"];
  const ids = ["ana.one", "ben.two", "cy.three", "di.four"];
  const identityOf = (i: number): Identity => github(`login${i}`, 100 + i);

  function directory(roles: Role[][], active: boolean[], moved: number | undefined) {
    const fold = (s: DirectorySnapshot | null, c: TeamCommand) => {
      const d = decideDirectory(s, c);
      if (!d.ok) throw new Error(d.error);
      let next = s;
      for (const fact of d.facts) next = foldDirectory(next, fact, "2026-11-25T00:00:00Z");
      return next as DirectorySnapshot;
    };
    let s = fold(null, { kind: "initialize", id: "root.admin", github: { ...github("root", 1) } });
    ids.forEach((id, i) => {
      s = fold(s, {
        kind: "add_user",
        user: { id, roles: roles[i] ?? [], identities: [identityOf(i)] },
      });
      if (active[i] === false) s = fold(s, { kind: "deactivate_user", id, reason: "left" });
    });
    // One identity may have moved to the next user: bindings as they were don't grant.
    if (moved !== undefined) {
      const to = ids[(moved + 1) % ids.length] as string;
      s = fold(s, {
        kind: "unbind_identity",
        id: ids[moved] as string,
        identity: identityOf(moved),
      });
      s = fold(s, {
        kind: "set_roles",
        id: to,
        roles: (roles[(moved + 1) % ids.length] ?? []).filter(
          (r) => r === "viewer" || r === "requester",
        ),
      });
      s = fold(s, { kind: "bind_identity", id: to, identity: identityOf(moved) });
    }
    return s;
  }

  it("allows a steering action exactly when canActAs allows runs.act_own or runs.act_any", async () => {
    const t = await setup();
    const runId = await t.submit();
    await t.drain();
    const base = await t.engine.prepare(runId);
    if (!base) throw new Error("no run");
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.uniqueArray(fc.constantFrom(...ROLES), { maxLength: 3 }), {
          minLength: ids.length,
          maxLength: ids.length,
        }),
        fc.array(fc.boolean(), { minLength: ids.length, maxLength: ids.length }),
        fc.option(fc.nat({ max: ids.length - 1 }), { nil: undefined }),
        fc.nat({ max: ids.length - 1 }),
        fc.nat({ max: ids.length - 1 }),
        fc.nat({ max: ids.length - 1 }),
        fc.constantFrom<RunActionRequest>(
          { kind: "cancel" },
          { kind: "retry" },
          { kind: "answer", questionId: "q", text: "yes" },
          { kind: "guide", message: "Try the other parser." },
        ),
        async (roles, active, moved, requesterAt, actorAt, proofAt, action) => {
          const view = directoryView(directory(roles, active, moved));
          const run: RunView = {
            ...structuredClone(base),
            workItem: { ...base.workItem, requester: person(ids[requesterAt] as string) },
          };
          const actor = person(ids[actorAt] as string);
          const proof = identityOf(proofAt);
          const decision = decideRun(
            { type: "action", action, actor, authenticatedBy: proof },
            run,
            runStream(runId),
            userActor(actor),
            t.clock.now,
            t.engine.deps,
            view,
          );
          const refusedForIdentity =
            "refusal" in decision &&
            decision.refusal.code === "not_eligible" &&
            /authenticated identity|role doesn't allow/.test(decision.refusal.message);
          const may =
            view.canActAs(proof, actor, "runs.act_own", { requester: run.workItem.requester }) ||
            view.canActAs(proof, actor, "runs.act_any");
          expect(!refusedForIdentity).toBe(may);
          // Never through an alias: whoever the proof names must be the actor, exactly.
          if (!refusedForIdentity) expect(view.authenticatedPrincipal(proof)).toEqual(actor);
        },
      ),
      { numRuns: 300 },
    );
  });
});
