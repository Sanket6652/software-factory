import { afterEach, describe, expect, it } from "vitest";
import { detectStack } from "../src/detect.ts";
import {
  BUN_REPO,
  DEVCONTAINER,
  EMPTY_REPO,
  type Files,
  GO_REPO,
  GRADLE_REPO,
  MAVEN_REPO,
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
const detect = (files: Files) => {
  const repo = tempRepo(files);
  repos.push(repo);
  return detectStack(repo.dir);
};
afterEach(() => {
  for (const repo of repos.splice(0)) repo.dispose();
});

describe("detectStack", () => {
  it("reads a Bun repository's package manager and scripts", () => {
    const stack = detect(BUN_REPO);
    expect(stack.kind).toBe("node");
    expect(stack.packageManager).toBe("bun");
    expect(stack.commands).toEqual({
      test: "bun run test",
      lint: "bun run lint",
      typecheck: "bun run typecheck",
      build: "bun run build",
      install: "bun install --frozen-lockfile",
    });
    expect(stack.failToPass).toBe(true);
    expect(stack.devcontainer).toBeUndefined();
    expect(stack.alsoFound).toEqual([]);
    expect(stack.evidence).toContain("package.json packageManager: bun@1.4.5");
    expect(stack.evidence).toContain("package.json scripts.test");
  });

  it("falls back to the lockfile, and to tsc when there is no typecheck script", () => {
    const stack = detect(NPM_REPO);
    expect(stack.packageManager).toBe("npm");
    expect(stack.commands).toEqual({
      test: "npm run test",
      typecheck: "npx tsc --noEmit",
      install: "npm ci",
    });
    expect(stack.failToPass).toBe(true);
    expect(stack.evidence).toContain("package-lock.json (npm)");
  });

  it("picks pnpm and yarn from their lockfiles", () => {
    const pkg = JSON.stringify({ scripts: { test: "mocha" } });
    const pnpm = detect({ "package.json": pkg, "pnpm-lock.yaml": "" });
    expect(pnpm.packageManager).toBe("pnpm");
    expect(pnpm.commands.test).toBe("pnpm run test");
    expect(pnpm.commands.install).toBe("pnpm install --frozen-lockfile");
    // Mocha isn't a runner the fail_to_pass gate knows.
    expect(pnpm.failToPass).toBe(false);

    const yarn1 = detect({ "package.json": pkg, "yarn.lock": "" });
    expect(yarn1.commands.install).toBe("yarn install --frozen-lockfile");
    const yarn4 = detect({ "package.json": pkg, "yarn.lock": "", ".yarnrc.yml": "" });
    expect(yarn4.commands.install).toBe("yarn install --immutable");
    const declared = detect({
      "package.json": JSON.stringify({ packageManager: "yarn@4.5.0", scripts: { test: "jest" } }),
      "yarn.lock": "",
    });
    expect(declared.commands.install).toBe("yarn install --immutable");
  });

  it("ignores npm's placeholder test script and survives a broken package.json", () => {
    const placeholder = detect({
      "package.json": JSON.stringify({
        scripts: { test: 'echo "Error: no test specified" && exit 1' },
      }),
    });
    expect(placeholder.commands.test).toBeUndefined();
    const broken = detect({ "package.json": "{ not json" });
    expect(broken.kind).toBe("node");
    expect(broken.commands.test).toBeUndefined();
    expect(broken.evidence).toContain("package.json is not valid JSON; no scripts were read");
  });

  it("reads a uv project's tools from pyproject.toml", () => {
    const stack = detect(PYTHON_REPO);
    expect(stack.kind).toBe("python");
    expect(stack.packageManager).toBe("uv");
    expect(stack.commands).toEqual({
      test: "uv run pytest",
      lint: "uv run ruff check .",
      typecheck: "uv run mypy .",
      install: "uv sync --frozen",
    });
    expect(stack.failToPass).toBe(true);
  });

  it("uses unittest discovery for plain pip with a tests directory", () => {
    const stack = detect(PIP_REPO);
    expect(stack.packageManager).toBe("pip");
    expect(stack.commands).toEqual({
      test: "python -m unittest discover",
      install: "pip install -r requirements.txt",
    });
    expect(stack.failToPass).toBe(false);
  });

  it("never suggests installing the project itself for plain pip with only pyproject.toml", () => {
    const stack = detect(PIP_PYPROJECT_REPO);
    expect(stack.packageManager).toBe("pip");
    expect(stack.commands).toEqual({ test: "python -m pytest" });
    expect(stack.commands.install).toBeUndefined();
  });

  it("reads poetry, flake8 and pyright", () => {
    const stack = detect({
      "pyproject.toml": '[tool.poetry]\nname = "x"\n\n[tool.pyright]\n',
      "poetry.lock": "",
      ".flake8": "[flake8]\n",
      "conftest.py": "",
    });
    expect(stack.packageManager).toBe("poetry");
    expect(stack.commands).toEqual({
      test: "poetry run pytest",
      lint: "poetry run flake8",
      typecheck: "poetry run pyright",
      install: "poetry install --no-interaction",
    });
  });

  it("reads a Go module, with golangci-lint when it is configured", () => {
    const stack = detect(GO_REPO);
    expect(stack.kind).toBe("go");
    expect(stack.commands).toEqual({
      install: "go mod download",
      build: "go build ./...",
      test: "go test ./...",
      lint: "golangci-lint run",
      typecheck: "go build ./...",
    });
    expect(stack.failToPass).toBe(true);
    expect(detect({ "go.mod": "module x\n" }).commands.lint).toBe("go vet ./...");
  });

  it("reads a Cargo workspace, fetching only when locked", () => {
    const stack = detect(RUST_REPO);
    expect(stack.kind).toBe("rust");
    expect(stack.packageManager).toBe("cargo");
    expect(stack.commands).toEqual({
      install: "cargo fetch --locked",
      build: "cargo build",
      test: "cargo test",
      lint: "cargo clippy --all-targets -- -D warnings",
      typecheck: "cargo check",
    });
    expect(stack.failToPass).toBe(false);
    expect(stack.evidence).toContain("Cargo.toml and Cargo.lock (cargo)");
    expect(stack.evidence).toContain("Cargo workspace members: crates/api, crates/core");

    // A single crate without a lockfile: same verify commands, no install to bake in.
    const unlocked = detect({
      "Cargo.toml": '[package]\nname = "svc"\nversion = "0.1.0"\nedition = "2021"\n',
    });
    expect(unlocked.kind).toBe("rust");
    expect(unlocked.commands.install).toBeUndefined();
    expect(unlocked.commands.test).toBe("cargo test");
    expect(unlocked.evidence).toContain("Cargo.toml (cargo)");
    expect(unlocked.evidence.join("\n")).not.toContain("workspace members");
  });

  it("reads a Maven project, preferring the wrapper", () => {
    const stack = detect(MAVEN_REPO);
    expect(stack.kind).toBe("jvm");
    expect(stack.packageManager).toBe("maven");
    expect(stack.commands).toEqual({ build: "./mvnw package", test: "./mvnw test" });
    expect(stack.failToPass).toBe(false);
    expect(stack.evidence).toContain("pom.xml and mvnw (maven)");
    expect(detect({ "pom.xml": "<project/>\n" }).commands).toEqual({
      build: "mvn package",
      test: "mvn test",
    });
  });

  it("reads a Gradle project, preferring the wrapper", () => {
    const stack = detect(GRADLE_REPO);
    expect(stack.kind).toBe("jvm");
    expect(stack.packageManager).toBe("gradle");
    expect(stack.commands).toEqual({ build: "./gradlew build", test: "./gradlew test" });
    expect(stack.failToPass).toBe(false);
    expect(stack.evidence).toContain("build.gradle.kts and gradlew (gradle)");
    expect(detect({ "build.gradle": "plugins { id 'java' }\n" }).commands).toEqual({
      build: "gradle build",
      test: "gradle test",
    });
  });

  it("reads a Bundler project with RSpec and a frozen install when locked", () => {
    const stack = detect(RUBY_REPO);
    expect(stack.kind).toBe("ruby");
    expect(stack.packageManager).toBe("bundler");
    expect(stack.commands).toEqual({
      install: "bundle install --frozen",
      test: "bundle exec rspec",
    });
    expect(stack.failToPass).toBe(false);
    // No spec/ and no rspec: rake test, and no frozen install without a lockfile.
    expect(detect({ Gemfile: "source 'https://rubygems.org'\n" }).commands).toEqual({
      install: "bundle install",
      test: "bundle exec rake test",
    });
    // spec/ alone is enough to pick RSpec.
    expect(
      detect({ Gemfile: "source 'https://rubygems.org'\n", "spec/x_spec.rb": "" }).commands.test,
    ).toBe("bundle exec rspec");
  });

  it("says so when nothing is recognized", () => {
    const stack = detect(EMPTY_REPO);
    expect(stack.kind).toBe("unknown");
    expect(stack.packageManager).toBeUndefined();
    expect(stack.commands).toEqual({});
    expect(stack.failToPass).toBe(false);
    expect(stack.evidence.join("\n")).toContain("no package.json");
  });

  it("finds a devcontainer and lists the stacks it didn't use", () => {
    const stack = detect({
      ...BUN_REPO,
      ...GO_REPO,
      ...PYTHON_REPO,
      ...RUST_REPO,
      ...DEVCONTAINER,
    });
    expect(stack.kind).toBe("node");
    expect(stack.alsoFound).toEqual(["python", "go", "rust"]);
    expect(stack.devcontainer).toBe(".devcontainer/devcontainer.json");
    expect(detect({ ".devcontainer.json": "{}" }).devcontainer).toBe(".devcontainer.json");
  });

  it("runs nothing and never throws on a directory that doesn't exist", () => {
    expect(detectStack("/nonexistent/sf-p1-17").kind).toBe("unknown");
  });

  it("leaves install unset for npm repos without an npm lockfile", () => {
    const inferred = detect({ "package.json": "{}" });
    expect(inferred.packageManager).toBe("npm");
    expect(inferred.commands.install).toBeUndefined();

    const explicit = detect({ "package.json": JSON.stringify({ packageManager: "npm@10.9.0" }) });
    expect(explicit.packageManager).toBe("npm");
    expect(explicit.commands.install).toBeUndefined();

    const shrinkwrap = detect({ "package.json": "{}", "npm-shrinkwrap.json": "{}" });
    expect(shrinkwrap.commands.install).toBe("npm ci");
  });

  it("leaves install unset for bun, pnpm, and yarn repos without their lockfile", () => {
    const scripts = { test: "vitest run", lint: "eslint .", typecheck: "tsc --noEmit" };

    const bunNoLock = detect({
      "package.json": JSON.stringify({ packageManager: "bun@1.4.5", scripts }),
    });
    expect(bunNoLock.packageManager).toBe("bun");
    expect(bunNoLock.commands.install).toBeUndefined();
    expect(bunNoLock.commands.test).toBe("bun run test");
    expect(bunNoLock.commands.lint).toBe("bun run lint");
    expect(bunNoLock.commands.typecheck).toBe("bun run typecheck");

    const bunBinaryLock = detect({
      "package.json": JSON.stringify({ packageManager: "bun@1.4.5", scripts }),
      "bun.lockb": "",
    });
    expect(bunBinaryLock.commands.install).toBe("bun install --frozen-lockfile");

    const pnpmNoLock = detect({
      "package.json": JSON.stringify({ packageManager: "pnpm@9.0.0", scripts }),
    });
    expect(pnpmNoLock.packageManager).toBe("pnpm");
    expect(pnpmNoLock.commands.install).toBeUndefined();
    expect(pnpmNoLock.commands.test).toBe("pnpm run test");
    expect(pnpmNoLock.commands.lint).toBe("pnpm run lint");
    expect(pnpmNoLock.commands.typecheck).toBe("pnpm run typecheck");

    const pnpmWithLock = detect({
      "package.json": JSON.stringify({ packageManager: "pnpm@9.0.0", scripts }),
      "pnpm-lock.yaml": "",
    });
    expect(pnpmWithLock.commands.install).toBe("pnpm install --frozen-lockfile");

    const yarn1NoLock = detect({
      "package.json": JSON.stringify({ packageManager: "yarn@1.22.22", scripts }),
    });
    expect(yarn1NoLock.packageManager).toBe("yarn");
    expect(yarn1NoLock.commands.install).toBeUndefined();
    expect(yarn1NoLock.commands.test).toBe("yarn run test");

    const yarn1WithLock = detect({
      "package.json": JSON.stringify({ packageManager: "yarn@1.22.22", scripts }),
      "yarn.lock": "",
    });
    expect(yarn1WithLock.commands.install).toBe("yarn install --frozen-lockfile");

    const yarn4NoLock = detect({
      "package.json": JSON.stringify({ packageManager: "yarn@4.5.0", scripts }),
    });
    expect(yarn4NoLock.packageManager).toBe("yarn");
    expect(yarn4NoLock.commands.install).toBeUndefined();
    expect(yarn4NoLock.commands.test).toBe("yarn run test");
    expect(yarn4NoLock.commands.lint).toBe("yarn run lint");
    expect(yarn4NoLock.commands.typecheck).toBe("yarn run typecheck");
  });
});
