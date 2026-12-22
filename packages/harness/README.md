# @agentrail/harness

The harness driver contract (architecture plan §5.4, [ADR-0001](../../docs/decisions/0001-harness-driver.md)). It is how the factory runs Claude Code, Codex, OpenCode, Pi, Gemini CLI, goose and ACP agents inside a sandbox and gets back one normalized event stream.

- **`src/driver.ts`**: `HarnessDriver` and `HarnessSession` (start, send a turn, interrupt, resume, usage and cost, final result), `SessionSpec`, `ResumeBundle`, and the credential guard.
- **`src/capabilities.ts`**: the capability matrix, adapted from T3 Code's provider capabilities.
- **`src/events.ts`**: normalized events and their ordering rules.
- **`src/permission.ts`**: the never-block permission policy.
- **`src/process.ts`** defines `ProcessRunner`. Pass `sandboxProcessRunner(sandbox)` as the exec driver's runner to execute in an allocated sandbox. Give the driver a workspace-relative cwd and the complete child environment, or pass `sandboxProcessRunner(sandbox, { root })` with the workspace root's absolute path and give the driver an absolute cwd under it (Claude Code keys its session state by the absolute cwd, so resume in a fresh box needs it). `src/local-runner.ts` provides a direct subprocess runner for tests.
- **`src/isolation.ts`**: `isolatedLayout(harness, { runDir, cwd, mcpServers })`, the run-owned config layout from [ADR-0002](../../docs/decisions/0002-harness-isolation.md): config dir, throwaway `HOME`, skills dir, Claude Code's settings and strict MCP config, Codex's `config.toml`, OpenCode's `opencode.json` + XDG/env isolation, Pi's `settings.json`/`mcp.json` + `PI_CODING_AGENT_DIR` isolation, and goose's `GOOSE_PATH_ROOT` + `EXTENSIONS`. The agent stage writes its files and passes its `isolation` in the `SessionSpec`.
- **`src/turn.ts`**: the turn tracker every exec driver shares. It handles terminal, interrupt, crash, stall, malformed output, raw preservation of unknown OpenCode and Pi events, and policy stops.
- **`src/mappers/`**: Claude Code `stream-json`, Codex `exec --json`, OpenCode `run --format json`, Pi `--mode json`, and goose `run --output-format stream-json` mappers.
- **`src/protocols.ts`**, **`src/exec-driver.ts`**: the thin exec driver, with the argv and env it builds for each harness.

## Gemini CLI and ACP

Pass a sandbox process runner to `createGeminiDriver({ runner })` or `createAcpDriver({ runner, command: { path, prefixArgs } })`. Both use the absolute, run-owned home returned by `isolatedLayout`. The optional `secretGuard` accepts explicit credential values and additional output redactions.

Gemini runs headless with a native tool policy, `--output-format stream-json`, and a prompt on stdin. Argument-specific allow rules are omitted. Argument-specific deny rules deny the whole tool. An exported bundle identifies the project registry and chat files to archive. The conformance fixture uses the documented wire format. [Gemini CLI headless reference](https://geminicli.com/docs/cli/headless/)

The ACP driver launches the configured agent once per turn. Follow-ups and bundle resume require an agent advertising `loadSession` and access to its saved state. The driver ignores historical updates during loading and answers permission requests using one-time choices. Configure model access in the chosen agent. Standard `usage_update` records preserve the context-window counters. Agents that return token counts in the optional prompt-response usage field also produce normalized turn usage. [ACP prompt turn](https://agentclientprotocol.com/protocol/v1/prompt-turn)

## Test kit

`@agentrail/harness/testkit` (imports `vitest`):
- `runHarnessConformance(subject, { describe, it, expect })`: the conformance suite every driver must pass.
- `fakeExecSubject(harness)`: wires the exec drivers to the fake harness.

`@agentrail/harness/testkit/support` (no test runner):
- the fixture manifest and loaders
- `replayTurn`: replay with no process
- `checkEventInvariants`
- `runOneTurn`
- `FAKE_HARNESS_PATH`: the fake agent CLI, run with `process.execPath`. See the header of `src/testkit/fake-harness.ts` for its knobs. For callers that build long prompts, `FAKE_HARNESS_PROMPT_MATCH=contains` picks the turn whose prompt is a marker inside the prompt sent, and a manifest turn's `run` script plays the agent's side effects (files it writes, git commands) before the recorded stdout.

## Fixtures

`fixtures/manifest.json` lists every scenario with its provenance:
- **recorded**: Claude Code stdout from T3 Code's transcripts at f9b19a7, MIT (`fixtures/claude/LICENSE.t3code`)
- **from docs**: hand-written from the documented formats

`fixtures/golden/` pins the events each turn maps to. After an intended mapper change, run `bun run goldens` here and review the diff.
