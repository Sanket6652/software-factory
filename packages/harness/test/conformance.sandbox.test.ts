import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { SandboxProvider, SandboxSpec } from "@agentrail/sandbox";
import { createDockerProvider } from "@agentrail/sandbox/docker";
import { createLocalProvider } from "@agentrail/sandbox/local";
import { describe, expect, it } from "vitest";
import { sandboxProcessRunner } from "../src/index.ts";
import {
  FAKE_HARNESS_PATH,
  FIXTURES_DIR,
  fakeExecSubject,
  MANIFEST_PATH,
  runHarnessConformance,
} from "../src/testkit/index.ts";

function sandboxSuites(
  name: string,
  provider: SandboxProvider,
  executable: string,
  path: string,
  spec: SandboxSpec,
) {
  describe(name, () => {
    for (const harness of ["claude-code", "codex", "opencode", "pi", "goose"] as const) {
      const subject = fakeExecSubject(harness, {
        async workspace(fixture) {
          const box = await provider.create(spec);
          const cwd = "scenario";
          try {
            await box.files.write(`${cwd}/fake-harness.mts`, await readFile(FAKE_HARNESS_PATH));
            await box.files.write(`${cwd}/fixtures/manifest.json`, await readFile(MANIFEST_PATH));
            for (const turn of fixture.turns) {
              await box.files.write(
                `${cwd}/fixtures/${turn.stdout}`,
                await readFile(join(FIXTURES_DIR, turn.stdout)),
              );
            }
          } catch (error) {
            await box.destroy();
            throw error;
          }
          return {
            runner: sandboxProcessRunner(box),
            command: { path: executable, prefixArgs: ["./fake-harness.mts"] },
            cwd,
            env: { PATH: path, HOME: ".", FAKE_HARNESS_MANIFEST: "fixtures/manifest.json" },
            configDir: "config",
            async cleanup() {
              await box.destroy();
            },
          };
        },
      });
      runHarnessConformance(subject, { describe, it, expect });
    }
  });
}

sandboxSuites(
  "harness in local sandbox",
  createLocalProvider(),
  process.execPath,
  process.env.PATH ?? "/usr/bin:/bin",
  { ttlMs: 120_000 },
);

if (process.env.SANDBOX_REFERENCE_TESTS === "1") {
  sandboxSuites(
    "harness in Docker sandbox",
    createDockerProvider({ image: "sf-p0-17-reference:local", containerNamePrefix: "sf-p0-17" }),
    "node",
    "/usr/local/bin:/usr/bin:/bin",
    { ttlMs: 120_000, network: { mode: "deny-all" } },
  );
} else {
  it.skip("Docker harness conformance (run packages/sandbox/fixtures/check.sh with Docker)", () => {});
}
