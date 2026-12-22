/**
 * `factory init`: writes `.factory/` for a repository from what is detected in it (detect.ts,
 * init-templates.ts), with the JSON Schemas and the editor mapping (editor.ts), and validates
 * the result.
 *
 * It never changes a file that exists unless `--force` is given: an existing file is reported
 * as skipped, and the rest are still written, so running it again after deleting one file
 * restores just that file. It reads files and runs nothing but `git config` (for the origin
 * remote); no network.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import cliPackage from "../package.json" with { type: "json" };
import { defaultSeams } from "./defaults.ts";
import { detectStack, type Stack, type StackKind } from "./detect.ts";
import { vscodeSettings, withModeline } from "./editor.ts";
import { formatHuman, problemJson } from "./format.ts";
import type { InitArgs } from "./init-args.ts";
import { initFiles, missingInstallNote, runnerImage, runnerStarter } from "./init-templates.ts";
import {
  type CommandRuntime,
  editorOutcome,
  type FileOutcome,
  outcomeLine,
  writeSchemas,
} from "./schemas-cmd.ts";
import type { Seams } from "./seams.ts";
import { type ValidationReport, validateAndCompile, validateFactory } from "./validate.ts";

export interface InitRuntime extends CommandRuntime {
  seams?: Seams;
  /** The origin remote's URL for a directory (default: asks git). Injected in tests. */
  remoteUrl?: (dir: string) => string | undefined;
}

/** A name the schemas accept (`Name` in common.schema.json), from a directory name. */
export function factoryName(dir: string): string {
  const name = basename(resolve(dir))
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, 63)
    .replace(/([a-z0-9])[^a-z0-9]+$/, "$1");
  return name === "" ? "factory" : name;
}

export function gitRemote(dir: string): string | undefined {
  try {
    return execFileSync("git", ["-C", dir, "config", "--get", "remote.origin.url"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" },
    }).trim();
  } catch {
    return undefined;
  }
}

/** "owner/name" when the URL is a github.com remote. */
export function githubSlug(url: string | undefined): string | undefined {
  const m =
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(
      (url ?? "").trim(),
    );
  return m ? `${m[1]}/${m[2]}` : undefined;
}

export interface InitResult {
  ok: boolean;
  root: string;
  mode: "verify-only" | "full";
  dryRun: boolean;
  stack: Stack;
  files: FileOutcome[];
  /** Null on a dry run, when nothing was written to validate. */
  validation: ValidationReport | null;
  next: string[];
}

/** A file in the software-factory repository at the release this CLI was built from. */
export function starterUrl(file: string, version: string = cliPackage.version): string {
  return `https://raw.githubusercontent.com/agentrail-co/software-factory/v${version}/${file}`;
}

// Continuation lines of a step: prose under the step's text, commands indented past it.
const TEXT = "\n     ";
const CMD = "\n       ";

/**
 * How to get Yarn into the npm-only starter. `npm install -g yarn` is Yarn 1, which refuses a
 * repository that declares Yarn 2 or later; and Yarn 2+ makes no node_modules by default.
 */
function yarnTool(stack: Stack): string {
  const declared = stack.evidence
    .map((line) => /packageManager:\s*yarn@(\d+)((?:\.\d+)*(?:-[\w.]+)?)/.exec(line))
    .find((m) => m !== null);
  const berry = declared
    ? Number(declared[1]) >= 2
    : stack.commands.install === "yarn install --immutable";
  if (!berry) return " (the starter has npm only: add `RUN npm install -g yarn` first)";
  const version = declared ? `@${declared[1]}${declared[2]}` : "";
  return ` (the starter has npm only: add \`RUN npm install -g @yarnpkg/cli-dist${version}\` first; copy .yarnrc.yml too, and set \`nodeLinker: node-modules\` in it, since Yarn's default creates no node_modules; if it sets \`yarnPath\`, also copy that file, usually under .yarn/releases/, or \`yarn install\` fails)`;
}

