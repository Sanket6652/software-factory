/**
 * `--local` mode for workflows other than `dev.issue-to-pr` (#377): CODEOWNERS approvals go to
 * the local owner, and the GitHub effectors a workflow may name are all installed.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Coordinator,
  compileFactory,
  type EffectRequest,
  readFactoryDir,
  revertKeyOf,
} from "@agentrail/workflow";
import { describe, expect, it, vi } from "vitest";
import { agentLoader, EFFECTOR_SHAPES } from "../src/up-agents.ts";
import { inputGate, routed } from "../src/up-agents-input.ts";
import { localFactory, wireLocalEffectors } from "../src/up-local-agents.ts";
import { LOCAL_REPO } from "../src/up-local-git.ts";

const OWNER = { kind: "user", id: "local-owner" } as const;

const FACTORY = `apiVersion: factory/v1beta1
kind: Factory
metadata: { name: acme }
spec:
  pools:
    dev: { providers: [{ type: local, isolation: direct }] }
  routing: [{ default: dev }]
  defaults: { runner: default, harness: claude-code }
`;
const RUNNER = `apiVersion: factory/v1beta1
kind: Runner
metadata: { name: default }
spec:
  verify_commands: { test: "true" }
`;

const CUSTOM = `apiVersion: factory/v1beta1
kind: WorkflowTemplate
metadata: { name: acme.custom, version: 1 }
spec:
  artifacts: { change: { type: git/change } }
  approvals:
    owners:
      approvers: { resolver: codeowners }
      count: 2
      exclude: [requester, run_initiator, agent, last_pusher]
      binds_to: change
    lead:
      approvers: { static: ["user:lead"] }
      binds_to: change
    council:
      quorum: [{ name: owners, approvers: { resolver: codeowners }, count: 2 }]
      binds_to: change
  stages:
    - { id: implement, kind: agent, outputs: [change] }
    - { id: review, kind: approval, policy: owners }
    - { id: signoff, kind: approval, policy: lead }
    - { id: council_vote, kind: approval, policy: council }
`;

async function compiled(workflow: string) {
  const dir = await mkdtemp(join(tmpdir(), "sf-local-agents-"));
  try {
    await mkdir(join(dir, "workflows"));
    await mkdir(join(dir, "runners"));
    await writeFile(join(dir, "factory.yaml"), FACTORY);
    await writeFile(join(dir, "runners", "default.yaml"), RUNNER);
    await writeFile(join(dir, "workflows", "custom.yaml"), workflow);
    const docs = readFactoryDir(dir);
    if (!docs.ok) throw new Error(JSON.stringify(docs.error));
    const result = await compileFactory(docs.value, {
      loadAgent: agentLoader(dir),
      effectors: EFFECTOR_SHAPES.map((e) => e.name),
    });
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    return result.value;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("localFactory", () => {
  it("gives any workflow's CODEOWNERS approval to the local owner", async () => {
    const local = localFactory(await compiled(CUSTOM), OWNER);
    const workflow = local.get("acme.custom");
    const expected = {
      approvers: { static: ["user:local-owner"] },
      exclude: ["agent", "last_pusher"],
      count: 1,
    };
    expect(workflow?.approvals.owners).toMatchObject(expected);
    expect(workflow?.definition.spec.approvals?.owners).toMatchObject(expected);
  });

  it("leaves a quorum policy as it is", async () => {
    const local = localFactory(await compiled(CUSTOM), OWNER);
    expect(local.get("acme.custom")?.approvals.council).toMatchObject({
      quorum: [{ name: "owners", approvers: { resolver: "codeowners" }, count: 2 }],
    });
  });

  it("leaves the compiled factory it was given unchanged", async () => {
    const factory = await compiled(CUSTOM);
    const before = structuredClone(factory.get("acme.custom")?.approvals);
    localFactory(factory, OWNER);
    expect(factory.get("acme.custom")?.approvals).toEqual(before);
  });

  it("leaves an approval with named approvers as it is", async () => {
    const local = localFactory(await compiled(CUSTOM), OWNER);
    expect(local.get("acme.custom")?.approvals.lead?.approvers).toEqual({ static: ["user:lead"] });
  });
});

describe("wireLocalEffectors", () => {
  const local = {} as Parameters<typeof wireLocalEffectors>[0];

  const request = (effect: string, params: Record<string, unknown>) =>
    ({
      runId: "r_1",
      stage: { id: "step", attempt: 1 },
      idempotencyKey: "r_1:step",
      effect,
      workItem: {
        id: "w_1",
        title: "Fix bug",
        source: { type: "api", externalId: "1" },
        requester: OWNER,
        domain: "software",
        repo: LOCAL_REPO,
        createdAt: "2026-12-22T00:00:00Z",
      },
      params,
    }) as unknown as EffectRequest;

  it("installs every GitHub effector a workflow compiles against", () => {
    const installed = wireLocalEffectors(local).effectors;
    for (const shape of EFFECTOR_SHAPES.filter((e) => e.name.startsWith("github."))) {
      // A local stub never reaches a forge, so a redelivery is harmless: `idempotent`.
      expect(installed.find((e) => e.name === shape.name)).toMatchObject({
        requiresApproval: shape.requiresApproval,
      });
    }
    for (const name of ["github.comment", "github.revert"])
      expect(installed.find((e) => e.name === name)?.guarantee).toBe("idempotent");
  });

  it("records a comment locally, without a forge", async () => {
    const comment = wireLocalEffectors(local).effectors.find((e) => e.name === "github.comment");
    const result = await comment?.apply(
      request("github.comment", { body: "Started" }),
      new AbortController().signal,
    );
    expect(result).toEqual({ ok: true, result: { local: true } });
  });

  it("records a workflow stage named revert, whose key is the Revert action's", async () => {
    // effects.ts keys an effect stage `${runId}:${stage.id}:${attempt}:${effector}`.
    const revert = wireLocalEffectors(local).effectors.find((e) => e.name === "github.revert");
    const result = await revert?.apply(
      {
        ...request("github.revert", { reason: "the change broke the build" }),
        stage: { id: "revert", attempt: 1 },
        idempotencyKey: revertKeyOf("r_1"),
      },
      new AbortController().signal,
    );
    expect(result).toEqual({ ok: true, result: { local: true, reverted: false } });
  });

  it("records a workflow's revert stage locally and says nothing was reverted", async () => {
    const revert = wireLocalEffectors(local).effectors.find((e) => e.name === "github.revert");
    const result = await revert?.apply(
      request("github.revert", { reason: "the change broke the build" }),
      new AbortController().signal,
    );
    expect(result).toEqual({ ok: true, result: { local: true, reverted: false } });
  });
});

describe("routed, in local mode", () => {
  const revert = { kind: "revert", reason: "the change broke the build" } as const;
  function coordinator() {
    const act = vi.fn(async () => ({ ok: true as const, value: undefined }));
    return { act, coordinator: { act } as unknown as Coordinator };
  }
  const engine = { view: async () => ({}) } as unknown as Parameters<typeof routed>[1];
  function open() {
    const gate = inputGate();
    gate.open();
    return gate;
  }

  it("refuses the Revert action before the coordinator accepts it", async () => {
    const { act, coordinator: c } = coordinator();
    const result = await routed(c, engine, open(), LOCAL_REPO).act("r_1", revert, OWNER, "k");
    expect(result).toMatchObject({ ok: false, error: { code: "not_applicable" } });
    expect(act).not.toHaveBeenCalled();
  });

  it("passes the Revert action on when the factory has a forge", async () => {
    const { act, coordinator: c } = coordinator();
    const result = await routed(c, engine, open()).act("r_1", revert, OWNER, "k");
    expect(result).toEqual({ ok: true, value: undefined });
    expect(act).toHaveBeenCalledTimes(1);
  });
});
