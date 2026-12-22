/**
 * The files `factory init` writes, built from what was detected. They follow `examples/`
 * (factory.yaml, workflows/verify.pull-request.yaml, gates/, runners/), cut down to what a
 * repository needs on day one and filled in with its own commands.
 *
 * Without `--verify-only`, also the agent workflow: an issue intake source, a small overlay on the
 * built-in `dev.issue-to-pr@1` template (workflows/dev.issue-to-pr.yaml) with this repository's
 * gates, and the default agents (agents/*.md, embedded in @agentrail/agent-stage).
 *
 * Every gate is a file in `gates/`, so the two workflows share them and each one gets editor
 * completion on its own. `test/init.test.ts` checks that every combination validates with no
 * errors and no warnings, and that the agent workflow compiles.
 */
import { DEFAULT_AGENT_FILES, DEFAULT_AGENTS } from "@agentrail/agent-stage";
import type { Stack } from "./detect.ts";

export interface InitInput {
  /** The factory's `metadata.name`. */
  name: string;
  stack: Stack;
  /** "owner/name" on GitHub, when the origin remote says so. */
  repo: string | undefined;
  verifyOnly: boolean;
  agentrailJob?: string;
  /** What `factory import-symphony` takes from a WORKFLOW.md instead of the defaults below. */
  imported?: ImportedSettings;
}

export interface ImportedSettings {
  /** The label that starts a run. */
  label?: string;
  maxConcurrentRuns?: number;
  harness: string;
  /** The harness's command, which the runner image must hold. */
  cli: string;
}

export interface TemplateFile {
  /** Path inside `.factory/`, `/`-separated. */
  path: string;
  content: string;
}

const q = (s: string) => JSON.stringify(s);

/** The command gates a stack gets, in the order they run in a stage's list. */
function commandGates(stack: Stack): Array<{ name: string; command: string; enforcement: string }> {
  const { test, lint, typecheck } = stack.commands;
  const out: Array<{ name: string; command: string; enforcement: string }> = [];
  if (test) out.push({ name: "tests", command: "test", enforcement: "hard_mandatory" });
  if (typecheck)
    out.push({ name: "typecheck", command: "typecheck", enforcement: "hard_mandatory" });
  // A lint failure blocks, but a person can waive it with a written reason.
  if (lint) out.push({ name: "lint", command: "lint", enforcement: "soft_mandatory" });
  return out;
}

/** The gates of a change, in list order: static checks first, then commands. */
export function gateNames(stack: Stack): string[] {
  return [
    "protected_paths",
    "diff_limits",
    "secret_scan",
    ...commandGates(stack).map((g) => g.name),
    ...(stack.failToPass && stack.commands.test ? ["fail_to_pass"] : []),
  ];
}

const AGENT_BOTS = ["claude[bot]", "copilot-swe-agent[bot]", "chatgpt-codex-connector[bot]"];

function factoryYaml(input: InitInput): string {
  const label = input.imported?.label ?? "factory";
  const concurrent = input.imported?.maxConcurrentRuns ?? 2;
  const writtenBy = input.imported
    ? "factory import-symphony"
    : `factory init${input.verifyOnly ? " --verify-only" : ""}`;
  const verifySource = `      # Verify-only mode: the factory's gates on pull requests that an agent or a person opened.
      # A pull request matches on any listed label or any author; bot pull requests are the
      # point, so this source admits bots.
      - id: verify_prs
        type: github.pull_request
        filter:
${input.repo ? `          repos: [${q(input.repo)}]\n` : ""}          labels: ["factory:verify"]
          authors: [${AGENT_BOTS.map(q).join(", ")}]
        admission: { ignore_bots: false }
        workflow: verify.pull-request`;
  const issueSource = `      # An issue ${input.imported ? "with this label" : "labelled `factory`"} becomes a run of dev.issue-to-pr (workflows/dev.issue-to-pr.yaml).
      # The person who adds the label must have write access to the repository or more; bots are
      # ignored. An issue that isn't admitted gets a comment saying why, and every event is
      # recorded with why it matched or didn't.
      - id: issues
        type: github.issue_labeled
        filter:
${input.repo ? `          repos: [${q(input.repo)}]\n` : ""}          label: ${input.imported ? q(label) : label}
        admission: { requester_roles: [write], ignore_bots: true, on_rejected: notify_requester }
        workflow: dev.issue-to-pr
`;
  const defaults = input.verifyOnly
    ? `  defaults:
    runner: default
`
    : `  # What a run gets unless its workflow or stage says otherwise: the runner and the agent
  # harness. A run's own limits are in workflows/dev.issue-to-pr.yaml.
  defaults:
    runner: default
    permissions: read_only
    harness: ${input.imported?.harness ?? "claude-code"}

  # Across all runs: a daily spending cap enforced at run admission; per-run limits are in
  # workflows/dev.issue-to-pr.yaml.
  budgets:
    daily: { max_cost_usd: 50 }
    max_concurrent_runs: ${concurrent}
`;
  return `# The factory for ${input.name}: which events start work, where it runs, and the defaults.
# Written by \`${writtenBy}\`. Edit it, then run \`factory validate\` and \`factory plan\`.
apiVersion: factory/v1beta1
kind: Factory
metadata:
  name: ${input.name}
spec:
  intake:
    sources:
${input.verifyOnly ? "" : issueSource}${verifySource}

  # Where sandboxes run: Docker on the machine that runs the factory.
  pools:
    local:
      providers: [{ type: docker, isolation: container }]
      max_concurrent_runs: ${concurrent}

  # First match wins. Exactly one entry is the default.
  routing:
    - { default: local }

${defaults}`;
}

