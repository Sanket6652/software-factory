/**
 * `factory init` on fixture repositories (Bun, npm, Python, Go, nothing recognizable): what it
 * writes, that it never overwrites without `--force`, that the result validates and is a
 * configuration the verify pipeline can run, and (without `--verify-only`) that the agent
 * workflow compiles with the engine's `compile`.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { DEFAULT_AGENT_FILES, loadAgent } from "@agentrail/agent-stage";
import { resolveVerifyPlan } from "@agentrail/verify";
import { compileFactory, readFactoryDir } from "@agentrail/workflow";
import { afterEach, describe, expect, it } from "vitest";
import { parseArgs } from "../src/args.ts";
import type { BaselineResult } from "../src/baseline.ts";
import { BASELINE_EXIT } from "../src/baseline-args.ts";
import { detectStack } from "../src/detect.ts";
import { loadFactoryConfig } from "../src/gate-config.ts";
import { factoryName, githubSlug } from "../src/init.ts";
import { runnerStarter } from "../src/init-templates.ts";
import { run, runAsync } from "../src/main.ts";
import {
  BUN_NO_DEPS_REPO,
  BUN_REPO,
  DEVCONTAINER,
  EMPTY_REPO,
  type Files,
  GO_REPO,
  GRADLE_REPO,
  MAVEN_REPO,
  MIXED_REPO,
  NPM_NO_DEPS_REPO,
  NPM_REPO,
  PIP_PYPROJECT_REPO,
  PIP_REPO,
  PYTHON_REPO,
  RUBY_REPO,
  RUST_REPO,
  type TempRepo,
  tempRepo,
} from "./repos.ts";

const repos: TempRepo[] = [];
const repoOf = (files: Files) => {
  const repo = tempRepo(files);
  repos.push(repo);
  return repo;
};
afterEach(() => {
  for (const repo of repos.splice(0)) repo.dispose();
});

const NO_REMOTE = () => undefined;
const init = (repo: TempRepo, ...flags: string[]) =>
  run(["init", ...flags], { cwd: repo.dir, remoteUrl: NO_REMOTE });
/** What the binary runs: init, then the compile pass on what it wrote. */
const initFull = (repo: TempRepo, ...flags: string[]) =>
  runAsync(["init", ...flags], { cwd: repo.dir, remoteUrl: NO_REMOTE });

/** Compiles a repository's .factory/ the way the engine does: agents from .factory/agents/. */
async function compileRepo(repo: TempRepo) {
  const dir = join(repo.dir, ".factory");
  const docs = readFactoryDir(dir);
  if (!docs.ok) throw new Error(JSON.stringify(docs.error));
  return compileFactory(docs.value, { loadAgent: (name) => loadAgent(dir, name) });
}

function tree(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const abs = join(d, name);
      if (statSync(abs).isDirectory()) walk(abs);
      else out.push(relative(dir, abs).split("\\").join("/"));
    }
  };
  walk(dir);
  return out;
}

const read = (repo: TempRepo, path: string) => readFileSync(join(repo.dir, path), "utf8");

const STACKS: Array<[string, Files]> = [
  ["bun", BUN_REPO],
  ["npm", NPM_REPO],
  ["python (uv)", PYTHON_REPO],
  ["python (pip)", PIP_REPO],
  ["go", GO_REPO],
  ["rust", RUST_REPO],
  ["jvm (maven)", MAVEN_REPO],
  ["jvm (gradle)", GRADLE_REPO],
  ["ruby", RUBY_REPO],
  ["unknown", EMPTY_REPO],
  ["bun with a devcontainer", { ...BUN_REPO, ...DEVCONTAINER }],
];

