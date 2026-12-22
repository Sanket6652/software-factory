// What the agent stage (P1-19) needs from the harness package: an absolute cwd through the
// sandbox runner, the run-owned config layout, and fake-harness turns with side effects.
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalProvider } from "@agentrail/sandbox/local";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  claudeCodeProtocol,
  createExecDriver,
  createLocalProcessRunner,
  DEFAULT_PERMISSION_POLICY,
  isolatedLayout,
  type SessionSpec,
  sandboxProcessRunner,
} from "../src/index.ts";
import { FAKE_HARNESS_PATH, FIXTURES_DIR, runOneTurn } from "../src/testkit/index.ts";

let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "sf-p1-19-harness-")));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function manifest(turns: { prompt: string; stdout: string; run?: string }[]): string {
  const path = join(dir, "manifest.json");
  writeFileSync(
    path,
    JSON.stringify({
      version: 1,
      scenarios: [
        {
          name: "stage/simple",
          harness: "claude-code",
          sessionId: "77171d01-fb4f-4dff-a961-d9dd334be93d",
          turns: turns.map((t) => ({ ...t, stdout: join(FIXTURES_DIR, t.stdout) })),
        },
      ],
    }),
  );
  return path;
}

function spec(): SessionSpec {
  return {
    runId: "r_test",
    stageId: "triage",
    cwd: dir,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir },
    permissions: DEFAULT_PERMISSION_POLICY,
  };
}

describe("fake harness for stage tests", () => {
  it("matches a turn by a marker the prompt contains and runs the turn's script first", async () => {
    const path = manifest([
      {
        prompt: "MARKER-START",
        stdout: "claude/simple.jsonl",
        run: "mkdir -p out && printf '%s' \"$PROBE\" > out/first.txt && echo noise",
      },
      { prompt: "MARKER-FOLLOW-UP", stdout: "claude/simple.jsonl", run: "echo two > second.txt" },
    ]);
    const driver = createExecDriver({
      protocol: claudeCodeProtocol(),
      runner: createLocalProcessRunner(),
      command: { path: process.execPath, prefixArgs: [FAKE_HARNESS_PATH] },
      extraEnv: {
        FAKE_HARNESS_SCENARIO: "stage/simple",
        FAKE_HARNESS_MANIFEST: path,
        FAKE_HARNESS_PROMPT_MATCH: "contains",
        PROBE: "from env",
      },
      timing: { signalGraceMs: 200, exitGraceMs: 1000 },
    });
    const started = await driver.start(spec());
    if (!started.ok) throw new Error(started.error.message);
    const first = await runOneTurn(started.value, "Long prompt\nMARKER-START\nmore text");
    expect(first.result.status).toBe("completed");
    expect(first.result.diagnostics.malformedLines).toBe(0);
    expect(readFileSync(join(dir, "out/first.txt"), "utf8")).toBe("from env");
    const second = await runOneTurn(started.value, "MARKER-FOLLOW-UP: try again");
    expect(second.result.status).toBe("completed");
    expect(readFileSync(join(dir, "second.txt"), "utf8")).toBe("two\n");
    await started.value.close();
  });

  it("fails the turn when the turn's script fails", async () => {
    const path = manifest([{ prompt: "MARKER", stdout: "claude/simple.jsonl", run: "exit 3" }]);
    const driver = createExecDriver({
      protocol: claudeCodeProtocol(),
      runner: createLocalProcessRunner(),
      command: { path: process.execPath, prefixArgs: [FAKE_HARNESS_PATH] },
      extraEnv: {
        FAKE_HARNESS_SCENARIO: "stage/simple",
        FAKE_HARNESS_MANIFEST: path,
        FAKE_HARNESS_PROMPT_MATCH: "contains",
      },
      timing: { signalGraceMs: 200, exitGraceMs: 1000 },
    });
    const started = await driver.start(spec());
    if (!started.ok) throw new Error(started.error.message);
    const turn = await runOneTurn(started.value, "MARKER");
    expect(turn.result.status).toBe("failed");
    expect(turn.result.diagnostics.exitCode).toBe(67);
    expect(turn.result.diagnostics.stderrTail).toContain("run script of turn 1 failed");
    await started.value.close();
  });
});