function gateList(names: string[], indent: string): string {
  return names.map((n) => `${indent}- ${n}`).join("\n");
}

function selectedGates(input: InitInput) {
  const names = gateNames(input.stack);
  if (input.agentrailJob) names.push("agentrail");
  return names;
}

function verifyWorkflow(input: InitInput): string {
  return `# Verify-only mode: the factory's gates on a pull request that another agent or a person
# opened. The \`verify_prs\` intake source in factory.yaml picks the pull requests; this
# workflow's one stage is the gate pass.
#
# The configuration is read from the pull request's base revision, never its head, so a pull
# request can't remove the gates it is judged by. Each gate is a file in ../gates/.
apiVersion: factory/v1beta1
kind: WorkflowTemplate
metadata:
  name: verify.pull-request
  domain: software
  version: 1
  description: The factory's gates on a pull request from any agent or person.
spec:
  stages:
    - id: verify
      kind: gate
      gates:
${gateList(selectedGates(input), "        ")}

  # Two more gates worth adding once they have what they need. Define each under \`gates:\` here
  # (or as a file in ../gates/) and add its name to the stage's list.
  #
  # Wait for this repository's own CI. Name the checks: branch protection may also require
  # "Factory gates", and this gate must not wait on itself.
  #   required_checks:
  #     { kind: builtin.required_checks, checks: ["<your CI check>"], timeout: 45m, enforcement: hard_mandatory }
  #
  # A model's review against a rubric you write (rubrics/code.md), by a model from a different
  # vendor than the author's. It needs a judge model configured; see \`factory gate run\`.
  #   ai_review:
  #     { kind: llm_judge, rubric: rubrics/code.md, model: "openai/*", enforcement: advisory }
`;
}

