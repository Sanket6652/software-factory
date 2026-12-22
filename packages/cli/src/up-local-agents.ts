import type { GateRef, Principal, Stage } from "@agentrail/contracts";
import { createWorkIntake, type WorkIntakePollOptions } from "@agentrail/intake";
import {
  type CompiledFactory,
  type CompiledWorkflow,
  configDigestOf,
  digestOf,
  type Effector,
  type EffectResult,
  LIVE_GATE_KINDS,
  revertKeyOf,
} from "@agentrail/workflow";
import type { BotIdentity } from "./up-github.ts";
import { LOCAL_REPO, type openLocalGit } from "./up-local-git.ts";

export const LOCAL_BOT: BotIdentity = {
  login: "factory-local[bot]",
  principal: { kind: "bot", id: "factory-local[bot]", displayName: "Local Factory" },
  git: { name: "Local Factory", email: "factory@localhost" },
};

export function localFactory(factory: CompiledFactory, owner: Principal): CompiledFactory {
  function offline(w: CompiledWorkflow): CompiledWorkflow {
    const definition = structuredClone(w.definition);
    const approvals = structuredClone(w.approvals);
    const isOffline = (name: GateRef) => !LIVE_GATE_KINDS.includes(w.gates[name]?.kind ?? "");
    function offlineStage(stage: Stage) {
      if (stage.kind === "verify_live") stage.when = "false";
      else if (stage.kind === "agent" || stage.kind === "gate" || stage.kind === "fanout") {
        if (stage.gates) stage.gates = stage.gates.filter(isOffline);
        if (stage.kind === "gate" && stage.gates.length === 0) stage.when = "false";
        if (stage.kind === "fanout") {
          if (stage.integrate?.gates)
            stage.integrate.gates = stage.integrate.gates.filter(isOffline);
        }
      } else if (stage.kind === "effect" && stage.preconditions)
        stage.preconditions = stage.preconditions.filter(isOffline);
      else if (stage.kind === "loop") stage.body.forEach(offlineStage);
    }
    definition.spec.stages.forEach(offlineStage);
    // Only the local owner can review through this server. A CODEOWNERS policy otherwise points
    // to forge identities, or may exclude the owner as the requester, in any workflow (#377).
    for (const [name, policy] of Object.entries(approvals)) {
      if (policy.approvers?.resolver !== "codeowners" || policy.quorum) continue;
      policy.approvers = { static: [`user:${owner.id}`] };
      policy.exclude = ["agent", "last_pusher"];
      policy.count = 1;
      if (definition.spec.approvals?.[name]) definition.spec.approvals[name] = policy;
    }
    // The local workflow always waits for a human to approve a change.
    if (definition.spec.autonomy) definition.spec.autonomy.mode = "approve";
    const { configDigest: _digest, ...config } = {
      ...w,
      approvals,
      definition,
      pin: { ...w.pin, digest: digestOf(definition) },
    };
    return { ...config, configDigest: configDigestOf(config) };
  }
  const workflows = factory.workflows.map(offline);
  return {
    ...factory,
    workflows,
    intake: factory.intake.filter((item) => !item.type.startsWith("github.")),
    get(name, version) {
      const match = factory.get(name, version);
      return (
        match &&
        workflows.find(
          (workflow) =>
            workflow.pin.name === match.pin.name && workflow.pin.version === match.pin.version,
        )
      );
    },
  };
}

/** `--local` has no GitHub, but its schedules still fire (#377). Without an issue source the
 * intake reads nothing from a forge, and has no rejection to reply to. */
export function localIntake(
  options: Omit<WorkIntakePollOptions, "host" | "baseUrl" | "tokenProvider" | "notifyRejected">,
) {
  return createWorkIntake({
    ...options,
    host: "local",
    baseUrl: "https://github.invalid",
    tokenProvider: {
      readOnly: true,
      getToken: async () => ({
        ok: false,
        error: { status: 0, message: "--local has no GitHub connection" },
      }),
    },
  });
}

export function wireLocalEffectors(local: Awaited<ReturnType<typeof openLocalGit>>) {
  const error = (code: string, message: string): EffectResult => ({
    ok: false,
    error: { code, message },
    retryable: false,
  });
  const effectors: Effector[] = ["open_pull_request", "mark_ready", "merge_pull_request"].map(
    (name) => {
      const publish = name === "merge_pull_request";
      return {
        name: `github.${name}`,
        requiresApproval: publish,
        guarantee: "idempotent",
        async apply(request, signal) {
          const change = request.change;
          if (
            change?.git.repo !== LOCAL_REPO ||
            !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(change.git.headSha)
          )
            return error(
              "invalid_local_change",
              "the effect needs a commit in this local checkout",
            );
          const { headSha, baseSha } = change.git;
          const result = { headSha, baseSha, ref: change.git.ref, local: true };
          if (!publish) return { ok: true, result };
          if (
            !request.approval?.bindsTo.some(
              (binding) => binding.hash === change.hash && binding.name === change.name,
            )
          )
            return error(
              "approval_required",
              "publish requires an approval of the exact local change",
            );
          try {
            const branch = await local.publish(request.runId, headSha, signal);
            return { ok: true, result: { ...result, branch } };
          } catch {
            return error(
              "local_publish_failed",
              `could not create factory/approved/${request.runId} at ${headSha}`,
            );
          }
        },
      };
    },
  );
  // A comment or a revert has no forge to reach: each is recorded in the run, and a revert says
  // nothing was reverted (the approved branch stays; the owner deletes it if they want to).
  for (const [name, result] of [
    ["comment", { local: true }],
    ["revert", { local: true, reverted: false }],
  ] as const)
    effectors.push({
      name: `github.${name}`,
      requiresApproval: false,
      guarantee: "idempotent",
      async apply(request) {
        // A merged run's Revert action promises a revert pull request, which no forge opens here.
        if (request.idempotencyKey === revertKeyOf(request.runId))
          return error(
            "local_revert_unsupported",
            `--local can't open a revert pull request; delete factory/approved/${request.runId} to undo the local merge`,
          );
        return { ok: true, result: { ...result } };
      },
    });
  return { effectors, checks: undefined, setBaseUrl: () => {} };
}