describe("sandboxProcessRunner with a workspace root", () => {
  it("passes an absolute cwd under the root to the sandbox as a relative path", async () => {
    const sandbox = await createLocalProvider().create({ ttlMs: 10_000 });
    try {
      await sandbox.files.write("repo/marker", Buffer.from("x"));
      const pwd = await sandbox.exec(["sh", "-c", "pwd -P"]);
      let root = "";
      for await (const chunk of pwd.stdout) root += Buffer.from(chunk).toString("utf8");
      await pwd.exit;
      root = root.trim();
      const runner = sandboxProcessRunner(sandbox, { root: `${root}/` });
      for (const [cwd, expected] of [
        [`${root}/repo`, `${root}/repo`],
        [root, root],
        ["repo", `${root}/repo`],
      ] as const) {
        const spawned = await runner.spawn({
          command: "sh",
          args: ["-c", "pwd -P"],
          cwd,
          env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
        });
        if (!spawned.ok) throw new Error(spawned.error.message);
        let out = "";
        for await (const chunk of spawned.process.stdout) out += Buffer.from(chunk).toString();
        expect(await spawned.process.exit).toEqual({ code: 0, signal: null });
        expect(out.trim()).toBe(expected);
      }
      const outside = await runner.spawn({
        command: "true",
        args: [],
        cwd: "/etc",
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      });
      expect(outside.ok).toBe(false);
    } finally {
      await sandbox.destroy();
    }
  });
});