function devWorkflow(input: InitInput): string {
  const gates = selectedGates(input);
  const commandNote = gates.some((g) => ["tests", "typecheck", "lint"].includes(g))
    ? " The commands they run are in\n      # ../runners/default.yaml (verify_commands), filled in from what `factory init` found."
    : " No test, lint or type-check command was\n      # found: add them to ../runners/default.yaml, then add their gates here.";
  return `# Issue to pull request, for this repository. It extends the built-in template
# dev.issue-to-pr@1, and only says what differs from it: maps merge by key, stages by \`id\`.
# \`factory explain dev.issue-to-pr\` prints the whole workflow and where each value comes from.
#
#   triage     an agent classifies the issue and sets its risk (low, medium, high)
#   plan       for medium and high risk, an agent writes a short plan...
#   plan_review  ...that the requester approves before any code is written
#   implement  an agent changes the code in a sandbox; the gates below check it, and a failing
#              gate goes back to the agent with what failed, at most twice
#   open_pr    the factory opens a draft pull request
#   review     a person approves exactly the change the gates checked
#   merge      the factory merges it
#
# The agents are Markdown files in ../agents/ (triage.md, plan.md, implement.md): edit them to
# change what each agent does. \`factory simulate --title "…"\` walks this workflow without running
# anything.
#
# This is version 2 so it doesn't replace the built-in version 1 it extends; a run uses the
# highest version.
apiVersion: factory/v1beta1
kind: WorkflowTemplate
metadata:
  name: dev.issue-to-pr
  domain: software
  version: 2
  description: An issue, triaged, planned when risky, implemented by an agent, gated, reviewed and merged.
extends: dev.issue-to-pr@1
spec:
  # The limits a run stops at: dollars, minutes of agent time (not time waiting for you), and how
  # many times a failing gate goes back to the agent. They're here, not in factory.yaml, because a
  # workflow's own defaults override the factory's, and the template sets all three.
  defaults:
    limits: { max_cost_usd: 15, max_minutes: 60, max_gate_retries: 2 }

  stages:
    - id: implement
      # The gates the change must pass, cheapest first.${commandNote}
      gates:
${gateList(gates, "        ")}
      # The template has two more, left out until they have what they need:
      #   required_checks  waits for this repository's CI. Name the checks in spec.gates:
      #                      required_checks: { checks: ["<your CI check>"] }
      #   ai_review        a review against rubrics/code.md by a model from a different vendor
      #                    than the agent's; it needs a judge model configured.

  # The template's protected_paths gate lists .factory/** and .github/workflows/**; this adds
  # the globs in ../policy/protected-paths.txt, which the verify.pull-request workflow uses too.
  gates:
    protected_paths: { paths_file: policy/protected-paths.txt }

  # Solo mode. You label the issue and you review the agent's change, so the reviews can't
  # exclude the requester or the run's initiator: that would be you. The agent, and the bot that
  # pushed for it, still never approve. High risk needs one approver here instead of two. On a
  # team, delete this block: the template's reviews then exclude the requester and the initiator,
  # and high risk needs two approvers.
  approvals:
    review: { exclude: [agent, last_pusher] }
    review_high: { count: 1, exclude: [agent, last_pusher] }
`;
}

function gateFiles(input: InitInput): TemplateFile[] {
  const files: TemplateFile[] = [
    {
      path: "gates/protected_paths.yaml",
      content: `# Fails any change that touches a protected path. The globs are in ../policy/protected-paths.txt.
apiVersion: factory/v1beta1
kind: Gate
metadata: { name: protected_paths }
spec:
  kind: builtin.protected_paths
  paths_file: policy/protected-paths.txt
  enforcement: hard_mandatory
`,
    },
    {
      path: "gates/diff_limits.yaml",
      content: `# Caps the size of a change, so a person can still review it. Waivable with a written reason.
apiVersion: factory/v1beta1
kind: Gate
metadata: { name: diff_limits }
spec:
  kind: builtin.diff_limits
  max_files: 40
  max_lines: 1500
  enforcement: soft_mandatory
`,
    },
    {
      path: "gates/secret_scan.yaml",
      content: `# The change contains no secrets. Keep this hard_mandatory.
apiVersion: factory/v1beta1
kind: Gate
metadata: { name: secret_scan }
spec:
  kind: builtin.secret_scan
  enforcement: hard_mandatory
`,
    },
  ];
  for (const gate of commandGates(input.stack)) {
    files.push({
      path: `gates/${gate.name}.yaml`,
      content: `# Runs the runner's \`${gate.command}\` command in a fresh sandbox built from the change. Exit code 0 passes.
# The command itself is in ../runners/default.yaml (verify_commands.${gate.command}).
apiVersion: factory/v1beta1
kind: Gate
metadata: { name: ${gate.name} }
spec:
  kind: command
  run: "{{ runner.verify_commands.${gate.command} }}"
  timeout: 30m
  enforcement: ${gate.enforcement}
`,
    });
  }
  if (gateNames(input.stack).includes("fail_to_pass"))
    files.push({
      path: "gates/fail_to_pass.yaml",
      content: `# New or changed tests must fail on the base and pass on the change: a test that passes either
# way proves nothing about the change. Waivable with a written reason.
apiVersion: factory/v1beta1
kind: Gate
metadata: { name: fail_to_pass }
spec:
  kind: builtin.fail_to_pass
  timeout: 20m
  enforcement: soft_mandatory
`,
    });
  if (input.agentrailJob)
    files.push({
      path: "gates/agentrail.yaml",
      content: `# Runs against the deployed product and uses Agentrail execution quota.
# Set AGENTRAIL_API_KEY on the coordinator. Never store it in this file.
apiVersion: factory/v1beta1
kind: Gate
metadata: { name: agentrail }
spec:
  kind: builtin.agentrail_simulation
  enforcement: advisory
  timeout: 15m
  with:
    target: deployed
    surface: web_app
    job: ${q(input.agentrailJob)}
`,
    });
  return files;
}