/** What to change in the starter Dockerfile so it installs this repository's dependencies. */
function starterEdit(stack: Stack): string {
  const note = missingInstallNote(stack);
  const install = stack.commands.install;
  if (stack.kind === "rust")
    return note
      ? `Uncomment its \`cargo fetch --locked\` lines, which need a committed Cargo.lock: ${note}`
      : "Uncomment its `cargo fetch --locked` lines (they bind-mount the repository, so cargo sees every workspace manifest)";
  if (stack.kind === "go")
    return stack.lockfile === "go.sum"
      ? "Uncomment its two lines that copy go.mod and go.sum and run `go mod download`"
      : "Uncomment its two lines, copying only go.mod (`COPY go.mod ./`: there is no go.sum), and run `go mod download`";
  if (stack.kind === "python") {
    const tool =
      stack.packageManager && stack.packageManager !== "pip"
        ? ` (the starter has pip only: install ${stack.packageManager} in it first)`
        : "";
    return `Edit its install lines to install your third-party dependencies${install ? ` with \`${install}\`` : ""}${tool}${note ? `: ${note}` : ""}`;
  }
  if (stack.packageManager === "bun")
    return note
      ? `It installs every package.json and bun.lock with \`bun install --frozen-lockfile\`, so it needs the lockfile: ${note}`
      : stack.lockfile === "bun.lockb"
        ? "It installs every package.json and bun.lock with `bun install --frozen-lockfile`, and copies only bun.lock, which this repository doesn't have: first run `bun install --save-text-lockfile --frozen-lockfile --lockfile-only` and commit bun.lock"
        : "It installs every package.json and bun.lock with `bun install --frozen-lockfile`; nothing to edit";
  const tool =
    stack.packageManager === "pnpm"
      ? " (the starter has npm only: add `RUN npm install -g pnpm` first)"
      : stack.packageManager === "yarn"
        ? yarnTool(stack)
        : "";
  const workspaces = `; in a workspace repository, also copy each workspace's package.json${stack.packageManager === "pnpm" ? " and pnpm-workspace.yaml" : ""}, at the same paths`;
  return note
    ? `Uncomment its install lines${tool}: ${note}${workspaces}`
    : `Uncomment its install lines so they copy package.json and your lockfile and run \`${install}\`${tool}${workspaces}`;
}

/** For a stack with no starter Dockerfile: what to put in one. */
function writtenDockerfile(stack: Stack): string {
  const tool = (stack.commands.test ?? "").split(" ")[0] ?? "";
  const [toolchain, prefetch] =
    stack.packageManager === "maven"
      ? ["a JDK and Maven", `\`${tool} dependency:go-offline\``]
      : stack.packageManager === "gradle"
        ? ["a JDK and Gradle", `one \`${stack.commands.build ?? `${tool} build`}\``]
        : stack.kind === "ruby"
          ? ["Ruby and Bundler", `\`${stack.commands.install ?? "bundle install"}\``]
          : ["your toolchain", "your install command"];
  return `There's no starter Dockerfile for this stack, so write .factory/runner.Dockerfile: start from an image with Python 3.12+ (the sandbox's process wrapper needs it), such as python:3.13-slim; install git and ${toolchain}; and fetch the dependencies at build time with ${prefetch}, since the sandbox has no network.`;
}