describe("isolatedLayout", () => {
  it("Claude Code: run-owned config dir, settings, strict empty MCP config, no developer home", () => {
    const layout = isolatedLayout("claude-code", { runDir: "/w/run", cwd: "/w/repo" });
    expect(layout).toMatchObject({
      home: "/w/run/home",
      configDir: "/w/run/claude",
      skillsDir: "/w/run/claude/skills",
      env: {
        HOME: "/w/run/home",
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
        ENABLE_CLAUDEAI_MCP_SERVERS: "false",
      },
      isolation: { configDir: "/w/run/claude", mcpConfigPath: "/w/run/mcp.json" },
    });
    const files = Object.fromEntries(layout.files.map((f) => [f.path, JSON.parse(f.content)]));
    expect(files["/w/run/mcp.json"]).toEqual({ mcpServers: {} });
    expect(files["/w/run/claude/settings.json"]).toMatchObject({
      disableBundledSkills: true,
      autoMemoryEnabled: false,
    });
    const withServer = isolatedLayout("claude-code", {
      runDir: "/w/run",
      cwd: "/w/repo",
      mcpServers: { factory: "http://127.0.0.1:9/mcp" },
    });
    const mcp = withServer.files.find((f) => f.path === "/w/run/mcp.json");
    expect(JSON.parse(mcp?.content ?? "")).toEqual({
      mcpServers: { factory: { type: "http", url: "http://127.0.0.1:9/mcp" } },
    });
  });

  it("Codex: CODEX_HOME under the run dir, skills under the throwaway HOME, untrusted project", () => {
    const layout = isolatedLayout("codex", {
      runDir: "/w/run",
      cwd: "/w/repo dir",
      mcpServers: { "factory.gw": "http://127.0.0.1:9/mcp" },
    });
    expect(layout).toMatchObject({
      home: "/w/run/home",
      configDir: "/w/run/codex",
      skillsDir: "/w/run/home/.agents/skills",
      env: { HOME: "/w/run/home" },
      isolation: { configDir: "/w/run/codex" },
    });
    const config = layout.files.find((f) => f.path === "/w/run/codex/config.toml")?.content ?? "";
    expect(config).toContain('[projects."/w/repo dir"]\ntrust_level = "untrusted"');
    expect(config).toContain("project_doc_max_bytes = 0");
    expect(config).toContain('[mcp_servers."factory.gw"]\nurl = "http://127.0.0.1:9/mcp"');
  });

  it("OpenCode: throwaway HOME/XDG, OPENCODE_CONFIG_DIR, project/claude discovery disabled, remote MCP", () => {
    const layout = isolatedLayout("opencode", {
      runDir: "/w/run",
      cwd: "/w/repo",
      mcpServers: { factory: "http://127.0.0.1:9/mcp" },
    });
    expect(layout).toMatchObject({
      home: "/w/run/home",
      configDir: "/w/run/opencode",
      skillsDir: "/w/run/opencode/skills",
      env: {
        HOME: "/w/run/home",
        XDG_CONFIG_HOME: "/w/run/home/.config",
        XDG_DATA_HOME: "/w/run/opencode/data",
        XDG_CACHE_HOME: "/w/run/home/.cache",
        XDG_STATE_HOME: "/w/run/home/.local/state",
        OPENCODE_CONFIG_DIR: "/w/run/opencode",
        OPENCODE_DISABLE_PROJECT_CONFIG: "true",
        OPENCODE_DISABLE_CLAUDE_CODE: "true",
        OPENCODE_DISABLE_AUTOUPDATE: "true",
        OPENCODE_DISABLE_DEFAULT_PLUGINS: "true",
      },
      isolation: { configDir: "/w/run/opencode" },
    });
    const config = layout.files.find((f) => f.path === "/w/run/opencode/opencode.json");
    expect(JSON.parse(config?.content ?? "{}")).toEqual({
      $schema: "https://opencode.ai/config.json",
      autoupdate: false,
      share: "disabled",
      mcp: {
        factory: { type: "remote", url: "http://127.0.0.1:9/mcp", enabled: true, oauth: false },
      },
    });
  });

  it("Goose: GOOSE_PATH_ROOT under the run dir, MCP servers as EXTENSIONS, skills under HOME", () => {
    const layout = isolatedLayout("goose", {
      runDir: "/w/run",
      cwd: "/w/repo",
      mcpServers: { factory: "http://127.0.0.1:9/mcp" },
    });
    expect(layout).toMatchObject({
      home: "/w/run/home",
      configDir: "/w/run/goose",
      skillsDir: "/w/run/home/.agents/skills",
      files: [],
      env: { HOME: "/w/run/home", GOOSE_PATH_ROOT: "/w/run/goose" },
      isolation: { configDir: "/w/run/goose" },
    });
    expect(JSON.parse(layout.env.EXTENSIONS ?? "")).toEqual({
      factory: {
        enabled: true,
        type: "streamable_http",
        name: "factory",
        uri: "http://127.0.0.1:9/mcp",
      },
    });
  });

  it("Pi: throwaway HOME, PI_CODING_AGENT_DIR, offline/no-update env, settings and skills dir", () => {
    const layout = isolatedLayout("pi", {
      runDir: "/w/run",
      cwd: "/w/repo",
      mcpServers: { factory: "http://127.0.0.1:9/mcp" },
    });
    expect(layout).toMatchObject({
      home: "/w/run/home",
      configDir: "/w/run/pi",
      skillsDir: "/w/run/pi/skills",
      env: {
        HOME: "/w/run/home",
        PI_CODING_AGENT_DIR: "/w/run/pi",
        PI_SKIP_VERSION_CHECK: "1",
        PI_OFFLINE: "1",
      },
      isolation: {
        configDir: "/w/run/pi",
        mcpConfigPath: "/w/run/pi/mcp.json",
        pluginDirs: ["/w/run/pi/skills"],
      },
    });
    const files = Object.fromEntries(layout.files.map((f) => [f.path, JSON.parse(f.content)]));
    expect(files["/w/run/pi/settings.json"]).toEqual({ quietStartup: true });
    expect(files["/w/run/pi/mcp.json"]).toEqual({
      mcpServers: { factory: { type: "http", url: "http://127.0.0.1:9/mcp" } },
    });
  });
});