const DEFAULT_IMAGES: Partial<Record<Stack["kind"], string>> = {
  // The verifier's own base image: Python 3.13, which is also what its process wrapper needs.
  python: "python:3.13-slim",
};

/**
 * The image the generated runner names, whether the repository has to build it, and the tag to
 * build it as (the image itself, unless the runner names a stock image).
 */
export function runnerImage(input: InitInput): {
  image: string;
  placeholder: boolean;
  tag: string;
} {
  const tag = `${input.name}-factory-runner:latest`;
  const stock = DEFAULT_IMAGES[input.stack.kind];
  return stock ? { image: stock, placeholder: false, tag } : { image: tag, placeholder: true, tag };
}

/** A starter Dockerfile in the software-factory repository, and what the runner needs with it. */
export interface RunnerStarter {
  /** Its path in the software-factory repository; undefined when there is none for the stack. */
  file: string | undefined;
  /** The stack, as the next steps name it. */
  label: string;
  /** Where the image holds the installed node_modules, which `setup` copies from. */
  deps: string | undefined;
  /**
   * Copies the dependencies the image installed into each checkout. It does nothing when the
   * image doesn't have them, so `factory baseline --isolation local` still runs on this machine.
   */
  setup: string | undefined;
}

/**
 * Copies every node_modules tree under `dir` (the root's and each workspace's) into the checkout
 * at the same paths. It does nothing when `dir` is missing or holds no node_modules, and never
 * overwrites a file the checkout already has (GNU tar's --skip-old-files: the runner images are
 * Debian). bash's errexit and pipefail make a failing find or either tar fail the step.
 */
export function copyNodeModules(dir: string): string {
  return `if [ -d ${dir} ]; then bash -euo pipefail -c 'dirs=$(cd ${dir} && find . -name node_modules -prune -type d); [ -z "$dirs" ] || (cd ${dir} && printf "%s\\n" "$dirs" | tar -cf - -T -) | tar -xf - --skip-old-files'; fi`;
}

/** The starter Dockerfile for a stack (action/runner/ in the software-factory repository). */
export function runnerStarter(stack: Stack): RunnerStarter {
  switch (stack.kind) {
    case "node":
      return stack.packageManager === "bun"
        ? {
            file: "action/runner/Dockerfile",
            label: "Bun",
            deps: "/opt/factory-ci",
            setup: copyNodeModules("/opt/factory-ci"),
          }
        : {
            file: "action/runner/Dockerfile.node",
            label: "Node",
            deps: "/opt/deps",
            setup: copyNodeModules("/opt/deps"),
          };
    case "python":
      return {
        file: "action/runner/Dockerfile.python",
        label: "Python",
        deps: undefined,
        setup: undefined,
      };
    case "go":
      return {
        file: "action/runner/Dockerfile.go",
        label: "Go",
        deps: undefined,
        setup: undefined,
      };
    case "rust":
      return {
        file: "action/runner/Dockerfile.rust",
        label: "Rust",
        deps: undefined,
        setup: undefined,
      };
    default:
      return { file: undefined, label: stack.kind, deps: undefined, setup: undefined };
  }
}

/** Why there is no install command, and how to get one; undefined when there is one. */
export function missingInstallNote(stack: Stack): string | undefined {
  if (stack.commands.install) return undefined;
  if (stack.kind === "rust")
    return "no Cargo.lock was found; run `cargo generate-lockfile` and commit `Cargo.lock` before building the image, then fetch with `cargo fetch --locked`";
  if (stack.kind === "python" && stack.packageManager === "pip")
    return "no requirements file was found; list pyproject.toml's third-party dependencies (and test extras) in requirements.txt and install them with `pip install -r requirements.txt`. Never `pip install -e .`: the tests would import that stale copy of your package, not the checkout under test";
  if (stack.kind !== "node") return undefined;
  switch (stack.packageManager) {
    case "npm":
      return "no npm lockfile was found; run `npm install --package-lock-only` and commit `package-lock.json` before building the image, then install with `npm ci`";
    case "bun":
      return "no bun lockfile was found; run `bun install --lockfile-only` and commit `bun.lock` before building the image, then install with `bun install --frozen-lockfile`";
    case "pnpm":
      return "no pnpm lockfile was found; run `pnpm install --lockfile-only` and commit `pnpm-lock.yaml` before building the image, then install with `pnpm install --frozen-lockfile`";
    case "yarn": {
      const yarnMatch = stack.evidence
        .map((line) => /packageManager:\s*yarn@(\d+)/.exec(line))
        .find((m) => m !== null);
      const yarnInstall =
        yarnMatch && Number(yarnMatch[1]) >= 2
          ? "yarn install --immutable"
          : "yarn install --frozen-lockfile";
      return `no yarn lockfile was found; generate and commit \`yarn.lock\` before building the image, then install with \`${yarnInstall}\``;
    }
    default:
      return undefined;
  }
}

