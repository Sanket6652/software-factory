import type { FactorySpec } from "@agentrail/contracts";
import type { Change } from "@agentrail/gates";
import { describe, expect, it } from "vitest";
import {
  type CelEvaluator,
  type FactoryConfig,
  loginGlob,
  matchPullRequest,
  resolveVerifyPlan,
} from "../src/index.ts";
import { cel } from "./support.ts";

const change = (over: Partial<Change> = {}): Change => ({
  artifactHash: `sha256:${"a".repeat(64)}`,
  repo: { slug: "acme/widgets", url: "/tmp/none" },
  base: { ref: "main", sha: "b".repeat(40) },
  head: { ref: "topic", sha: "c".repeat(40) },
  files: [],
  author: { login: "octo-dev", kind: "user" },
  labels: [],
  ...over,
});

const factory = (sources: unknown[], admission?: unknown): FactorySpec =>
  ({
    pools: { laptop: { providers: [{ type: "docker", isolation: "container" }] } },
    routing: [{ default: "laptop" }],
    intake: { sources, ...(admission ? { admission } : {}) },
  }) as FactorySpec;

const source = (over: Record<string, unknown> = {}) => ({
  id: "verify_prs",
  type: "github.pull_request",
  workflow: "verify.pull-request",
  ...over,
});

describe("matchPullRequest", () => {
  it("matches on any listed label, whatever its case", () => {
    const f = factory([source({ filter: { labels: ["factory:verify", "agent"] } })]);
    expect(matchPullRequest(f, change({ labels: ["Factory:Verify"] }))).toMatchObject({
      matched: true,
      because: 'label "factory:verify"',
    });
    expect(matchPullRequest(f, change({ labels: ["other"] }))).toMatchObject({
      matched: false,
      reason: "no_matching_source",
    });
  });

  it("matches on any author glob, and treats [bot] literally", () => {
    const f = factory([
      source({
        filter: { authors: ["copilot-swe-agent[bot]", "claude*"] },
        admission: { ignore_bots: false },
      }),
    ]);
    const bot = (login: string) => change({ author: { login, kind: "bot" } });
    expect(matchPullRequest(f, bot("copilot-swe-agent[bot]")).matched).toBe(true);
    expect(matchPullRequest(f, bot("Claude[bot]")).matched).toBe(true);
    expect(matchPullRequest(f, bot("copilot-swe-agentb")).matched).toBe(false);
    expect(loginGlob("a?c").test("abc")).toBe(true);
    expect(loginGlob("a.c").test("abc")).toBe(false);
  });

  it("ignores bots unless the source (or the intake defaults) admits them", () => {
    const bot = change({ author: { login: "renovate[bot]", kind: "bot" }, labels: ["deps"] });
    const filter = { labels: ["deps"] };
    expect(matchPullRequest(factory([source({ filter })]), bot)).toMatchObject({
      matched: false,
      reason: "admission_rejected",
    });
    expect(
      matchPullRequest(factory([source({ filter })], { ignore_bots: false }), bot).matched,
    ).toBe(true);
    // A source's own admission wins over the defaults.
    expect(
      matchPullRequest(
        factory([source({ filter, admission: { ignore_bots: true } })], { ignore_bots: false }),
        bot,
      ).matched,
    ).toBe(false);
    // A later source that admits it still matches.
    expect(
      matchPullRequest(
        factory([
          source({ filter }),
          source({ id: "bots", filter, admission: { ignore_bots: false } }),
        ]),
        bot,
      ),
    ).toMatchObject({ matched: true, index: 1 });
  });

  it("skips sources it can't read, and says why", () => {
    const f = factory([
      source({ filter: { label: "factory" } }),
      source({ when: "true", filter: { labels: ["x"] } }),
      { type: "github.issue_labeled", filter: { label: "x" }, workflow: "dev.issue-to-pr" },
    ]);
    const result = matchPullRequest(f, change({ labels: ["x", "factory"] }));
    expect(result).toMatchObject({ matched: false, reason: "no_matching_source" });
    expect(!result.matched && result.detail).toContain("unknown fields (label)");
    expect(!result.matched && result.detail).toContain("`when`");
    expect(matchPullRequest(factory([]), change())).toMatchObject({
      matched: false,
      detail: expect.stringContaining("has no github.pull_request intake source"),
    });
  });

  it("limits a source to filter.repos, which is a precondition, not a match", () => {
    const f = factory([
      source({ filter: { repos: ["Acme/Widgets"], labels: ["factory:verify"] } }),
    ]);
    expect(matchPullRequest(f, change({ labels: ["factory:verify"] })).matched).toBe(true);
    // Listed repository, no label: no match.
    expect(matchPullRequest(f, change()).matched).toBe(false);
    // Label, unlisted repository: no match.
    const elsewhere = change({
      labels: ["factory:verify"],
      repo: { slug: "acme/other", url: "/tmp/none" },
    });
    expect(matchPullRequest(f, elsewhere).matched).toBe(false);
    // repos must be a list of strings.
    const bad = factory([source({ filter: { repos: "acme/widgets", labels: ["x"] } })]);
    const result = matchPullRequest(bad, change({ labels: ["x"] }));
    expect(!result.matched && result.detail).toContain("filter.repos");
  });

  it("matches every PR when a source has no filter", () => {
    expect(matchPullRequest(factory([source()]), change()).matched).toBe(true);
  });
});