describe("factory init", () => {
  // `factory validate <file>` on each file on its own: names that live in other files (gates,
  // approval policies, runners) are skipped, so what init writes passes one file at a time too.
  for (const [name, files] of [STACKS[0], STACKS[2], STACKS[9]] as Array<[string, Files]>) {
    for (const flags of [["--verify-only"], []]) {
      it(`${name}, ${flags[0] ?? "full"}: writes files that each validate on their own`, () => {
        const repo = repoOf(files);
        expect(init(repo, ...flags).code).toBe(0);
        const written = tree(join(repo.dir, ".factory")).filter((f) => f.endsWith(".yaml"));
        expect(written).toContain("workflows/verify.pull-request.yaml");
        for (const file of written) {
          const out = run(["validate", join(".factory", file)], { cwd: repo.dir });
          expect({ file, code: out.code, stdout: out.stdout }).toEqual({
            file,
            code: 0,
            stdout: expect.stringContaining(
              "factory validate: ok. 0 errors, 0 warnings in 1 file.",
            ),
          });
        }
      });
    }
  }

  for (const [name, files] of STACKS) {
    for (const mode of ["--verify-only", "full"] as const) {
      it(`${name}, ${mode}: writes a configuration that validates with no warnings`, async () => {
        const repo = repoOf(files);
        const flags = mode === "full" ? [] : [mode];
        const out = await initFull(repo, ...flags);
        expect(out.stderr).toBe("");
        expect(out.code).toBe(0);
        expect(out.stdout).toContain("factory validate: ok. 0 errors, 0 warnings");

        // What it says it wrote is what `validate` then reads, on its own.
        const checked = await runAsync(["validate", "--json"], { cwd: repo.dir });
        const report = JSON.parse(checked.stdout);
        expect(report.problems).toEqual([]);
        expect(report.ok).toBe(true);

        // The verify pipeline can run it: the workflow is one gate stage, every gate and the
        // runner resolve.
        const loaded = loadFactoryConfig(join(repo.dir, ".factory"));
        if (!loaded.ok || !loaded.config) throw new Error("the configuration did not load");
        const plan = await resolveVerifyPlan(loaded.config, "verify.pull-request");
        if (!plan.ok) throw new Error(plan.error);
        expect(plan.plan.gates.map((g) => g.name).slice(0, 3)).toEqual([
          "protected_paths",
          "diff_limits",
          "secret_scan",
        ]);

        const has = (path: string) => existsSync(join(repo.dir, ".factory", path));
        expect(has("workflows/dev.issue-to-pr.yaml")).toBe(mode === "full");
        for (const agent of ["triage", "plan", "implement"])
          expect(has(`agents/${agent}.md`)).toBe(mode === "full");
        if (mode !== "full") return;

        // The agent workflow compiles as the engine compiles it: the overlay on the built-in
        // template, with this repository's gates on implement, and the three agents.
        const compiled = await compileRepo(repo);
        if (!compiled.ok) throw new Error(JSON.stringify(compiled.error, null, 2));
        const dev = compiled.value.get("dev.issue-to-pr");
        expect(dev?.pin.version).toBe(2);
        expect(dev?.source).toEqual({
          file: ".factory/workflows/dev.issue-to-pr.yaml",
          extends: "dev.issue-to-pr@1",
        });
        expect(Object.keys(dev?.agents ?? {}).sort()).toEqual(["implement", "plan", "triage"]);
        const implement = dev?.definition.spec.stages.find((s) => s.id === "implement");
        const gates = implement && "gates" in implement ? (implement.gates ?? []) : [];
        expect(gates.slice(0, 3)).toEqual(["protected_paths", "diff_limits", "secret_scan"]);
        expect(gates).not.toContain("required_checks");
        expect(gates).not.toContain("ai_review");
        for (const g of gates) expect(dev?.gates[g]).toBeDefined();
        expect(dev?.gates.protected_paths).toMatchObject({
          paths_file: "policy/protected-paths.txt",
        });
        // Solo mode: the owner labels the issue and reviews the change, so the reviews exclude
        // only the agent and its pusher, and high risk needs one approver.
        const approvals = dev?.definition.spec.approvals ?? {};
        expect(approvals.review?.exclude).toEqual(["agent", "last_pusher"]);
        expect(approvals.review_high).toMatchObject({
          count: 1,
          exclude: ["agent", "last_pusher"],
        });
        expect(approvals.plan_review?.exclude).toEqual(["agent"]);
        // Issues labelled `factory` start it.
        expect(compiled.value.intake).toContainEqual(
          expect.objectContaining({ type: "github.issue_labeled", workflow: "dev.issue-to-pr" }),
        );
      });
    }
  }

  it("writes verify-only mode for a Bun repository, and prints what it wrote", () => {
    const repo = repoOf(BUN_REPO);
    const out = run(["init", "--verify-only"], {
      cwd: repo.dir,
      remoteUrl: () => "git@github.com:acme/web.git",
    });
    expect(out.code).toBe(0);
    expect(tree(join(repo.dir, ".factory")).filter((f) => !f.startsWith(".schemas/"))).toEqual([
      "factory.yaml",
      "gates/diff_limits.yaml",
      "gates/fail_to_pass.yaml",
      "gates/lint.yaml",
      "gates/protected_paths.yaml",
      "gates/secret_scan.yaml",
      "gates/tests.yaml",
      "gates/typecheck.yaml",
      "policy/protected-paths.txt",
      "runners/default.yaml",
      "workflows/verify.pull-request.yaml",
    ]);
    for (const path of [
      ".factory/factory.yaml",
      ".factory/workflows/verify.pull-request.yaml",
      ".factory/gates/tests.yaml",
      ".factory/runners/default.yaml",
      ".factory/policy/protected-paths.txt",
      ".vscode/settings.json",
    ])
      expect(out.stdout).toContain(`  created   ${path}\n`);
    expect(out.stdout).toMatch(/created {3}\.factory\/\.schemas\/ \(\d+ files\)/);
    expect(out.stdout).toContain("detected: node (bun)");
    expect(out.stdout).toContain(
      "commands: test: bun run test; lint: bun run lint; typecheck: bun run typecheck; build: bun run build",
    );

    const factory = read(repo, ".factory/factory.yaml");
    expect(factory).toContain("type: github.pull_request");
    expect(factory).toContain('labels: ["factory:verify"]');
    expect(factory).toContain(
      'authors: ["claude[bot]", "copilot-swe-agent[bot]", "chatgpt-codex-connector[bot]"]',
    );
    expect(factory).toContain("admission: { ignore_bots: false }");
    expect(factory).toContain('repos: ["acme/web"]');
    expect(factory).toContain("workflow: verify.pull-request");
    // Verify-only: no issue intake, no agent defaults.
    expect(factory).not.toContain("github.issue_labeled");
    expect(factory).not.toContain("harness");

    const runner = read(repo, ".factory/runners/default.yaml");
    expect(runner).toContain('test: "bun run test"');
    expect(runner).toContain('lint: "bun run lint"');
    expect(runner).toContain('typecheck: "bun run typecheck"');
    expect(runner).toContain("bun install --frozen-lockfile");
    expect(read(repo, ".factory/gates/tests.yaml")).toContain(
      'run: "{{ runner.verify_commands.test }}"',
    );
  });

  it("writes the issue intake, an overlay on dev.issue-to-pr@1 and the default agents", async () => {
    const repo = repoOf(GO_REPO);
    const out = await runAsync(["init"], {
      cwd: repo.dir,
      remoteUrl: () => "https://github.com/acme/api.git",
    });
    expect(out.code).toBe(0);
    expect(tree(join(repo.dir, ".factory")).filter((f) => !f.startsWith(".schemas/"))).toEqual([
      "agents/implement.md",
      "agents/plan.md",
      "agents/triage.md",
      "factory.yaml",
      "gates/diff_limits.yaml",
      "gates/fail_to_pass.yaml",
      "gates/lint.yaml",
      "gates/protected_paths.yaml",
      "gates/secret_scan.yaml",
      "gates/tests.yaml",
      "gates/typecheck.yaml",
      "policy/protected-paths.txt",
      "runners/default.yaml",
      "workflows/dev.issue-to-pr.yaml",
      "workflows/verify.pull-request.yaml",
    ]);
    const factory = read(repo, ".factory/factory.yaml");
    expect(factory).toContain("type: github.issue_labeled");
    expect(factory).toContain("label: factory");
    expect(factory).toContain('repos: ["acme/api"]');
    expect(factory).toContain("admission: { requester_roles: [write], ignore_bots: true");
    expect(factory).toContain("workflow: dev.issue-to-pr");
    expect(factory).toContain("type: github.pull_request");
    expect(factory).toContain("harness: claude-code");
    // The run's limits are in the overlay: a workflow's defaults override factory.yaml's, and the
    // template sets all three, so a limits line in factory.yaml would never apply.
    expect(factory).not.toContain("limits:");
    const dev = read(repo, ".factory/workflows/dev.issue-to-pr.yaml");
    expect(dev).toContain(
      "  defaults:\n    limits: { max_cost_usd: 15, max_minutes: 60, max_gate_retries: 2 }\n",
    );
    expect(dev).toContain("extends: dev.issue-to-pr@1");
    expect(dev).toContain("version: 2");
    expect(dev).toContain("        - tests\n        - typecheck\n        - lint\n");
    expect(read(repo, ".factory/runners/default.yaml")).toContain('test: "go test ./..."');
    // The agents are the embedded defaults, byte for byte.
    for (const [name, text] of Object.entries(DEFAULT_AGENT_FILES))
      expect(read(repo, `.factory/agents/${name}.md`)).toBe(text);
    for (const path of [".factory/agents/triage.md", ".factory/workflows/dev.issue-to-pr.yaml"])
      expect(out.stdout).toContain(`  created   ${path}\n`);
    // The next steps: the GitHub App with the preset that can push and open pull requests, then
    // factory up with agents (plain `factory up` runs no agent work).
    expect(out.stdout).toContain("`factory github-app create --preset 1b`");
    expect(out.stdout).toContain("`factory up --agents`");
    expect(out.stdout).toContain("Label an issue `factory`");
    expect(out.stdout.indexOf("factory github-app create")).toBeLessThan(
      out.stdout.indexOf("Start the factory with agents: `factory up --agents`"),
    );
  });

  it("writes Cargo commands and gates for a Rust workspace", () => {
    const repo = repoOf(RUST_REPO);
    const out = init(repo, "--verify-only");
    expect(out.code).toBe(0);
    expect(out.stdout).toContain("detected: rust (cargo)");
    const runner = read(repo, ".factory/runners/default.yaml");
    expect(runner).toContain("#   Cargo.toml and Cargo.lock (cargo)");
    expect(runner).toContain("#   Cargo workspace members: crates/api, crates/core");
    expect(runner).toContain("cargo fetch --locked");
    expect(runner).toContain('build: "cargo build"');
    expect(runner).toContain('test: "cargo test"');
    expect(runner).toContain('lint: "cargo clippy --all-targets -- -D warnings"');
    expect(runner).toContain('typecheck: "cargo check"');
    for (const gate of ["tests", "typecheck", "lint"])
      expect(existsSync(join(repo.dir, ".factory", "gates", `${gate}.yaml`))).toBe(true);
    // Cargo tests aren't a runner the fail_to_pass gate knows.
    expect(existsSync(join(repo.dir, ".factory", "gates", "fail_to_pass.yaml"))).toBe(false);

    // Without a Cargo.lock the runner says how to get one instead of naming a fetch.
    const unlocked = repoOf({
      "Cargo.toml": '[package]\nname = "svc"\nversion = "0.1.0"\nedition = "2021"\n',
    });
    expect(init(unlocked, "--verify-only").code).toBe(0);
    const unlockedRunner = read(unlocked, ".factory/runners/default.yaml");
    expect(unlockedRunner).toContain("no Cargo.lock was found");
    expect(unlockedRunner).toContain("cargo generate-lockfile");
  });

  it("never overwrites an edited agent without --force, and restores a deleted one", async () => {
    const repo = repoOf(PYTHON_REPO);
    expect((await initFull(repo)).code).toBe(0);
    const triage = join(repo.dir, ".factory/agents/triage.md");
    const edited = readFileSync(triage, "utf8").replace("max_turns: 30", "max_turns: 12");
    writeFileSync(triage, edited);
    repo.remove(".factory/agents/plan.md");

    const again = await initFull(repo);
    expect(again.code).toBe(0);
    expect(readFileSync(triage, "utf8")).toBe(edited);
    expect(again.stdout).toContain(
      "  skipped   .factory/agents/triage.md (exists; --force overwrites it)",
    );
    expect(again.stdout).toContain("  created   .factory/agents/plan.md");
    expect(again.stdout).toContain("  unchanged .factory/agents/implement.md");

    const forced = await initFull(repo, "--force");
    expect(forced.code).toBe(0);
    expect(forced.stdout).toContain("  updated   .factory/agents/triage.md");
    expect(readFileSync(triage, "utf8")).toBe(DEFAULT_AGENT_FILES.triage);
  });

  it("--verify-only writes no agent workflow and no agents", () => {
    const repo = repoOf(PYTHON_REPO);
    const out = init(repo, "--verify-only");
    expect(out.code).toBe(0);
    expect(existsSync(join(repo.dir, ".factory/agents"))).toBe(false);
    expect(existsSync(join(repo.dir, ".factory/workflows/dev.issue-to-pr.yaml"))).toBe(false);
    expect(read(repo, ".factory/factory.yaml")).not.toContain("github.issue_labeled");
    expect(out.stdout).toContain("`factory up --verify`");
    expect(out.stdout).not.toContain("Label an issue");
  });

  it("writes only the static gates when it finds no commands, and says what to add", () => {
    const repo = repoOf(EMPTY_REPO);
    const out = init(repo, "--verify-only");
    expect(out.code).toBe(0);
    expect(tree(join(repo.dir, ".factory", "gates"))).toEqual([
      "diff_limits.yaml",
      "protected_paths.yaml",
      "secret_scan.yaml",
    ]);
    expect(out.stdout).toContain("commands: none found");
    expect(out.stdout).toContain("No test command was found");
  });

  it("says what the runner image holds: with agents, also git and the claude CLI", () => {
    const verify = repoOf(BUN_REPO);
    const v = init(verify, "--verify-only");
    expect(v.code).toBe(0);
    const verifyRunner = read(verify, ".factory/runners/default.yaml");
    expect(verifyRunner).toContain("# The sandbox the gates run in.");
    expect(verifyRunner).toContain(
      "# action/runner/Dockerfile in the software-factory repository is a worked example.",
    );
    expect(verifyRunner).not.toContain("claude");
    expect(v.stdout).not.toContain("Dockerfile.agent");

    // Without --verify-only the agents run in the same runner, so it needs git and `claude`.
    const full = repoOf(BUN_REPO);
    const f = init(full);
    expect(f.code).toBe(0);
    const fullRunner = read(full, ".factory/runners/default.yaml");
    expect(fullRunner).toContain("# The sandbox the gates and the agents run in.");
    expect(fullRunner).toContain("git and the `claude` CLI at a");
    expect(fullRunner).toContain("action/runner/Dockerfile.agent is a worked example for agents");
    expect(fullRunner).toContain("action/runner/Dockerfile one for the gates alone");

    // Full mode names the stack's gates starter and Dockerfile.agent for the agent CLI.
    for (const [files, starter] of [
      [NPM_REPO, "action/runner/Dockerfile.node"],
      [PYTHON_REPO, "action/runner/Dockerfile.python"],
      [GO_REPO, "action/runner/Dockerfile.go"],
      [BUN_REPO, "action/runner/Dockerfile "],
    ] as const) {
      const out = init(repoOf(files));
      expect(out.code).toBe(0);
      expect(out.stdout).toContain(`starter, ${starter}`);
      expect(out.stdout).toMatch(
        /The agents run in this image too: add git, the `claude` CLI at a pinned version and a non-root user, as action\/runner\/Dockerfile\.agent does \(https:\/\/raw\.githubusercontent\.com\/agentrail-co\/software-factory\/v\d+\.\d+\.\d+\/action\/runner\/Dockerfile\.agent\)/,
      );
    }
  });

  it("names the starter Dockerfile for each stack, how to get it and how to build it", () => {
    const URL =
      /https:\/\/raw\.githubusercontent\.com\/agentrail-co\/software-factory\/v\d+\.\d+\.\d+\/action\/runner\//;
    const NODE_SETUP = String.raw`- "if [ -d /opt/deps ]; then bash -euo pipefail -c 'dirs=$(cd /opt/deps && find . -name node_modules -prune -type d); [ -z \"$dirs\" ] || (cd /opt/deps && printf \"%s\\n\" \"$dirs\" | tar -cf - -T -) | tar -xf - --skip-old-files'; fi"`;
    const BUN_SETUP = String.raw`- "if [ -d /opt/factory-ci ]; then bash -euo pipefail -c 'dirs=$(cd /opt/factory-ci && find . -name node_modules -prune -type d); [ -z \"$dirs\" ] || (cd /opt/factory-ci && printf \"%s\\n\" \"$dirs\" | tar -cf - -T -) | tar -xf - --skip-old-files'; fi"`;
    const cases: Array<{
      name: string;
      files: Files;
      starter?: string;
      setup?: string;
      says: string[];
      lacks?: string[];
    }> = [
      {
        name: "bun",
        files: BUN_REPO,
        starter: "action/runner/Dockerfile",
        setup: BUN_SETUP,
        says: ["`bun install --frozen-lockfile`; nothing to edit"],
      },
      {
        name: "bun with only bun.lockb, declared",
        files: {
          "package.json": JSON.stringify({
            packageManager: "bun@1.4.5",
            scripts: { test: "bun test" },
          }),
          "bun.lockb": "",
        },
        starter: "action/runner/Dockerfile",
        setup: BUN_SETUP,
        says: [
          "copies only bun.lock, which this repository doesn't have: first run `bun install --save-text-lockfile --frozen-lockfile --lockfile-only` and commit bun.lock",
        ],
        lacks: ["nothing to edit"],
      },
      {
        name: "bun with only bun.lockb, not declared",
        files: {
          "package.json": JSON.stringify({ scripts: { test: "bun test" } }),
          "bun.lockb": "",
        },
        starter: "action/runner/Dockerfile",
        setup: BUN_SETUP,
        says: [
          "copies only bun.lock, which this repository doesn't have: first run `bun install --save-text-lockfile --frozen-lockfile --lockfile-only` and commit bun.lock",
        ],
        lacks: ["nothing to edit"],
      },
      {
        name: "npm",
        files: NPM_REPO,
        starter: "action/runner/Dockerfile.node",
        setup: NODE_SETUP,
        says: [
          "run `npm ci`; in a workspace repository, also copy each workspace's package.json, at the same paths",
          "a .dockerignore with .git and node_modules",
        ],
        lacks: ["pnpm-workspace.yaml"],
      },
      {
        name: "pnpm",
        files: {
          "package.json": JSON.stringify({
            packageManager: "pnpm@9.0.0",
            scripts: { test: "vitest" },
          }),
          "pnpm-lock.yaml": "",
        },
        starter: "action/runner/Dockerfile.node",
        setup: NODE_SETUP,
        says: [
          "`RUN npm install -g pnpm` first",
          "`pnpm install --frozen-lockfile`",
          "also copy each workspace's package.json and pnpm-workspace.yaml, at the same paths",
        ],
      },
      {
        name: "yarn",
        files: {
          "package.json": JSON.stringify({
            packageManager: "yarn@4.5.0",
            scripts: { test: "vitest" },
          }),
          "yarn.lock": "",
        },
        starter: "action/runner/Dockerfile.node",
        setup: NODE_SETUP,
        says: [
          "`RUN npm install -g @yarnpkg/cli-dist@4.5.0` first; copy .yarnrc.yml too, and set `nodeLinker: node-modules` in it, since Yarn's default creates no node_modules",
          "; if it sets `yarnPath`, also copy that file, usually under .yarn/releases/, or `yarn install` fails)",
          "`yarn install --immutable`",
        ],
        lacks: ["npm install -g yarn`"],
      },
      {
        name: "yarn 2+ found by .yarnrc.yml, version unknown",
        files: {
          "package.json": JSON.stringify({ scripts: { test: "vitest" } }),
          "yarn.lock": "",
          ".yarnrc.yml": "nodeLinker: node-modules\n",
        },
        starter: "action/runner/Dockerfile.node",
        setup: NODE_SETUP,
        says: [
          "`RUN npm install -g @yarnpkg/cli-dist` first; copy .yarnrc.yml too",
          "; if it sets `yarnPath`, also copy that file, usually under .yarn/releases/, or `yarn install` fails)",
          "`yarn install --immutable`",
        ],
      },
      {
        name: "yarn 1",
        files: {
          "package.json": JSON.stringify({
            packageManager: "yarn@1.22.22",
            scripts: { test: "vitest" },
          }),
          "yarn.lock": "",
        },
        starter: "action/runner/Dockerfile.node",
        setup: NODE_SETUP,
        says: ["`RUN npm install -g yarn` first", "`yarn install --frozen-lockfile`"],
        lacks: ["@yarnpkg/cli-dist", ".yarnrc.yml", "nodeLinker", "yarnPath", ".yarn/releases"],
      },
      {
        name: "uv",
        files: PYTHON_REPO,
        starter: "action/runner/Dockerfile.python",
        says: [
          "`uv sync --frozen`",
          "install uv in it first",
          'Then set `environment.image` in .factory/runners/default.yaml to "',
          "(it is python:3.13-slim now",
        ],
      },
      {
        name: "pip",
        files: PIP_REPO,
        starter: "action/runner/Dockerfile.python",
        says: ["`pip install -r requirements.txt`", "(it is python:3.13-slim now"],
      },
      {
        name: "go without go.sum",
        files: GO_REPO,
        starter: "action/runner/Dockerfile.go",
        says: [
          "copying only go.mod (`COPY go.mod ./`: there is no go.sum), and run `go mod download`",
          "a .dockerignore with .git,",
        ],
        lacks: ["copy go.mod and go.sum"],
      },
      {
        name: "go with go.sum",
        files: { ...GO_REPO, "go.sum": "" },
        starter: "action/runner/Dockerfile.go",
        says: ["copy go.mod and go.sum and run `go mod download`"],
        lacks: ["there is no go.sum"],
      },
      {
        name: "rust",
        files: RUST_REPO,
        starter: "action/runner/Dockerfile.rust",
        says: [
          "Uncomment its `cargo fetch --locked` lines (they bind-mount the repository",
          "a .dockerignore with .git and target",
        ],
      },
      {
        name: "rust without Cargo.lock",
        files: { "Cargo.toml": '[package]\nname = "svc"\nversion = "0.1.0"\nedition = "2021"\n' },
        starter: "action/runner/Dockerfile.rust",
        says: [
          "Uncomment its `cargo fetch --locked` lines, which need a committed Cargo.lock: no Cargo.lock was found; run `cargo generate-lockfile`",
        ],
      },
      {
        name: "maven",
        files: MAVEN_REPO,
        says: ["a JDK and Maven", "`./mvnw dependency:go-offline`"],
      },
      { name: "gradle", files: GRADLE_REPO, says: ["a JDK and Gradle", "one `./gradlew build`"] },
      { name: "ruby", files: RUBY_REPO, says: ["Ruby and Bundler", "`bundle install --frozen`"] },
      { name: "unknown", files: EMPTY_REPO, says: ["your toolchain", "your install command"] },
    ];
    for (const c of cases) {
      const repo = repoOf(c.files);
      const out = init(repo, "--verify-only");
      expect(out.code, c.name).toBe(0);
      const tag = `${repo.dir.split("/").pop()?.toLowerCase()}-factory-runner:latest`;
      expect(out.stdout, c.name).toContain(
        `docker build -f .factory/runner.Dockerfile -t ${tag} .`,
      );
      for (const text of c.says) expect(out.stdout, c.name).toContain(text);
      for (const text of c.lacks ?? []) expect(out.stdout, c.name).not.toContain(text);
      if (c.starter) {
        expect(out.stdout, c.name).toContain(
          `starter, ${c.starter} in the software-factory repository`,
        );
        expect(out.stdout, c.name).toMatch(URL);
        expect(out.stdout, c.name).toContain(`curl -fsSL -o .factory/runner.Dockerfile`);
      } else {
        expect(out.stdout, c.name).toContain("There's no starter Dockerfile for this stack");
        expect(out.stdout, c.name).not.toMatch(URL);
        expect(out.stdout, c.name).toContain("Python 3.12+");
      }
      const runner = read(repo, ".factory/runners/default.yaml");
      if (c.setup) expect(runner, c.name).toContain(c.setup);
      else expect(runner, c.name).not.toContain("setup:");
      if (c.name === "uv" || c.name === "pip")
        expect(runner).toContain('environment: { image: "python:3.13-slim" }');
    }
  });

  it("warns that a devcontainer needs a prebuilt image, and how to build one", () => {
    const repo = repoOf({ ...NPM_REPO, ...DEVCONTAINER });
    const out = init(repo, "--verify-only");
    expect(out.code).toBe(0);
    const runner = read(repo, ".factory/runners/default.yaml");
    expect(runner).toContain('environment: { devcontainer: ".devcontainer/devcontainer.json" }');
    expect(runner).toContain("devcontainer build --workspace-folder . --image-name");
    // The checkout has no node_modules, so a devcontainer image needs the setup step too.
    expect(runner).toContain(
      String.raw`- "if [ -d /opt/deps ]; then bash -euo pipefail -c 'dirs=$(cd /opt/deps && find . -name node_modules -prune -type d); [ -z \"$dirs\" ] || (cd /opt/deps && printf \"%s\\n\" \"$dirs\" | tar -cf - -T -) | tar -xf - --skip-old-files'; fi"`,
    );
    expect(out.stdout).toContain("Warning: the verifier can't build a devcontainer.");
    expect(out.stdout).toContain(
      "the gates that need the sandbox (tests, lint, typecheck, secret_scan) can't run",
    );
    expect(out.stdout).not.toContain("before any gate runs");
    expect(out.stdout).toContain("with --isolation docker and --isolation local alike");
    expect(out.stdout).toMatch(
      /devcontainer build --workspace-folder \. --image-name sf-p1-17-\w+-factory-runner:latest/,
    );
    expect(out.stdout).toContain("doesn't run postCreateCommand");
    expect(out.stdout).toContain(
      "in the devcontainer's Dockerfile, into /opt/deps (the runner's setup step copies the node_modules there into each checkout, with bash and GNU tar, which the image also needs)",
    );
    expect(out.stdout).not.toContain("curl -fsSL");

    const bun = repoOf({ ...BUN_REPO, ...DEVCONTAINER });
    const b = init(bun, "--verify-only");
    expect(b.code).toBe(0);
    expect(read(bun, ".factory/runners/default.yaml")).toContain(
      String.raw`- "if [ -d /opt/factory-ci ]; then bash -euo pipefail -c 'dirs=$(cd /opt/factory-ci && find . -name node_modules -prune -type d); [ -z \"$dirs\" ] || (cd /opt/factory-ci && printf \"%s\\n\" \"$dirs\" | tar -cf - -T -) | tar -xf - --skip-old-files'; fi"`,
    );
    expect(b.stdout).toContain(
      "in the devcontainer's Dockerfile, into /opt/factory-ci (the runner's setup step copies the node_modules there into each checkout, with bash and GNU tar, which the image also needs)",
    );

    // Not Node: no node_modules to copy, and no folder to name.
    const python = repoOf({ ...PYTHON_REPO, ...DEVCONTAINER });
    const p = init(python, "--verify-only");
    expect(p.code).toBe(0);
    expect(read(python, ".factory/runners/default.yaml")).not.toContain("setup:");
    expect(p.stdout).toContain("in the devcontainer's Dockerfile; the image also needs git");
    expect(p.stdout).not.toContain("GNU tar");
  });

  it("says how to gate a second stack, and following it validates", async () => {
    const single = init(repoOf(NPM_REPO), "--verify-only");
    expect(single.stdout).not.toContain("Also found");

    const repo = repoOf(MIXED_REPO);
    const out = init(repo, "--verify-only");
    expect(out.code).toBe(0);
    expect(out.stdout).toContain("Also found python, not used: init wrote gates only for node.");
    expect(out.stdout).toContain(
      'add `test_python: "python -m pytest"` (or the command you use) under verify_commands',
    );
    expect(out.stdout).toContain(
      'copy .factory/gates/tests.yaml to .factory/gates/tests_python.yaml, and in the copy set `metadata: { name: tests_python }` and `run: "{{ runner.verify_commands.test_python }}"`',
    );
    expect(out.stdout).toContain(
      "add tests_python to the gate list in .factory/workflows/verify.pull-request.yaml",
    );

    // Follow the printed steps.
    const runner = read(repo, ".factory/runners/default.yaml");
    repo.write({
      ".factory/runners/default.yaml": runner.replace(
        "  verify_commands:\n",
        '  verify_commands:\n    test_python: "python -m pytest"\n',
      ),
      ".factory/gates/tests_python.yaml": read(repo, ".factory/gates/tests.yaml")
        .replace("metadata: { name: tests }", "metadata: { name: tests_python }")
        .replace("{{ runner.verify_commands.test }}", "{{ runner.verify_commands.test_python }}"),
      ".factory/workflows/verify.pull-request.yaml": read(
        repo,
        ".factory/workflows/verify.pull-request.yaml",
      ).replace("        - tests\n", "        - tests\n        - tests_python\n"),
    });
    const checked = await runAsync(["validate", "--json"], { cwd: repo.dir });
    const report = JSON.parse(checked.stdout);
    expect(report.problems).toEqual([]);
    expect(report.ok).toBe(true);
    const loaded = loadFactoryConfig(join(repo.dir, ".factory"));
    if (!loaded.ok || !loaded.config) throw new Error("the configuration did not load");
    const plan = await resolveVerifyPlan(loaded.config, "verify.pull-request");
    if (!plan.ok) throw new Error(plan.error);
    expect(plan.plan.gates.map((g) => g.name)).toContain("tests_python");
  });

  it("says how to create a second stack's gate when the first has no test script, and following it validates", async () => {
    const repo = repoOf({
      "package.json": JSON.stringify({ name: "web" }),
      "requirements.txt": "pytest==8.3.3\n",
    });
    const out = init(repo, "--verify-only");
    expect(out.code).toBe(0);
    expect(out.stdout).toContain(
      'add `verify_commands: { test_python: "python -m pytest" }` (or the command you use) under spec in .factory/runners/default.yaml',
    );
    expect(out.stdout).toContain(
      'create .factory/gates/tests_python.yaml: `apiVersion: factory/v1beta1`, `kind: Gate`, `metadata: { name: tests_python }` and `spec: { kind: command, run: "{{ runner.verify_commands.test_python }}", timeout: 30m, enforcement: hard_mandatory }`',
    );

    // Follow the printed steps.
    const runner = read(repo, ".factory/runners/default.yaml");
    expect(runner).not.toMatch(/^ {2}verify_commands:/m);
    repo.write({
      ".factory/runners/default.yaml": runner.replace(
        "  lifetime:",
        '  verify_commands: { test_python: "python -m pytest" }\n  lifetime:',
      ),
      ".factory/gates/tests_python.yaml": `apiVersion: factory/v1beta1
kind: Gate
metadata: { name: tests_python }
spec: { kind: command, run: "{{ runner.verify_commands.test_python }}", timeout: 30m, enforcement: hard_mandatory }
`,
      ".factory/workflows/verify.pull-request.yaml": read(
        repo,
        ".factory/workflows/verify.pull-request.yaml",
      ).replace("        - secret_scan\n", "        - secret_scan\n        - tests_python\n"),
    });
    const checked = await runAsync(["validate", "--json"], { cwd: repo.dir });
    const report = JSON.parse(checked.stdout);
    expect(report.problems).toEqual([]);
    expect(report.ok).toBe(true);
    const loaded = loadFactoryConfig(join(repo.dir, ".factory"));
    if (!loaded.ok || !loaded.config) throw new Error("the configuration did not load");
    const plan = await resolveVerifyPlan(loaded.config, "verify.pull-request");
    if (!plan.ok) throw new Error(plan.error);
    expect(plan.plan.gates.map((g) => g.name)).toContain("tests_python");
  });

  it("never suggests `pip install -e .` for plain pip with only pyproject.toml", () => {
    const repo = repoOf(PIP_PYPROJECT_REPO);
    const out = init(repo, "--verify-only");
    expect(out.code).toBe(0);
    const runner = read(repo, ".factory/runners/default.yaml");
    expect(runner).toContain("`pip install -r requirements.txt`");
    expect(runner).toContain("Never `pip install -e .`");
    expect(runner).not.toContain("(`pip install -e .`)");
    expect(out.stdout).toContain("Never `pip install -e .`");
    expect(out.stdout).not.toContain("with `pip install -e .`");
  });

  it("runs the generated setup line: copies every workspace's node_modules, overwrites nothing", () => {
    // --skip-old-files is GNU tar's; the runner images are Debian. bsdtar (macOS) lacks it.
    const tarVersion = execFileSync("tar", ["--version"], { encoding: "utf8" });
    if (!tarVersion.includes("GNU tar")) return;
    for (const [pm, files] of [
      ["npm", NPM_REPO],
      ["bun", BUN_REPO],
    ] as const) {
      const image = repoOf({
        "node_modules/left-pad/index.js": "image root\n",
        "packages/api/node_modules/zod/index.js": "image api\n",
        "packages/web/node_modules/react/index.js": "image web\n",
        "node_modules/.keep": "image keep\n",
      });
      const checkout = repoOf({
        "package.json": "{}\n",
        "packages/api/package.json": "{}\n",
        // A committed file the image also has: the checkout's copy stays.
        "node_modules/.keep": "committed\n",
      });
      const repo = repoOf(files);
      const setup = runnerStarter(detectStack(repo.dir)).setup;
      if (!setup) throw new Error(`${pm}: no setup line`);
      const deps = pm === "bun" ? "/opt/factory-ci" : "/opt/deps";
      expect(setup).toContain(`if [ -d ${deps} ]`);
      // The YAML's quoting gives back exactly this line, quotes and `\n` included.
      expect(init(repo, "--verify-only").code).toBe(0);
      const loaded = loadFactoryConfig(join(repo.dir, ".factory"));
      if (!loaded.ok || !loaded.config) throw new Error("the configuration did not load");
      expect(loaded.config.runners.default?.setup, pm).toEqual([setup]);

      execFileSync("/bin/sh", ["-c", setup.replaceAll(deps, image.dir)], { cwd: checkout.dir });
      expect(read(checkout, "node_modules/left-pad/index.js"), pm).toBe("image root\n");
      expect(read(checkout, "packages/api/node_modules/zod/index.js"), pm).toBe("image api\n");
      expect(read(checkout, "packages/web/node_modules/react/index.js"), pm).toBe("image web\n");
      expect(read(checkout, "node_modules/.keep"), pm).toBe("committed\n");
      expect(read(checkout, "packages/api/package.json"), pm).toBe("{}\n");

      // Without the image's folder it does nothing, and succeeds.
      const bare = repoOf({ "package.json": "{}\n" });
      execFileSync("/bin/sh", ["-c", setup.replaceAll(deps, join(image.dir, "missing"))], {
        cwd: bare.dir,
      });
      expect(existsSync(join(bare.dir, "node_modules"))).toBe(false);

      // Nor when the folder is there but holds no node_modules (a project with no dependencies).
      const noDeps = repoOf({ "package.json": "{}\n", "packages/api/package.json": "{}\n" });
      const empty = repoOf({});
      const result = spawnSync("/bin/sh", ["-c", setup.replaceAll(deps, noDeps.dir)], {
        cwd: empty.dir,
        encoding: "utf8",
      });
      expect(result.stderr, pm).toBe("");
      expect(result.status, pm).toBe(0);
      expect(readdirSync(empty.dir), pm).toEqual([]);
    }
  });

  it("fails the generated setup line when the image's node_modules can't be read", () => {
    const tarVersion = execFileSync("tar", ["--version"], { encoding: "utf8" });
    if (!tarVersion.includes("GNU tar")) return;
    // Root reads a mode 000 file anyway, so there is no failure to see.
    if (process.getuid?.() === 0) return;
    for (const [pm, files] of [
      ["npm", NPM_REPO],
      ["bun", BUN_REPO],
    ] as const) {
      const image = repoOf({
        "node_modules/ok/index.js": "readable\n",
        "node_modules/secret/index.js": "unreadable\n",
      });
      chmodSync(join(image.dir, "node_modules/secret/index.js"), 0o000);
      const checkout = repoOf({ "package.json": "{}\n" });
      const setup = runnerStarter(detectStack(repoOf(files).dir)).setup;
      if (!setup) throw new Error(`${pm}: no setup line`);
      const deps = pm === "bun" ? "/opt/factory-ci" : "/opt/deps";
      const run = (line: string) =>
        spawnSync("/bin/sh", ["-c", line.replaceAll(deps, image.dir)], { cwd: checkout.dir });
      // The first tar fails on the file; pipefail makes the step fail too.
      expect(run(setup).status, pm).not.toBe(0);
      // Without pipefail, the last tar's success would hide it.
      expect(run(setup.replace("bash -euo pipefail -c", "bash -eu -c")).status, pm).toBe(0);

      // A folder find can't search fails the step too.
      chmodSync(join(image.dir, "node_modules/secret/index.js"), 0o644);
      expect(run(setup).status, pm).toBe(0);
      image.write({ "packages/locked/package.json": "{}\n" });
      const locked = join(image.dir, "packages/locked");
      chmodSync(locked, 0o000);
      const status = run(setup).status;
      chmodSync(locked, 0o755); // so the folder can be removed
      expect(status, pm).not.toBe(0);
    }
  });

  it("keeps `factory baseline --isolation local` passing after init: setup is a no-op without the image", async () => {
    for (const files of [NPM_NO_DEPS_REPO, BUN_NO_DEPS_REPO]) {
      const repo = repoOf(files);
      expect(init(repo, "--verify-only").code).toBe(0);
      expect(read(repo, ".factory/runners/default.yaml")).toContain("setup:");
      repo.init();
      repo.commit("init");
      const out = await runAsync(["baseline", "--isolation", "local", "--json"], { cwd: repo.dir });
      expect(out.stderr).toBe("");
      const r = JSON.parse(out.stdout) as BaselineResult;
      expect(r.verdict).toBe("ready");
      expect(out.code).toBe(BASELINE_EXIT.ready);
      expect(r.gates.map((g) => [g.gate, g.result])).toContainEqual(["tests", "pass"]);
    }
  });

  it("never overwrites a file without --force", () => {
    const repo = repoOf(BUN_REPO);
    expect(init(repo, "--verify-only").code).toBe(0);
    const gate = join(repo.dir, ".factory/gates/diff_limits.yaml");
    const edited = readFileSync(gate, "utf8").replace("max_files: 40", "max_files: 12");
    writeFileSync(gate, edited);
    const settings = join(repo.dir, ".vscode/settings.json");
    writeFileSync(settings, '{ "editor.tabSize": 2 }\n');
    repo.remove(".factory/gates/tests.yaml");

    const again = init(repo, "--verify-only");
    expect(again.code).toBe(0);
    expect(readFileSync(gate, "utf8")).toBe(edited);
    expect(again.stdout).toContain(
      "  skipped   .factory/gates/diff_limits.yaml (exists; --force overwrites it)",
    );
    // Only the file that was missing is written.
    expect(again.stdout).toContain("  created   .factory/gates/tests.yaml");
    expect(again.stdout).toContain("  unchanged .factory/factory.yaml");
    expect(again.stdout).toMatch(/skipped {3}\.vscode\/settings\.json/);
    expect(readFileSync(settings, "utf8")).toBe('{ "editor.tabSize": 2 }\n');

    const forced = init(repo, "--verify-only", "--force");
    expect(forced.code).toBe(0);
    expect(forced.stdout).toContain("  updated   .factory/gates/diff_limits.yaml");
    expect(readFileSync(gate, "utf8")).toContain("max_files: 40");
    // --force merges the mapping into the settings and keeps what was there.
    const merged = JSON.parse(readFileSync(settings, "utf8"));
    expect(merged["editor.tabSize"]).toBe(2);
    expect(Object.keys(merged["yaml.schemas"])).toContain(
      "./.factory/.schemas/factory.schema.json",
    );
  });

  it("says so when there is nothing to write", () => {
    const repo = repoOf(GO_REPO);
    init(repo);
    const again = init(repo);
    expect(again.code).toBe(0);
    expect(again.stdout).toContain("Nothing was written");
    expect(again.stdout).not.toContain("created");
  });

  it("--dry-run writes nothing and reports what it would write", () => {
    const repo = repoOf(BUN_REPO);
    const before = tree(repo.dir);
    const out = init(repo, "--verify-only", "--dry-run");
    expect(out.code).toBe(0);
    expect(tree(repo.dir)).toEqual(before);
    expect(out.stdout).toContain("dry run: nothing is written");
    expect(out.stdout).toContain("  created   .factory/factory.yaml");
    expect(out.stdout).not.toContain("factory validate:");
  });

  it("--no-editor leaves .vscode alone; --json reports files, stack and validation", () => {
    const repo = repoOf(PYTHON_REPO);
    const out = init(repo, "--verify-only", "--no-editor", "--json");
    expect(out.code).toBe(0);
    expect(existsSync(join(repo.dir, ".vscode"))).toBe(false);
    const result = JSON.parse(out.stdout);
    expect(result).toMatchObject({
      ok: true,
      mode: "verify-only",
      dryRun: false,
      stack: { kind: "python", packageManager: "uv" },
      validation: { ok: true, problems: [] },
    });
    expect(result.files).toContainEqual({ path: ".factory/factory.yaml", action: "created" });
    expect(result.files.some((f: { path: string }) => f.path.startsWith(".vscode"))).toBe(false);
    expect(result.next.length).toBeGreaterThan(0);
  });

  it("exits 1 when the directory's own files make the result invalid", () => {
    const repo = repoOf({
      ...BUN_REPO,
      ".factory/gates/broken.yaml": "apiVersion: factory/v1beta1\nkind: Gate\n",
    });
    const out = init(repo, "--verify-only");
    expect(out.code).toBe(1);
    expect(out.stdout).toContain("factory validate: failed");
    expect(out.stdout).toContain(".factory/gates/broken.yaml");
  });

  it("starts every YAML file with its schema modeline", () => {
    const repo = repoOf(BUN_REPO);
    init(repo);
    const firstLine = (path: string) => read(repo, path).split("\n")[0];
    expect(firstLine(".factory/factory.yaml")).toBe(
      "# yaml-language-server: $schema=.schemas/factory.schema.json",
    );
    expect(firstLine(".factory/gates/tests.yaml")).toBe(
      "# yaml-language-server: $schema=../.schemas/gate.schema.json",
    );
    expect(firstLine(".factory/workflows/dev.issue-to-pr.yaml")).toBe(
      "# yaml-language-server: $schema=../.schemas/workflow-template.schema.json",
    );
    // Agents are Markdown with front matter; no modeline.
    expect(firstLine(".factory/agents/implement.md")).toBe("---");
    expect(firstLine(".factory/runners/default.yaml")).toBe(
      "# yaml-language-server: $schema=../.schemas/runner.schema.json",
    );
  });

  it("takes a directory argument and rejects a bad command line", () => {
    const repo = repoOf(GO_REPO);
    const out = run(["init", repo.dir, "--verify-only"], { cwd: "/", remoteUrl: NO_REMOTE });
    expect(out.code).toBe(0);
    expect(existsSync(join(repo.dir, ".factory/factory.yaml"))).toBe(true);

    expect(run(["init", "no/such/dir"], { cwd: repo.dir }).code).toBe(2);
    expect(parseArgs(["init", "--nope"])).toEqual({
      command: "error",
      message: "unknown option: --nope",
    });
    expect(parseArgs(["init", "a", "b"])).toMatchObject({ command: "error" });
    expect(parseArgs(["init", "--help"])).toEqual({ command: "help" });
    expect(parseArgs(["init", "--verify-only", "--force", "--dry-run"])).toMatchObject({
      command: "init",
      args: { verifyOnly: true, force: true, dryRun: true, editor: true, json: false },
    });
  });
});

