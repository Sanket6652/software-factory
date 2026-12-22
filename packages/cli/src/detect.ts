/**
 * Detects a repository's stack for `factory init`: the package manager, the commands that test,
 * lint, type-check and build it, and a devcontainer if there is one.
 *
 * Detection only reads files at the top of the repository and runs nothing. It prefers what the
 * repository states (a `packageManager` field, a script, a tool's config section) over a guess,
 * and it records what each choice rests on (`evidence`), which `factory init` prints, so a wrong
 * guess is easy to spot and fix in the runner file.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export type StackKind = "node" | "python" | "go" | "rust" | "jvm" | "ruby" | "unknown";

export interface StackCommands {
  /** Installs dependencies. Baked into the runner image, since the sandbox has no network. */
  install?: string;
  build?: string;
  test?: string;
  lint?: string;
  typecheck?: string;
}

export interface Stack {
  kind: StackKind;
  /** bun, pnpm, yarn, npm; uv, poetry, pdm, pipenv, pip; go; cargo; maven, gradle; bundler. */
  packageManager: string | undefined;
  commands: StackCommands;
  /** Path of a devcontainer.json, from the repository top. */
  devcontainer: string | undefined;
  /**
   * True when the `fail_to_pass` gate can run this stack's tests: it knows Vitest, Jest, Bun's
   * runner, pytest and `go test` (packages/verifier).
   */
  failToPass: boolean;
  /** What each choice rests on, one line per finding. */
  evidence: string[];
  /** Other stacks found at the top of the repository, which were not used. */
  alsoFound: StackKind[];
  /** The lockfile found at the top: bun.lock, bun.lockb, package-lock.json, go.sum and so on. */
  lockfile?: string;
}

const isFile = (path: string) => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};
const isDir = (path: string) => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};
const read = (path: string): string => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
};

function detectNode(dir: string, evidence: string[]): Omit<Stack, "devcontainer" | "alsoFound"> {
  let pkg: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(read(join(dir, "package.json")));
    if (typeof parsed === "object" && parsed !== null) pkg = parsed as Record<string, unknown>;
  } catch {
    evidence.push("package.json is not valid JSON; no scripts were read");
  }
  const record = (v: unknown): Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  const scripts = record(pkg.scripts);
  const deps = { ...record(pkg.dependencies), ...record(pkg.devDependencies) };

  let pm: string | undefined;
  const declared =
    typeof pkg.packageManager === "string"
      ? /^(bun|pnpm|yarn|npm)@(\d+)/.exec(pkg.packageManager)
      : null;
  let yarnMajor = 1;
  if (declared) {
    pm = declared[1] as string;
    if (pm === "yarn") yarnMajor = Number(declared[2]);
    evidence.push(`package.json packageManager: ${String(pkg.packageManager).split(/\s/)[0]}`);
  } else {
    const locks: Array<[string, string]> = [
      ["bun.lock", "bun"],
      ["bun.lockb", "bun"],
      ["pnpm-lock.yaml", "pnpm"],
      ["yarn.lock", "yarn"],
      ["package-lock.json", "npm"],
      ["npm-shrinkwrap.json", "npm"],
    ];
    const lock = locks.find(([file]) => existsSync(join(dir, file)));
    pm = lock?.[1] ?? "npm";
    evidence.push(lock ? `${lock[0]} (${pm})` : "package.json with no lockfile (npm assumed)");
    if (pm === "yarn" && existsSync(join(dir, ".yarnrc.yml"))) yarnMajor = 2;
  }

  const run = (script: string) => `${pm} run ${script}`;
  const exec = { bun: "bunx", pnpm: "pnpm exec", yarn: "yarn", npm: "npx" }[pm] ?? "npx";
  const script = (names: string[]): string | undefined =>
    names.find((n) => typeof scripts[n] === "string" && scripts[n] !== "");
  const commands: StackCommands = {};

  const test = script(["test"]);
  if (test && !/no test specified/.test(String(scripts.test))) {
    commands.test = run(test);
    evidence.push("package.json scripts.test");
  }
  const lint = script(["lint"]);
  if (lint) {
    commands.lint = run(lint);
    evidence.push("package.json scripts.lint");
  }
  const typecheck = script(["typecheck", "type-check", "check-types", "tsc", "types"]);
  if (typecheck) {
    commands.typecheck = run(typecheck);
    evidence.push(`package.json scripts.${typecheck}`);
  } else if (existsSync(join(dir, "tsconfig.json")) && "typescript" in deps) {
    commands.typecheck = `${exec} tsc --noEmit`;
    evidence.push("tsconfig.json and a typescript dependency, no typecheck script");
  }
  const build = script(["build"]);
  if (build) commands.build = run(build);

  const lockfile = [
    "bun.lock",
    "bun.lockb",
    "pnpm-lock.yaml",
    "yarn.lock",
    "package-lock.json",
    "npm-shrinkwrap.json",
  ].find((file) => existsSync(join(dir, file)));
  const hasBunLockfile = existsSync(join(dir, "bun.lock")) || existsSync(join(dir, "bun.lockb"));
  const hasPnpmLockfile = existsSync(join(dir, "pnpm-lock.yaml"));
  const hasYarnLockfile = existsSync(join(dir, "yarn.lock"));
  const hasNpmLockfile =
    existsSync(join(dir, "package-lock.json")) || existsSync(join(dir, "npm-shrinkwrap.json"));

  const install =
    pm === "bun"
      ? hasBunLockfile
        ? "bun install --frozen-lockfile"
        : undefined
      : pm === "pnpm"
        ? hasPnpmLockfile
          ? "pnpm install --frozen-lockfile"
          : undefined
        : pm === "yarn"
          ? hasYarnLockfile
            ? yarnMajor >= 2
              ? "yarn install --immutable"
              : "yarn install --frozen-lockfile"
            : undefined
          : hasNpmLockfile
            ? "npm ci"
            : undefined;
  if (install) commands.install = install;

  const testScript = String(scripts.test ?? "");
  const failToPass =
    /\b(?:vitest|jest)\b/.test(testScript) ||
    /\bbun\s+test\b/.test(testScript) ||
    "vitest" in deps ||
    "jest" in deps ||
    pm === "bun";
  return {
    kind: "node",
    packageManager: pm,
    commands,
    failToPass,
    evidence,
    ...(lockfile && { lockfile }),
  };
}

