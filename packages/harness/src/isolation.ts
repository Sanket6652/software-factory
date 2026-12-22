/**
 * The run-owned harness layout from ADR-0002 (harness isolation): where a
 * run's harness keeps its config, skills and MCP servers inside the sandbox,
 * and the files and env that keep the developer's own config out.
 *
 * Everything sits under one run directory the factory creates in the
 * sandbox, never under the developer's home. The caller writes `files`,
 * renders skills into `skillsDir`, adds `env` to the session env and passes
 * `isolation` in the `SessionSpec`.
 *
 * Several settings are inferred from the docs and wait for the live checks
 * (ADR-0002 C1–C4); each is marked where it is set.
 */

import type { SessionSpec } from "./driver.ts";
import type { HarnessKind } from "./events.ts";

export interface IsolatedLayoutInput {
  /** Absolute path of a directory the run owns inside the sandbox. */
  readonly runDir: string;
  /** Absolute working directory of the harness (the checkout). */
  readonly cwd: string;
  /**
   * MCP servers the run may use, by name, as URLs the sandbox can reach (the
   * gateway's). Empty: none, and the harness loads no other server.
   */
  readonly mcpServers?: Readonly<Record<string, string>>;
}

export interface IsolatedLayout {
  /** A throwaway `HOME`. */
  readonly home: string;
  /** `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `OPENCODE_CONFIG_DIR`, `PI_CODING_AGENT_DIR` or `GOOSE_PATH_ROOT`. */
  readonly configDir: string;
  /** Where each skill goes, as `<skillsDir>/<skill name>/SKILL.md`. */
  readonly skillsDir: string;
  /** Files to write before the harness starts. Paths are absolute. */
  readonly files: readonly { readonly path: string; readonly content: string }[];
  /** Env to add to the session env. Never a credential. */
  readonly env: Readonly<Record<string, string>>;
  readonly isolation: NonNullable<SessionSpec["isolation"]>;
}

const join = (...parts: string[]) => parts.join("/").replace(/\/{2,}/g, "/");

/** Claude Code settings for the run's `user` source (ADR-0002, Claude Code recipe). */
const CLAUDE_SETTINGS = {
  // Inferred from the settings reference; live check C3 confirms them.
  syncClaudeAiSkills: false,
  disableBundledSkills: true,
  disableClaudeAiConnectors: true,
  autoMemoryEnabled: false,
};

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function tomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : tomlString(key);
}