describe("matchPullRequest with a `when` expression", () => {
  const verify = (when: string, over: Record<string, unknown> = {}) =>
    factory([source({ when, filter: { labels: ["factory:verify"] }, ...over })]);
  const labelled = (over: Partial<Change> = {}) => change({ labels: ["factory:verify"], ...over });

  it("matches when the expression is true", () => {
    expect(matchPullRequest(verify("pr.baseRef == 'main'"), labelled(), { cel })).toMatchObject({
      matched: true,
      because: 'label "factory:verify" and `when`',
    });
  });

  it("doesn't match when the expression is false, and says so", () => {
    const result = matchPullRequest(
      verify("pr.baseRef == 'main'"),
      labelled({ base: { ref: "release/2.x", sha: "b".repeat(40) } }),
      { cel },
    );
    expect(result).toMatchObject({ matched: false, reason: "no_matching_source" });
    expect(!result.matched && result.detail).toContain("source verify_prs's `when` isn't true");
  });

  it("still needs the filter to match before it evaluates `when`", () => {
    const calls: string[] = [];
    const counting: CelEvaluator = (expression, bindings) => {
      calls.push(expression);
      return cel(expression, bindings);
    };
    expect(matchPullRequest(verify("true"), change(), { cel: counting }).matched).toBe(false);
    expect(calls).toEqual([]);
  });

  it("binds the pull request's fields", () => {
    const seen: Record<string, unknown>[] = [];
    const recording: CelEvaluator = (expression, bindings) => {
      seen.push(bindings);
      return cel(expression, bindings);
    };
    const pr = labelled({
      author: { login: "octo-dev", kind: "user" },
      pullRequest: { number: 7, title: "t", body: "", url: "u", draft: false },
    });
    matchPullRequest(verify("true"), pr, { cel: recording, headSlug: "fork-owner/widgets" });
    expect(seen).toEqual([
      {
        pr: {
          draft: false,
          baseRef: "main",
          headRef: "topic",
          isFork: true,
          labels: ["factory:verify"],
          author: "octo-dev",
        },
        event: { type: "github.pull_request", source: "verify_prs" },
      },
    ]);
    seen.length = 0;
    matchPullRequest(factory([source({ id: undefined, when: "true" })]), pr, { cel: recording });
    expect(seen[0]).toMatchObject({ event: { source: "#1" } });
    expect(seen[0]?.pr).not.toHaveProperty("isFork");
  });

  it("tells a fork from a branch in the same repository, without case", () => {
    const notFork = "!pr.isFork";
    expect(
      matchPullRequest(verify(notFork), labelled(), { cel, headSlug: "Acme/Widgets" }).matched,
    ).toBe(true);
    expect(
      matchPullRequest(verify(notFork), labelled(), { cel, headSlug: "someone/widgets" }).matched,
    ).toBe(false);
  });

  it("fails closed when the fork is unknown: pr.isFork isn't bound", () => {
    const result = matchPullRequest(verify("!pr.isFork"), labelled(), { cel });
    expect(result).toMatchObject({ matched: false, reason: "no_matching_source" });
    expect(!result.matched && result.detail).toContain("its `when` expression failed");
  });

  it("fails closed on an expression that doesn't compile, and gives the error", () => {
    const result = matchPullRequest(verify("pr.baseRef = 'main'"), labelled(), { cel });
    expect(result).toMatchObject({ matched: false, reason: "no_matching_source" });
    expect(!result.matched && result.detail).toMatch(
      /source verify_prs was skipped: its `when` expression failed: .+/,
    );
  });

  it("matches only on exactly true, not on a truthy value", () => {
    expect(matchPullRequest(verify("pr.labels"), labelled(), { cel }).matched).toBe(false);
    expect(matchPullRequest(verify("1"), labelled(), { cel }).matched).toBe(false);
  });

  it("skips the source when no evaluator is given", () => {
    const result = matchPullRequest(verify("true"), labelled());
    expect(result).toMatchObject({ matched: false, reason: "no_matching_source" });
    expect(!result.matched && result.detail).toContain("no CEL evaluator");
  });

  it("lets a later source match after an earlier one's `when` is false", () => {
    const f = factory([
      source({ id: "main_only", when: "pr.baseRef == 'main'" }),
      source({ id: "everything" }),
    ]);
    const onRelease = change({ base: { ref: "release", sha: "b".repeat(40) } });
    expect(matchPullRequest(f, onRelease, { cel })).toMatchObject({ matched: true, index: 1 });
  });

  it("checks admission after `when`", () => {
    const bot = labelled({ author: { login: "renovate[bot]", kind: "bot" } });
    expect(matchPullRequest(verify("true"), bot, { cel })).toMatchObject({
      matched: false,
      reason: "admission_rejected",
    });
  });
});