describe("init helpers", () => {
  it("makes a schema-valid name from a directory name", () => {
    expect(factoryName("/tmp/Acme Web_App")).toBe("acme-web_app");
    expect(factoryName("/tmp/.hidden.")).toBe("hidden");
    expect(factoryName("/tmp/___")).toBe("factory");
    expect(factoryName(`/tmp/${"a".repeat(80)}`)).toHaveLength(63);
  });

  it("reads owner/name from GitHub remotes only", () => {
    expect(githubSlug("https://github.com/acme/web.git")).toBe("acme/web");
    expect(githubSlug("git@github.com:acme/web")).toBe("acme/web");
    expect(githubSlug("ssh://git@github.com/acme/web.git")).toBe("acme/web");
    expect(githubSlug("https://gitlab.com/acme/web.git")).toBeUndefined();
    expect(githubSlug("https://github.com/acme")).toBeUndefined();
    expect(githubSlug(undefined)).toBeUndefined();
  });

  it("explains lockfile generation instead of npm ci when an npm repo has no lockfile", () => {
    const repo = tempRepo({ "package.json": "{}" });
    const out = run(["init", repo.dir, "--verify-only", "--no-editor"], {
      cwd: repo.dir,
      remoteUrl: NO_REMOTE,
    });
    expect(out.code).toBe(0);
    const runner = readFileSync(join(repo.dir, ".factory/runners/default.yaml"), "utf8");
    expect(runner).toContain("no npm lockfile was found");
    expect(runner).toContain("npm install --package-lock-only");
    expect(existsSync(join(repo.dir, "package-lock.json"))).toBe(false);
  });

  it("explains lockfile generation when bun, pnpm, or yarn repos have no lockfile and keeps install commands when present", () => {
    const cases = [
      {
        pm: "bun@1.4.5",
        lockfile: "bun.lock",
        missingText: "no bun lockfile was found",
        expectedInstall: "bun install --frozen-lockfile",
      },
      {
        pm: "pnpm@9.0.0",
        lockfile: "pnpm-lock.yaml",
        missingText: "no pnpm lockfile was found",
        expectedInstall: "pnpm install --frozen-lockfile",
      },
      {
        pm: "yarn@1.22.22",
        lockfile: "yarn.lock",
        missingText: "no yarn lockfile was found",
        expectedInstall: "yarn install --frozen-lockfile",
      },
      {
        pm: "yarn@4.5.0",
        lockfile: "yarn.lock",
        missingText: "no yarn lockfile was found",
        expectedInstall: "yarn install --immutable",
      },
    ];

    for (const c of cases) {
      const noLock = repoOf({ "package.json": JSON.stringify({ packageManager: c.pm }) });
      const outNoLock = run(["init", noLock.dir, "--verify-only", "--no-editor"], {
        cwd: noLock.dir,
        remoteUrl: NO_REMOTE,
      });
      expect(outNoLock.code).toBe(0);
      const runnerNoLock = read(noLock, ".factory/runners/default.yaml");
      expect(runnerNoLock).toContain(c.missingText);
      expect(runnerNoLock).toContain(c.lockfile);
      expect(runnerNoLock).toContain(c.expectedInstall);

      const withLock = repoOf({
        "package.json": JSON.stringify({ packageManager: c.pm }),
        [c.lockfile]: "",
      });
      const outWithLock = run(["init", withLock.dir, "--verify-only", "--no-editor"], {
        cwd: withLock.dir,
        remoteUrl: NO_REMOTE,
      });
      expect(outWithLock.code).toBe(0);
      const runnerWithLock = read(withLock, ".factory/runners/default.yaml");
      expect(runnerWithLock).not.toContain(c.missingText);
      expect(runnerWithLock).toContain(`(\`${c.expectedInstall}\`)`);
    }
  });
});

describe("Agentrail setup", () => {
  it("opts in offline and validates the simulation before a run", async () => {
    const repo = repoOf(EMPTY_REPO);
    const job = 'Create a "trial" account';
    const out = await initFull(repo, "--agentrail-job", job);
    expect(out.code).toBe(0);
    const path = join(repo.dir, ".factory/gates/agentrail.yaml");
    const config = readFileSync(path, "utf8");
    expect(config).toContain(JSON.stringify(job));
    expect(config).toContain("enforcement: advisory");
    for (const name of ["verify.pull-request", "dev.issue-to-pr"])
      expect(readFileSync(join(repo.dir, `.factory/workflows/${name}.yaml`), "utf8")).toContain(
        "- agentrail",
      );
    writeFileSync(path, config.replace("enforcement: advisory", "enforcement: hard_mandatory"));
    expect(run(["validate"], { cwd: repo.dir }).code).toBe(1);
    writeFileSync(path, config.replace("target: deployed", "target: head"));
    expect(run(["validate"], { cwd: repo.dir }).code).toBe(1);
  });
  it("rejects an empty job", () => {
    expect(init(repoOf(EMPTY_REPO), "--agentrail-job", "  ").code).toBe(2);
  });
});