function detectPython(dir: string, evidence: string[]): Omit<Stack, "devcontainer" | "alsoFound"> {
  const pyproject = read(join(dir, "pyproject.toml"));
  const setupCfg = read(join(dir, "setup.cfg"));
  const toxIni = read(join(dir, "tox.ini"));
  const requirements = ["requirements.txt", "requirements-dev.txt", "dev-requirements.txt"]
    .map((f) => read(join(dir, f)))
    .join("\n");
  const has = (file: string) => existsSync(join(dir, file));

  let pm: string;
  if (has("uv.lock") || /^\[tool\.uv[\].]/m.test(pyproject)) pm = "uv";
  else if (has("poetry.lock") || /^\[tool\.poetry[\].]/m.test(pyproject)) pm = "poetry";
  else if (has("pdm.lock") || /^\[tool\.pdm[\].]/m.test(pyproject)) pm = "pdm";
  else if (has("Pipfile")) pm = "pipenv";
  else pm = "pip";
  const marker = ["uv.lock", "poetry.lock", "pdm.lock", "Pipfile", "pyproject.toml"].find(has);
  evidence.push(`${marker ?? "requirements.txt or setup.py"} (${pm})`);

  const prefix = { uv: "uv run ", poetry: "poetry run ", pdm: "pdm run ", pipenv: "pipenv run " }[
    pm
  ];
  // With plain pip the tools are modules of the environment's own Python.
  const tool = (name: string, args = "") =>
    prefix === undefined ? `python -m ${name}${args}` : `${prefix}${name}${args}`;
  const everything = `${pyproject}\n${setupCfg}\n${toxIni}\n${requirements}`;
  const commands: StackCommands = {};

  const pytest =
    /^\[tool\.pytest/m.test(pyproject) ||
    /^\[(?:tool:)?pytest\]/m.test(`${setupCfg}\n${toxIni}`) ||
    has("pytest.ini") ||
    has("conftest.py") ||
    /\bpytest\b/.test(everything);
  if (pytest) {
    commands.test = tool("pytest");
    evidence.push("pytest is configured or listed as a dependency");
  } else if (isDir(join(dir, "tests")) || isDir(join(dir, "test"))) {
    commands.test =
      prefix === undefined ? "python -m unittest discover" : `${prefix}python -m unittest discover`;
    evidence.push("a tests directory and no pytest: unittest discovery");
  }
  if (/^\[tool\.ruff/m.test(pyproject) || has("ruff.toml") || has(".ruff.toml")) {
    commands.lint = tool("ruff", " check .");
    evidence.push("ruff is configured");
  } else if (has(".flake8") || /^\[flake8\]/m.test(`${setupCfg}\n${toxIni}`)) {
    commands.lint = tool("flake8");
    evidence.push("flake8 is configured");
  }
  if (/^\[tool\.mypy/m.test(pyproject) || has("mypy.ini") || /^\[mypy\]/m.test(setupCfg)) {
    commands.typecheck = tool("mypy", " .");
    evidence.push("mypy is configured");
  } else if (has("pyrightconfig.json") || /^\[tool\.pyright/m.test(pyproject)) {
    commands.typecheck = tool("pyright");
    evidence.push("pyright is configured");
  }
  // Plain pip needs a requirements file: `pip install -e .` (or `.`) in the image would make the
  // tests import that stale copy of the package instead of the checkout under test.
  const installs: Record<string, string | undefined> = {
    uv: "uv sync --frozen",
    poetry: "poetry install --no-interaction",
    pdm: "pdm install --frozen-lockfile",
    pipenv: "pipenv install --dev --deploy",
    pip: has("requirements.txt") ? "pip install -r requirements.txt" : undefined,
  };
  const install = installs[pm];
  if (install) commands.install = install;
  return { kind: "python", packageManager: pm, commands, failToPass: pytest, evidence };
}

function detectGo(dir: string, evidence: string[]): Omit<Stack, "devcontainer" | "alsoFound"> {
  evidence.push("go.mod");
  const golangci = [".golangci.yml", ".golangci.yaml", ".golangci.toml", ".golangci.json"].find(
    (f) => existsSync(join(dir, f)),
  );
  if (golangci) evidence.push(`${golangci} (golangci-lint)`);
  return {
    kind: "go",
    packageManager: "go",
    commands: {
      install: "go mod download",
      build: "go build ./...",
      test: "go test ./...",
      lint: golangci ? "golangci-lint run" : "go vet ./...",
      typecheck: "go build ./...",
    },
    failToPass: true,
    evidence,
    ...(existsSync(join(dir, "go.sum")) && { lockfile: "go.sum" }),
  };
}

function detectRust(dir: string, evidence: string[]): Omit<Stack, "devcontainer" | "alsoFound"> {
  const locked = isFile(join(dir, "Cargo.lock"));
  evidence.push(locked ? "Cargo.toml and Cargo.lock (cargo)" : "Cargo.toml (cargo)");
  // A workspace root lists its members in the [workspace] table; naming them in the evidence
  // makes it clear the commands below cover the whole workspace, not one crate.
  const workspace = /^\[workspace\][^\S\n]*\n([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(
    read(join(dir, "Cargo.toml")),
  )?.[1];
  const members = workspace
    ? [...(/members\s*=\s*\[([\s\S]*?)\]/.exec(workspace)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map(
        (m) => m[1] as string,
      )
    : [];
  if (members.length > 0) evidence.push(`Cargo workspace members: ${members.join(", ")}`);
  return {
    kind: "rust",
    packageManager: "cargo",
    commands: {
      // Fetching the locked dependency set is what the runner image bakes in; without a
      // Cargo.lock there is nothing reproducible to fetch.
      ...(locked ? { install: "cargo fetch --locked" } : {}),
      build: "cargo build",
      test: "cargo test",
      lint: "cargo clippy --all-targets -- -D warnings",
      typecheck: "cargo check",
    },
    failToPass: false,
    evidence,
  };
}

function detectJvm(dir: string, evidence: string[]): Omit<Stack, "devcontainer" | "alsoFound"> {
  const has = (file: string) => isFile(join(dir, file));
  if (has("pom.xml")) {
    const wrapper = has("mvnw");
    const mvn = wrapper ? "./mvnw" : "mvn";
    evidence.push(wrapper ? "pom.xml and mvnw (maven)" : "pom.xml (maven)");
    return {
      kind: "jvm",
      packageManager: "maven",
      commands: { build: `${mvn} package`, test: `${mvn} test` },
      failToPass: false,
      evidence,
    };
  }
  const buildFile = has("build.gradle.kts") ? "build.gradle.kts" : "build.gradle";
  const wrapper = has("gradlew");
  const gradle = wrapper ? "./gradlew" : "gradle";
  evidence.push(wrapper ? `${buildFile} and gradlew (gradle)` : `${buildFile} (gradle)`);
  return {
    kind: "jvm",
    packageManager: "gradle",
    commands: { build: `${gradle} build`, test: `${gradle} test` },
    failToPass: false,
    evidence,
  };
}

function detectRuby(dir: string, evidence: string[]): Omit<Stack, "devcontainer" | "alsoFound"> {
  const has = (file: string) => isFile(join(dir, file));
  const gemfile = read(join(dir, "Gemfile"));
  const locked = has("Gemfile.lock");
  evidence.push(locked ? "Gemfile and Gemfile.lock (bundler)" : "Gemfile (bundler)");
  const rspec =
    isDir(join(dir, "spec")) ||
    has(".rspec") ||
    /\brspec\b/.test(gemfile) ||
    /\brspec\b/.test(read(join(dir, "Gemfile.lock")));
  if (rspec) evidence.push("spec/ or rspec is present");
  return {
    kind: "ruby",
    packageManager: "bundler",
    commands: {
      install: locked ? "bundle install --frozen" : "bundle install",
      test: rspec ? "bundle exec rspec" : "bundle exec rake test",
    },
    failToPass: false,
    evidence,
  };
}

const PYTHON_MARKERS = ["pyproject.toml", "requirements.txt", "setup.py", "setup.cfg", "Pipfile"];
const JVM_MARKERS = ["pom.xml", "build.gradle", "build.gradle.kts"];

/** The stack of the repository at `dir`. A repository with several is read as the first of
 * Node, Python, Go, Rust, JVM, Ruby; the others are listed in `alsoFound`. */
export function detectStack(dir: string): Stack {
  const found: StackKind[] = [];
  if (isFile(join(dir, "package.json"))) found.push("node");
  if (PYTHON_MARKERS.some((f) => isFile(join(dir, f)))) found.push("python");
  if (isFile(join(dir, "go.mod"))) found.push("go");
  if (isFile(join(dir, "Cargo.toml"))) found.push("rust");
  if (JVM_MARKERS.some((f) => isFile(join(dir, f)))) found.push("jvm");
  if (isFile(join(dir, "Gemfile"))) found.push("ruby");

  const evidence: string[] = [];
  const kind = found[0] ?? "unknown";
  const base =
    kind === "node"
      ? detectNode(dir, evidence)
      : kind === "python"
        ? detectPython(dir, evidence)
        : kind === "go"
          ? detectGo(dir, evidence)
          : kind === "rust"
            ? detectRust(dir, evidence)
            : kind === "jvm"
              ? detectJvm(dir, evidence)
              : kind === "ruby"
                ? detectRuby(dir, evidence)
                : {
                    kind: "unknown" as const,
                    packageManager: undefined,
                    commands: {},
                    failToPass: false,
                    evidence,
                  };
  if (kind === "unknown")
    evidence.push(
      "no package.json, Python project file, go.mod, Cargo.toml, pom.xml, build.gradle(.kts) or Gemfile at the top of the repository",
    );

  const devcontainer = [".devcontainer/devcontainer.json", ".devcontainer.json"].find((f) =>
    isFile(join(dir, f)),
  );
  if (devcontainer) evidence.push(devcontainer);
  return { ...base, devcontainer, alsoFound: found.slice(1) };
}