export function isolatedLayout(harness: HarnessKind, input: IsolatedLayoutInput): IsolatedLayout {
  const home = join(input.runDir, "home");
  const servers = Object.entries(input.mcpServers ?? {});
  if (harness === "gemini" || harness === "acp") {
    const configDir = home;
    const gemini = join(home, ".gemini");
    const settings = {
      security: { folderTrust: { enabled: true } },
      mcpServers: Object.fromEntries(servers.map(([name, httpUrl]) => [name, { httpUrl }])),
    };
    return {
      home,
      configDir,
      skillsDir: harness === "gemini" ? join(gemini, "skills") : join(home, ".agents", "skills"),
      env: { HOME: home },
      files:
        harness === "gemini"
          ? [{ path: join(gemini, "settings.json"), content: JSON.stringify(settings) }]
          : [],
      isolation: { configDir },
    };
  }
  if (harness === "goose") {
    const configDir = join(input.runDir, "goose");
    const extensions = Object.fromEntries(
      servers.map(([name, uri]) => [name, { enabled: true, type: "streamable_http", name, uri }]),
    );
    return {
      home,
      configDir,
      skillsDir: join(home, ".agents", "skills"),
      files: [],
      env: { HOME: home, GOOSE_PATH_ROOT: configDir, EXTENSIONS: JSON.stringify(extensions) },
      isolation: { configDir },
    };
  }
  if (harness === "codex") {
    const configDir = join(input.runDir, "codex");
    const lines = [
      "# Written by the factory for one run (ADR-0002, Codex recipe).",
      // Repo AGENTS.md is not auto-loaded; the factory puts instructions in the prompt.
      // Inferred: the docs call this a maximum, not a switch (live check).
      "project_doc_max_bytes = 0",
      "",
      "[skills.bundled]",
      "enabled = false",
      "",
      `[projects.${tomlString(input.cwd)}]`,
      'trust_level = "untrusted"',
    ];
    for (const [name, url] of servers) {
      lines.push("", `[mcp_servers.${tomlKey(name)}]`, `url = ${tomlString(url)}`);
    }
    return {
      home,
      configDir,
      // CODEX_HOME does not move $HOME/.agents/skills, so profile skills go there.
      skillsDir: join(home, ".agents", "skills"),
      files: [{ path: join(configDir, "config.toml"), content: `${lines.join("\n")}\n` }],
      env: { HOME: home },
      isolation: { configDir },
    };
  }
  if (harness === "opencode") {
    const configDir = join(input.runDir, "opencode");
    const mcp = Object.fromEntries(
      servers.map(([name, url]) => [name, { type: "remote", url, enabled: true, oauth: false }]),
    );
    // Written by the factory for one run (OpenCode docs, https://opencode.ai/docs/config/, read 2026-11-25).
    const config = {
      $schema: "https://opencode.ai/config.json",
      autoupdate: false,
      share: "disabled",
      mcp,
    };
    return {
      home,
      configDir,
      skillsDir: join(configDir, "skills"),
      files: [
        { path: join(configDir, "opencode.json"), content: `${JSON.stringify(config, null, 2)}\n` },
      ],
      env: {
        HOME: home,
        XDG_CONFIG_HOME: join(home, ".config"),
        XDG_DATA_HOME: join(configDir, "data"),
        XDG_CACHE_HOME: join(home, ".cache"),
        XDG_STATE_HOME: join(home, ".local", "state"),
        OPENCODE_CONFIG_DIR: configDir,
        OPENCODE_DISABLE_PROJECT_CONFIG: "true",
        OPENCODE_DISABLE_CLAUDE_CODE: "true",
        OPENCODE_DISABLE_AUTOUPDATE: "true",
        OPENCODE_DISABLE_DEFAULT_PLUGINS: "true",
      },
      isolation: { configDir },
    };
  }
  if (harness === "pi") {
    const configDir = join(input.runDir, "pi");
    const skillsDir = join(configDir, "skills");
    const mcpConfigPath = join(configDir, "mcp.json");
    const mcpServers = Object.fromEntries(
      servers.map(([name, url]) => [name, { type: "http", url }]),
    );
    // Written by the factory for one run (Pi docs, https://pi.dev/docs, read 2026-11-25).
    const settings = { quietStartup: true };
    return {
      home,
      configDir,
      skillsDir,
      files: [
        { path: join(configDir, "settings.json"), content: `${JSON.stringify(settings)}\n` },
        { path: mcpConfigPath, content: `${JSON.stringify({ mcpServers })}\n` },
      ],
      env: {
        HOME: home,
        PI_CODING_AGENT_DIR: configDir,
        PI_SKIP_VERSION_CHECK: "1",
        PI_OFFLINE: "1",
      },
      isolation: { configDir, mcpConfigPath, pluginDirs: [skillsDir] },
    };
  }
  // Claude Code, and the fake harness, which follows Claude's layout.
  const configDir = join(input.runDir, "claude");
  const mcpConfigPath = join(input.runDir, "mcp.json");
  const mcpServers = Object.fromEntries(
    servers.map(([name, url]) => [name, { type: "http", url }]),
  );
  return {
    home,
    configDir,
    skillsDir: join(configDir, "skills"),
    files: [
      { path: join(configDir, "settings.json"), content: `${JSON.stringify(CLAUDE_SETTINGS)}\n` },
      { path: mcpConfigPath, content: `${JSON.stringify({ mcpServers })}\n` },
    ],
    env: {
      HOME: home,
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
      ENABLE_CLAUDEAI_MCP_SERVERS: "false",
    },
    isolation: { configDir, mcpConfigPath },
  };
}

export function isolatedEnv(spec: SessionSpec) {
  const home = spec.isolation?.configDir;
  if (!home?.startsWith("/")) throw new Error("Missing run-owned home");
  return {
    HOME: home,
    XDG_CONFIG_HOME: home + "/.config",
    XDG_DATA_HOME: home + "/.local/share",
    XDG_STATE_HOME: home + "/.local/state",
    XDG_CACHE_HOME: home + "/.cache",
  };
}