/** The first step: how to get the runner image the gates need. */
function imageStep(
  stack: Stack,
  image: { image: string; placeholder: boolean; tag: string },
  verifyOnly: boolean,
): string {
  const starter = runnerStarter(stack);
  if (stack.devcontainer) {
    const deps = starter.deps
      ? `, into ${starter.deps} (the runner's setup step copies the node_modules there into each checkout, with bash and GNU tar, which the image also needs)`
      : "";
    return `Warning: the verifier can't build a devcontainer. Until \`environment.image\` in .factory/runners/default.yaml names a prebuilt image, the gates that need the sandbox (tests, lint, typecheck, secret_scan) can't run, in \`factory baseline\` and pull request verification, with --isolation docker and --isolation local alike. Build one with the Dev Container CLI (npm install -g @devcontainers/cli):${CMD}devcontainer build --workspace-folder . --image-name ${image.tag}${TEXT}then replace the environment line with \`environment: { image: "${image.tag}" }\`. A devcontainer build doesn't run postCreateCommand (or the other lifecycle commands), so install the dependencies in the devcontainer's Dockerfile${deps}; the image also needs git and Python 3.12+${verifyOnly ? "" : ", and, since the agents run in it too, the `claude` CLI (action/runner/Dockerfile.agent in the software-factory repository is a worked example)"}.`;
  }
  const build = `docker build -f .factory/runner.Dockerfile -t ${image.tag} .`;
  let step: string;
  if (starter.file) {
    const ignore =
      stack.kind === "node"
        ? ".git and node_modules"
        : stack.kind === "python"
          ? ".git and .venv"
          : stack.kind === "rust"
            ? ".git and target"
            : ".git";
    step = `Build the runner image ${image.tag} from the ${starter.label} starter, ${starter.file} in the software-factory repository (it isn't in yours):${CMD}curl -fsSL -o .factory/runner.Dockerfile ${starterUrl(starter.file)}${TEXT}${starterEdit(stack)}. Add a .dockerignore with ${ignore}, then from the repository root:${CMD}${build}`;
    if (starter.setup)
      step += `${TEXT}The runner's setup step copies the image's node_modules trees (the root's and each workspace's) into each checkout when the image has them, without overwriting committed files.`;
  } else
    step = `Build the runner image ${image.tag}. ${writtenDockerfile(stack)} Then from the repository root:${CMD}${build}`;
  if (!image.placeholder)
    step += `${TEXT}Then set \`environment.image\` in .factory/runners/default.yaml to "${image.tag}" (it is ${image.image} now, which has none of your dependencies).`;
  if (!verifyOnly)
    step += `${TEXT}The agents run in this image too: add git, the \`claude\` CLI at a pinned version and a non-root user, as action/runner/Dockerfile.agent does (${starterUrl("action/runner/Dockerfile.agent")}).`;
  return step;
}

/** An example test command for a stack `factory init` found but did not use. */
const OTHER_TEST: Record<StackKind, string> = {
  node: "npm test",
  python: "python -m pytest",
  go: "go test ./...",
  rust: "cargo test",
  jvm: "mvn test",
  ruby: "bundle exec rake test",
  unknown: "make test",
};

/** For a stack found beside the one used: how to gate it too. */
function otherStackStep(stack: Stack, kind: StackKind, verifyOnly: boolean): string {
  const name = `tests_${kind}`;
  const command = `test_${kind}`;
  // The runner has a verify_commands map only when init found a command to put in it.
  const { build, test, lint, typecheck } = stack.commands;
  const commandLine =
    build || test || lint || typecheck
      ? `add \`${command}: "${OTHER_TEST[kind]}"\` (or the command you use) under verify_commands in .factory/runners/default.yaml`
      : `add \`verify_commands: { ${command}: "${OTHER_TEST[kind]}" }\` (or the command you use) under spec in .factory/runners/default.yaml`;
  const gate = stack.commands.test
    ? `copy .factory/gates/tests.yaml to .factory/gates/${name}.yaml, and in the copy set \`metadata: { name: ${name} }\` and \`run: "{{ runner.verify_commands.${command} }}"\` (validate fails if the name stays \`tests\`)`
    : `create .factory/gates/${name}.yaml: \`apiVersion: factory/v1beta1\`, \`kind: Gate\`, \`metadata: { name: ${name} }\` and \`spec: { kind: command, run: "{{ runner.verify_commands.${command} }}", timeout: 30m, enforcement: hard_mandatory }\``;
  const workflows = verifyOnly
    ? ".factory/workflows/verify.pull-request.yaml"
    : ".factory/workflows/verify.pull-request.yaml and the implement stage in .factory/workflows/dev.issue-to-pr.yaml";
  return `Also found ${kind}, not used: init wrote gates only for ${stack.kind}. To gate ${kind} too:${CMD}- ${commandLine};${CMD}- ${gate};${CMD}- add ${name} to the gate list in ${workflows};${CMD}- install ${kind}'s toolchain and dependencies in the runner image.`;
}