const config = (
  workflows: FactoryConfig["workflows"],
  extra: Partial<FactoryConfig> = {},
): FactoryConfig => ({
  factory: factory([]),
  workflows,
  gates: {},
  runners: {},
  ...extra,
});
const flow = (version: number, spec: Record<string, unknown>) => ({
  name: "verify.pull-request",
  version,
  spec,
  complete: true,
});
const gateStage = (gates: string[], more: Record<string, unknown> = {}) => ({
  stages: [{ id: "verify", kind: "gate", gates, ...more }],
});

describe("resolveVerifyPlan", () => {
  it("resolves inline gates first, then .factory/gates, with digests and timeouts", async () => {
    const result = await resolveVerifyPlan(
      config(
        [
          flow(2, {
            ...gateStage(["tests", "protected_paths"], { runner: "ci" }),
            gates: {
              tests: { kind: "command", run: "true", timeout: "2m", enforcement: "hard_mandatory" },
            },
          }),
          flow(1, gateStage(["protected_paths"])),
        ],
        {
          gates: {
            protected_paths: { kind: "builtin.protected_paths", enforcement: "hard_mandatory" },
            tests: { kind: "command", run: "false", enforcement: "advisory" },
          },
          runners: { ci: {} },
        },
      ),
      "verify.pull-request",
    );
    if (!result.ok) throw new Error(result.error);
    const { plan } = result;
    expect(plan.workflow).toMatchObject({ name: "verify.pull-request", version: 2 });
    expect(plan.workflow.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(plan.configDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(plan.runner).toBe("ci");
    expect(plan.gates.map((g) => [g.name, g.spec.enforcement, g.timeoutMs])).toEqual([
      ["tests", "hard_mandatory", 120_000],
      ["protected_paths", "hard_mandatory", 600_000],
    ]);
  });

  it("pins a version, and refuses what isn't a one-gate-stage workflow", async () => {
    const two = config(
      [flow(1, gateStage(["a"])), flow(2, { stages: [{ id: "x", kind: "agent" }] })],
      {
        gates: { a: { kind: "builtin.diff_limits", max_files: 1, enforcement: "advisory" } },
      },
    );
    expect((await resolveVerifyPlan(two, "verify.pull-request@1")).ok).toBe(true);
    expect(await resolveVerifyPlan(two, "verify.pull-request")).toMatchObject({
      ok: false,
      error: expect.stringContaining("exactly one stage, of kind gate"),
    });
    expect(await resolveVerifyPlan(two, "verify.pull-request@3")).toMatchObject({ ok: false });
    expect(
      await resolveVerifyPlan(config([flow(1, gateStage(["nope"]))]), "verify.pull-request"),
    ).toMatchObject({
      ok: false,
      error: expect.stringContaining("gate nope"),
    });
    expect(
      await resolveVerifyPlan(
        config([flow(1, gateStage(["a"], { runner: "ghost" }))], {
          gates: { a: { kind: "builtin.diff_limits", max_files: 1, enforcement: "advisory" } },
        }),
        "verify.pull-request",
      ),
    ).toMatchObject({ ok: false, error: expect.stringContaining("runner ghost") });
    expect(
      await resolveVerifyPlan(
        config([{ ...flow(1, gateStage(["a"])), complete: false }]),
        "verify.pull-request",
      ),
    ).toMatchObject({ ok: false, error: expect.stringContaining("extends") });
  });

  it("takes the runner from the workflow's defaults, then factory.yaml's", async () => {
    const gates = {
      a: { kind: "builtin.diff_limits" as const, max_files: 1, enforcement: "advisory" as const },
    };
    const fromWorkflow = await resolveVerifyPlan(
      config([flow(1, { ...gateStage(["a"]), defaults: { runner: "w" } })], {
        gates,
        runners: { w: {}, f: {} },
      }),
      "verify.pull-request",
    );
    expect(fromWorkflow.ok && fromWorkflow.plan.runner).toBe("w");
    const fromFactory = await resolveVerifyPlan(
      config([flow(1, gateStage(["a"]))], {
        gates,
        runners: { f: {} },
        factory: { ...factory([]), defaults: { runner: "f" } },
      }),
      "verify.pull-request",
    );
    expect(fromFactory.ok && fromFactory.plan.runner).toBe("f");
  });
});
