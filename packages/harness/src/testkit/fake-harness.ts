/**
 * The fake harness: a stand-in for the `claude` or `codex` CLI that replays a
 * recorded or hand-written stdout stream from `fixtures/manifest.json`.
 *
 * Run it with the current runtime: `node fake-harness.ts <agent args>` or
 * `bun fake-harness.ts <agent args>`. It checks the arguments the way the real
 * CLI would need them (stream-json output, the resume id on follow-up turns),
 * reads the prompt from stdin, picks the scenario turn whose prompt matches,
 * runs the turn's `run` script if it has one (the agent's side effects: files
 * it writes, git commands it runs), and writes that turn's lines to stdout.
 *
 * Knobs, all through env:
 * - `FAKE_HARNESS_SCENARIO`   scenario name, e.g. `claude/simple` (required)
 * - `FAKE_HARNESS_MANIFEST`   manifest path (default: the package's fixtures)
 * - `FAKE_HARNESS_PROMPT_MATCH` `exact` (default): a turn's prompt equals the
 *   prompt sent; `contains`: the first turn whose prompt occurs in the prompt
 *   sent, for callers that build long prompts around a marker
 * - `FAKE_HARNESS_DELAY_MS`   pause between lines
 * - `FAKE_HARNESS_CHUNK_BYTES` write in pieces of this many bytes, splitting lines
 * - `FAKE_HARNESS_MALFORMED_AT` comma-separated line indexes to put a garbage line before
 * - `FAKE_HARNESS_CRASH_AFTER` exit after writing this many lines
 * - `FAKE_HARNESS_CRASH_CODE` exit code for the crash (default 1)
 * - `FAKE_HARNESS_CRASH_PARTIAL` with CRASH_AFTER: write half of the next line first
 * - `FAKE_HARNESS_HANG_AFTER` stop writing after this many lines and wait forever
 * - `FAKE_HARNESS_IGNORE_SIGNALS` `1`: ignore SIGINT and SIGTERM (only SIGKILL works)
 * - `FAKE_HARNESS_LINGER_MS`  wait this long after the last line before exiting
 * - `FAKE_HARNESS_EXIT_CODE`  exit code after a full replay (default 0)
 * - `FAKE_HARNESS_RECORD`     append `{ args, prompt, env }` as one JSON line to this file
 * - `FAKE_HARNESS_RECORD_ENV` comma-separated env names whose values to record
 *
 * A manifest turn may carry `run`: a `sh -c` script run in the working
 * directory, with the harness's env, before any line is written. Its output
 * goes to stderr, so stdout stays the recorded stream.
 *
 * Exit codes of its own: 64 bad usage, 65 wrong resume id, 66 unknown prompt,
 * 67 the turn's `run` script failed.
 */

import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

interface ManifestTurn {
  readonly prompt: string;
  readonly stdout: string;
  readonly run?: string;
}
interface ManifestScenario {
  readonly name: string;
  readonly harness: "claude-code" | "codex" | "opencode" | "pi" | "goose";
  readonly sessionId: string;
  readonly turns: readonly ManifestTurn[];
}

const env = process.env;

function fail(code: number, message: string): never {
  process.stderr.write(`fake-harness: ${message}\n`);
  process.exit(code);
}

function intEnv(name: string): number | undefined {
  const raw = env[name];
  if (raw === undefined || raw === "") return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) fail(64, `${name} must be a non-negative integer`);
  return value;
}

function flagValue(args: readonly string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i === -1 ? undefined : args[i + 1];
}