function nextSteps(
  stack: Stack,
  image: { image: string; placeholder: boolean; tag: string },
  verifyOnly: boolean,
) {
  const steps: string[] = [imageStep(stack, image, verifyOnly)];
  if (!stack.commands.test)
    steps.push(
      "No test command was found. Add `verify_commands.test` to .factory/runners/default.yaml and a `tests` gate in .factory/gates/ (kind: command), then list it in the workflow.",
    );
  for (const kind of stack.alsoFound) steps.push(otherStackStep(stack, kind, verifyOnly));
  steps.push(
    "Run `factory baseline`: it runs the command gates once on this commit in the verifier's sandbox, so you see whether the runner image can run them and whether they already fail.",
  );
  steps.push("Review .factory/, then commit it. `factory plan` shows what a later change changes.");
  if (verifyOnly) {
    steps.push(
      "Run the gates on pull requests: `factory github-app create`, then `factory up --verify`; or copy action/examples/factory-gates.yml into .github/workflows/.",
    );
    steps.push("Label a pull request `factory:verify` (agent bot authors match without a label).");
    return steps;
  }
  steps.push(
    '`factory simulate --title "Fix the typo in the README"` walks dev.issue-to-pr without running anything; add `--scenario` to try a gate failure or a plan approval.',
  );
  // The default preset (1a) only reads pull requests; agents push branches and open them.
  steps.push(
    "Create the factory's GitHub App and install it on this repository: `factory github-app create --preset 1b`.",
  );
  // Plain `factory up` serves the web app without running agent work.
  steps.push(
    "Start the factory with agents: `factory up --agents`, with ANTHROPIC_API_KEY in its environment and Docker running. It prints the web app's address.",
  );
  steps.push(
    "Label an issue `factory`. Approve the plan (medium and high risk) and the change in the web app; the factory opens the pull request and merges it.",
  );
  return steps;
}

/**
 * `factory init`. The result is validated with `validateFactory`; `initAsync` (what the binary
 * runs) also compiles the agent workflow, as `factory validate` does.
 */
export function runInit(args: InitArgs, rt: InitRuntime): InitResult | string {
  const root = resolve(rt.cwd, args.dir ?? ".");
  if (!existsSync(root) || !statSync(root).isDirectory())
    return `not a directory: ${args.dir ?? "."}`;
  const stack = detectStack(root);
  const name = factoryName(root);
  const repo = githubSlug((rt.remoteUrl ?? gitRemote)(root));
  const input = {
    name,
    stack,
    repo,
    verifyOnly: args.verifyOnly,
    ...(args.agentrailJob && { agentrailJob: args.agentrailJob }),
  };
  const factoryDir = join(root, ".factory");
  const write = !args.dryRun;

  const files: FileOutcome[] = [];
  for (const file of initFiles(input)) {
    const abs = join(factoryDir, file.path);
    const path = `.factory/${file.path}`;
    const content = withModeline(file.content, file.path);
    const current = existsSync(abs) ? readFileSync(abs, "utf8") : undefined;
    if (current === content) files.push({ path, action: "unchanged" });
    else if (current !== undefined && !args.force)
      files.push({ path, action: "skipped", why: "exists; --force overwrites it" });
    else {
      if (write) {
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, content);
      }
      files.push({ path, action: current === undefined ? "created" : "updated" });
    }
  }
  files.push(
    ...writeSchemas(factoryDir, ".factory", { overwrite: args.force, write }).map((f) =>
      // On a dry run the schemas report what is missing; say it the way the other files do.
      f.action === "missing"
        ? { ...f, action: "created" as const }
        : f.action === "stale"
          ? args.force
            ? { ...f, action: "updated" as const }
            : { ...f, action: "skipped" as const, why: "exists and differs; --force overwrites it" }
          : f,
    ),
  );
  if (args.editor)
    files.push(editorOutcome(vscodeSettings(root, factoryDir, { merge: args.force, write })));

  const validation =
    write && existsSync(factoryDir)
      ? validateFactory({ dir: factoryDir, cwd: root, seams: rt.seams ?? defaultSeams() })
      : null;
  const next = nextSteps(stack, runnerImage(input), args.verifyOnly);
  if (args.agentrailJob) {
    const existing = files.some(
      (f) => f.path.startsWith(".factory/workflows/") && f.action === "skipped",
    );
    if (existing)
      next.unshift(
        "Existing workflows were preserved. Add agentrail to the gate lists where you want the simulation to run.",
      );
    next.push(
      "Review .factory/gates/agentrail.yaml and set AGENTRAIL_API_KEY on the coordinator. Each simulation checks the deployed product and uses Agentrail quota. Open the run’s Gates tab to inspect the verdict.",
    );
  }
  return {
    ok: validation?.ok ?? true,
    root,
    mode: args.verifyOnly ? "verify-only" : "full",
    dryRun: args.dryRun,
    stack,
    files,
    validation,
    next,
  };
}