function runnerYaml(input: InitInput): string {
  const { stack } = input;
  const commands = (["build", "test", "lint", "typecheck"] as const).flatMap((name) => {
    const command = stack.commands[name];
    return command ? [`    ${name}: ${q(command)}`] : [];
  });
  const { image, placeholder } = runnerImage(input);
  const environment = stack.devcontainer
    ? `  # This repository's devcontainer. The verifier can't build a devcontainer yet: build an image
  # from it (\`devcontainer build --workspace-folder . --image-name ${runnerImage(input).tag}\`)
  # and replace this line with \`environment: { image: "${runnerImage(input).tag}" }\`.
  environment: { devcontainer: ${q(stack.devcontainer)} }`
    : placeholder
      ? `  # Build this image yourself and keep the name in step with it. See the note above.
  environment: { image: ${q(image)} }`
      : `  environment: { image: ${q(image)} }`;
  const starter = runnerStarter(stack);
  // A devcontainer image needs it too: the checkout has no node_modules of its own.
  const setup = starter.setup
    ? `  # Copies the dependencies the image installed into each checkout, when it has them.
  setup:
    - ${q(starter.setup)}
`
    : "";
  const verify =
    commands.length > 0
      ? `  # The commands the gates in ../gates/ run, as \`{{ runner.verify_commands.<name> }}\`.
  verify_commands:
${commands.join("\n")}`
      : `  # No test, lint or type-check command was found. Add them here, for example
  #   verify_commands: { test: "make test" }
  # then add a \`command\` gate that runs \`{{ runner.verify_commands.test }}\` (see the README).`;
  const found = stack.evidence.map((e) => `#   ${e}`).join("\n");
  const missingInstall = missingInstallNote(stack);
  const installed = missingInstall
    ? `the installed dependencies (${missingInstall})`
    : `the installed dependencies${stack.commands.install ? ` (\`${stack.commands.install}\`)` : ""}`;
  const needs = input.verifyOnly
    ? `# The sandbox has no network and no credentials. So the image must already hold the toolchain,
# ${installed} and Python 3.12+, which the sandbox's
# process wrapper needs. Build it from the base branch, outside the sandbox;
# ${starter.file ? `${starter.file} in the software-factory repository is a worked example.` : "`factory init` printed the steps."}`
    : `# The sandbox has no network and no credentials. So the image must already hold the toolchain,
# ${installed} and Python 3.12+, which the sandbox's
# process wrapper needs, and, because the agents run in it too, git and the \`${input.imported?.cli ?? "claude"}\` CLI at a
# pinned version. Build it from the base branch, outside the sandbox. In the software-factory
# repository, action/runner/Dockerfile.agent is a worked example for agents${starter.file ? `, and\n# ${starter.file} one for the gates alone` : ""}.`;
  return `# The sandbox the gates${input.verifyOnly ? "" : " and the agents"} run in. Written by \`factory init\` from what it found here:
${found}
#
${needs}
apiVersion: factory/v1beta1
kind: Runner
metadata: { name: default }
spec:
${environment}
  resources: { cpu: 2, memory_gb: 4 }
  isolation: [container]
${setup}${verify}
  lifetime: { ttl: 1h }
`;
}

const PROTECTED_PATHS = `# One glob per line, relative to the repository root. The protected_paths gate fails any
# change that touches one of these, so a person has to make it.
.factory/**
.github/workflows/**
`;

/** Every file under `.factory/`, in the order they are reported. */
export function initFiles(input: InitInput): TemplateFile[] {
  return [
    { path: "factory.yaml", content: factoryYaml(input) },
    { path: "workflows/verify.pull-request.yaml", content: verifyWorkflow(input) },
    ...(input.verifyOnly
      ? []
      : [
          { path: "workflows/dev.issue-to-pr.yaml", content: devWorkflow(input) },
          ...DEFAULT_AGENTS.map((name) => ({
            path: `agents/${name}.md`,
            content: DEFAULT_AGENT_FILES[name],
          })),
        ]),
    ...gateFiles(input),
    { path: "policy/protected-paths.txt", content: PROTECTED_PATHS },
    { path: "runners/default.yaml", content: runnerYaml(input) },
  ];
}