function write(data: string): Promise<void> {
  return new Promise((done) => {
    process.stdout.write(data, () => done());
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

function hang(): Promise<never> {
  setInterval(() => {}, 1 << 30);
  return new Promise<never>(() => {});
}

async function readStdin(): Promise<string> {
  const parts: Buffer[] = [];
  for await (const chunk of process.stdin) {
    parts.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
  }
  return Buffer.concat(parts).toString("utf8");
}

const here = dirname(fileURLToPath(import.meta.url));
const manifestPath = env.FAKE_HARNESS_MANIFEST ?? resolve(here, "../../fixtures/manifest.json");
const scenarioName = env.FAKE_HARNESS_SCENARIO;
if (!scenarioName) fail(64, "FAKE_HARNESS_SCENARIO is not set");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
  scenarios: ManifestScenario[];
};
const scenario = manifest.scenarios.find((s) => s.name === scenarioName);
if (!scenario) fail(64, `no scenario named ${scenarioName}`);

if (env.FAKE_HARNESS_IGNORE_SIGNALS === "1") {
  process.on("SIGINT", () => {});
  process.on("SIGTERM", () => {});
} else {
  // Claude Code documents exit 143 on SIGTERM; 130 is the shell convention for SIGINT.
  process.on("SIGINT", () => process.exit(130));
  process.on("SIGTERM", () => process.exit(143));
}

const args = process.argv.slice(2);
let resumeId: string | undefined;
if (scenario.harness === "claude-code") {
  if (!args.includes("-p") && !args.includes("--print")) fail(64, "expected -p");
  if (flagValue(args, "--output-format") !== "stream-json") {
    fail(64, "expected --output-format stream-json");
  }
  if (!args.includes("--verbose")) fail(64, "stream-json in print mode needs --verbose");
  resumeId = flagValue(args, "--resume");
} else if (scenario.harness === "codex") {
  if (args[0] !== "exec") fail(64, "expected the exec subcommand");
  if (!args.includes("--json")) fail(64, "expected --json");
  if (args[args.length - 1] !== "-") fail(64, "expected - (prompt on stdin) as the last argument");
  resumeId = flagValue(args, "resume");
} else if (scenario.harness === "opencode") {
  if (args[0] !== "run") fail(64, "expected the run subcommand");
  if (flagValue(args, "--format") !== "json") fail(64, "expected --format json");
  resumeId = flagValue(args, "--session") ?? flagValue(args, "-s");
} else if (scenario.harness === "goose") {
  if (args[0] !== "run") fail(64, "expected the run subcommand");
  if (flagValue(args, "--output-format") !== "stream-json") {
    fail(64, "expected --output-format stream-json");
  }
  if (flagValue(args, "--instructions") !== "-") fail(64, "expected --instructions - (stdin)");
  resumeId = args.includes("--resume") ? flagValue(args, "--name") : undefined;
} else if (scenario.harness === "pi") {
  if (flagValue(args, "--mode") !== "json") fail(64, "expected --mode json");
  if (!args.includes("-p") && !args.includes("--print")) fail(64, "expected -p or --print");
  resumeId = flagValue(args, "--session");
} else {
  fail(64, `unsupported harness ${String(scenario.harness)}`);
}

const prompt = await readStdin();
const matchMode = env.FAKE_HARNESS_PROMPT_MATCH ?? "exact";
if (matchMode !== "exact" && matchMode !== "contains") {
  fail(64, "FAKE_HARNESS_PROMPT_MATCH must be exact or contains");
}
const turnIndex = scenario.turns.findIndex((t) =>
  matchMode === "contains"
    ? prompt.includes(t.prompt)
    : t.prompt === prompt || t.prompt === prompt.trim(),
);
if (turnIndex === -1)
  fail(66, `no turn in ${scenario.name} for prompt ${JSON.stringify(prompt.slice(0, 80))}`);
if (turnIndex > 0 && resumeId !== scenario.sessionId) {
  fail(
    65,
    `turn ${turnIndex + 1} of ${scenario.name} must resume ${scenario.sessionId}, got ${resumeId ?? "no resume id"}`,
  );
}
if (resumeId !== undefined && resumeId !== scenario.sessionId) {
  fail(65, `no session ${resumeId}`);
}

if (env.FAKE_HARNESS_RECORD) {
  const recorded: Record<string, string | undefined> = {};
  for (const name of (env.FAKE_HARNESS_RECORD_ENV ?? "").split(",").filter(Boolean)) {
    recorded[name] = env[name];
  }
  appendFileSync(env.FAKE_HARNESS_RECORD, `${JSON.stringify({ args, prompt, env: recorded })}\n`);
}

const turn = scenario.turns[turnIndex] as ManifestTurn;
if (turn.run !== undefined) {
  const script = spawnSync("sh", ["-c", turn.run], { stdio: "pipe", env: process.env });
  if (script.stdout?.length) process.stderr.write(script.stdout);
  if (script.stderr?.length) process.stderr.write(script.stderr);
  if (script.status !== 0) fail(67, `the run script of turn ${turnIndex + 1} failed`);
}
const lines = readFileSync(resolve(dirname(manifestPath), turn.stdout), "utf8")
  .split("\n")
  .filter((line) => line.length > 0 && !line.startsWith("#"));

const delayMs = intEnv("FAKE_HARNESS_DELAY_MS") ?? 0;
const chunkBytes = intEnv("FAKE_HARNESS_CHUNK_BYTES");
const crashAfter = intEnv("FAKE_HARNESS_CRASH_AFTER");
const crashCode = intEnv("FAKE_HARNESS_CRASH_CODE") ?? 1;
const hangAfter = intEnv("FAKE_HARNESS_HANG_AFTER");
const lingerMs = intEnv("FAKE_HARNESS_LINGER_MS") ?? 0;
const exitCode = intEnv("FAKE_HARNESS_EXIT_CODE") ?? 0;
const malformedAt = new Set(
  (env.FAKE_HARNESS_MALFORMED_AT ?? "")
    .split(",")
    .filter(Boolean)
    .map((v) => Number(v)),
);

async function emit(text: string): Promise<void> {
  if (!chunkBytes) return write(text);
  const bytes = Buffer.from(text, "utf8");
  // Byte-sized pieces split lines and multi-byte characters, as a real pipe may.
  for (let i = 0; i < bytes.length; i += chunkBytes) {
    const piece = bytes.subarray(i, i + chunkBytes);
    await new Promise<void>((done) => process.stdout.write(piece, () => done()));
    await sleep(0);
  }
}

for (let i = 0; i <= lines.length; i++) {
  if (crashAfter === i) {
    const next = lines[i];
    if (env.FAKE_HARNESS_CRASH_PARTIAL === "1" && next)
      await emit(next.slice(0, Math.ceil(next.length / 2)));
    process.exit(crashCode);
  }
  if (hangAfter === i) await hang();
  if (i === lines.length) break;
  if (malformedAt.has(i)) await emit("this line is not json {\n");
  await emit(`${lines[i]}\n`);
  if (delayMs > 0) await sleep(delayMs);
}
if (lingerMs > 0) await sleep(lingerMs);
process.exit(exitCode);