function formatInit(result: InitResult): string {
  const { stack } = result;
  const lines: string[] = [];
  lines.push(
    `factory init: ${result.root} (${result.mode}${result.dryRun ? ", dry run: nothing is written" : ""})`,
  );
  lines.push(
    `detected: ${stack.kind}${stack.packageManager && stack.packageManager !== stack.kind ? ` (${stack.packageManager})` : ""}${stack.alsoFound.length ? `; also found, not used: ${stack.alsoFound.join(", ")}` : ""}`,
  );
  for (const e of stack.evidence) lines.push(`  ${e}`);
  const commands = (["test", "lint", "typecheck", "build"] as const).flatMap((n) =>
    stack.commands[n] ? [`${n}: ${stack.commands[n]}`] : [],
  );
  lines.push(`commands: ${commands.length ? commands.join("; ") : "none found"}`);
  lines.push("");
  let text = `${lines.join("\n")}\n`;
  const schemaFiles = result.files.filter((f) => f.path.startsWith(".factory/.schemas/"));
  for (const f of result.files.filter((f) => !schemaFiles.includes(f))) text += outcomeLine(f);
  // The schemas are many generated files; one line for all of them, unless something is off.
  const odd = schemaFiles.filter((f) => f.action === "skipped");
  const actions = [...new Set(schemaFiles.map((f) => f.action))];
  if (odd.length > 0) for (const f of odd) text += outcomeLine(f);
  else if (schemaFiles.length > 0)
    text += `  ${(actions.length === 1 ? (actions[0] as string) : "updated").padEnd(9)} .factory/.schemas/ (${schemaFiles.length} files)\n`;
  const written = result.files.filter((f) => f.action === "created" || f.action === "updated");
  if (written.length === 0 && !result.dryRun)
    text += "Nothing was written: every file already exists. --force overwrites them.\n";
  if (result.validation) text += `\n${formatHuman(result.validation)}`;
  text += `\nNext:\n${result.next.map((s, i) => `  ${i + 1}. ${s}`).join("\n")}\n`;
  return text;
}

/** `runInit`, then the compile pass of `validateAndCompile` on what was written. */
export async function runInitAsync(args: InitArgs, rt: InitRuntime): Promise<InitResult | string> {
  const result = runInit(args, rt);
  if (typeof result === "string" || result.validation === null || !result.validation.ok)
    return result;
  const factoryDir = join(result.root, ".factory");
  const validation = await validateAndCompile({
    dir: factoryDir,
    cwd: result.root,
    seams: rt.seams ?? defaultSeams(),
  });
  return { ...result, ok: validation.ok, validation };
}

export function init(args: InitArgs, rt: InitRuntime): number {
  return print(args, rt, runInit(args, rt));
}

export async function initAsync(args: InitArgs, rt: InitRuntime): Promise<number> {
  return print(args, rt, await runInitAsync(args, rt));
}

function print(args: InitArgs, rt: InitRuntime, result: InitResult | string): number {
  if (typeof result === "string") {
    rt.err(`factory: ${result}\n`);
    return 2;
  }
  if (args.json)
    rt.out(
      `${JSON.stringify(
        {
          ...result,
          validation: result.validation && {
            ...result.validation,
            problems: result.validation.problems.map(problemJson),
          },
        },
        null,
        2,
      )}\n`,
    );
  else rt.out(formatInit(result));
  return result.ok ? 0 : 1;
}
