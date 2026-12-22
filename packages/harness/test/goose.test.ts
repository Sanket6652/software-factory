import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  createExecDriver,
  createGooseMapper,
  DEFAULT_PERMISSION_POLICY,
  gooseProtocol,
  type HarnessEvent,
  isolatedLayout,
  MODEL_PROXY_PLACEHOLDER_KEY,
  type PermissionPolicy as P,
  type ProcessRunner,
  type SessionSpec,
  UNKNOWN_COST,
  type Usage,
} from "../src/index.ts";
import { createSecretGuard } from "../src/secrets.ts";
import { checkEventInvariants } from "../src/testkit/index.ts";
import { createTurnTracker, type TurnOutcome } from "../src/turn.ts";

const spec = (o: Partial<SessionSpec> = {}): SessionSpec => ({
  runId: "run/1",
  stageId: "impl.1",
  cwd: "/w",
  env: {},
  permissions: DEFAULT_PERMISSION_POLICY,
  isolation: { configDir: "/run/x/goose" },
  ...o,
});
const pol = (mode: P["mode"], allowTools: string[], denyTools: string[] = []): P => ({
  mode,
  allowTools,
  denyTools,
  onDenied: "continue",
});
const inv = (o: Partial<SessionSpec>, prompt = "hi", resume?: string) =>
  gooseProtocol().invocation({
    spec: spec(o),
    prompt,
    ...(resume ? { resumeSessionId: resume } : {}),
  });
const arg = (a: readonly string[], flag: string) => a[a.indexOf(flag) + 1];
type Ext = Record<string, { available_tools?: string[] }>;
const ext = (o: Partial<SessionSpec>): Ext => {
  const raw = inv(o).env.EXTENSIONS;
  // goose's own default config enables developer with every tool, so this must always be set.
  expect(raw).toBeTypeOf("string");
  return JSON.parse(raw as string);
};
const tools = (permissions: P) => {
  const t = ext({ permissions }).developer?.available_tools;
  expect(t?.length, "empty available_tools means ALL tools").toBeGreaterThan(0);
  return [...(t ?? [])].sort();
};
const ALL = ["edit", "shell", "tree", "write"];

describe("goose tool policy becomes EXTENSIONS", () => {
  it.each([
    [pol("sandbox-boundary", []), ALL],
    [pol("sandbox-boundary", [], ["Bash(git push *)"]), ["edit", "tree", "write"]],
    [pol("sandbox-boundary", [], ["Read"]), ["edit", "shell", "write"]],
    [pol("sandbox-boundary", [], ["Grep"]), ["edit", "shell", "write"]],
    [pol("sandbox-boundary", [], ["MultiEdit"]), ["shell", "tree", "write"]],
    [pol("allowlist", ["Read", "Glob"]), ["tree"]],
    [pol("allowlist", ["Read", "Bash"], ["Bash"]), ["tree"]],
    [pol("allowlist", ["Write(./out/**)", "Bash"]), ["shell"]],
  ])("%j -> %j", (p, expected) => expect(tools(p)).toEqual(expected));

  it.each([
    pol("allowlist", []),
    pol("allowlist", ["Write(./out/**)"]),
    pol("allowlist", ["Bash"], ["Bash"]),
    pol("allowlist", ["WebFetch"]),
    pol("sandbox-boundary", [], ["*"]),
  ])("no tool left: developer absent, not an empty list: %j", (permissions) => {
    expect(ext({ permissions }).developer).toBeUndefined();
  });

  const layout = isolatedLayout("goose", {
    runDir: "/run/x",
    cwd: "/w",
    mcpServers: { factory: "http://gw/f", gh: "http://gw/g" },
  });
  const mcp = (p: P) =>
    ext({ permissions: p, env: { EXTENSIONS: layout.env.EXTENSIONS as string } });
  it.each([
    [pol("allowlist", ["mcp__factory__*"]), ["factory"]],
    [pol("allowlist", ["mcp__gh"]), ["gh"]],
    [pol("allowlist", ["mcp__*"]), ["factory", "gh"]],
    [pol("allowlist", ["Read"]), []],
    [pol("sandbox-boundary", [], ["mcp__gh__*"]), ["factory"]],
    [pol("sandbox-boundary", [], ["mcp__gh"]), ["factory"]],
    [pol("sandbox-boundary", [], ["mcp__gh__delete_repo"]), ["factory"]],
    [pol("allowlist", ["mcp__gh__a"], ["mcp__gh__a"]), []],
    [pol("allowlist", ["mcp__gh__*(path*)"]), []],
    [pol("allowlist", ["mcp__gh(path*)"]), []],
    [pol("allowlist", ["mcp__gh__*", "mcp__factory__ask"], ["mcp__*__delete_repo"]), ["factory"]],
    [pol("allowlist", ["mcp__gh__a"], ["mcp__*__a"]), []],
    [pol("sandbox-boundary", [], ["mcp__g*__delete_repo"]), ["factory"]],
  ])("MCP servers kept for %j -> %j", (p, kept) => {
    const e = mcp(p);
    delete e.developer;
    expect(Object.keys(e).sort()).toEqual(kept);
  });
  it("tool lists: one tool, or one removed from an explicit list", () => {
    expect(mcp(pol("allowlist", ["mcp__factory__ask"])).factory?.available_tools).toEqual(["ask"]);
    const some = pol("allowlist", ["mcp__gh__a", "mcp__gh__b"], ["mcp__gh__a"]);
    expect(mcp(some).gh?.available_tools).toEqual(["b"]);
    expect(mcp(pol("allowlist", ["mcp__factory__*"])).factory?.available_tools ?? []).toEqual([]);
  });
  it("an extension's own tool list is narrowed, never replaced", () => {
    const gh = { type: "streamable_http", available_tools: ["a", "b"] };
    const own = (...allow: string[]) =>
      ext({ permissions: pol("allowlist", allow), env: { EXTENSIONS: JSON.stringify({ gh }) } }).gh;
    expect(own("mcp__gh__b", "mcp__gh__c")?.available_tools).toEqual(["b"]);
    expect(own("mcp__gh__c")).toBeUndefined();
    expect(own("mcp__gh__*")?.available_tools).toEqual(["a", "b"]);
  });
  it("a caller's developer tool list narrows the policy list, never widens it", () => {
    const dev = (...available_tools: string[]) =>
      ext({
        permissions: pol("sandbox-boundary", []),
        env: { EXTENSIONS: JSON.stringify({ developer: { available_tools } }) },
      }).developer?.available_tools;
    expect(dev("shell", "nope")).toEqual(["shell"]);
    expect(dev()).toEqual(["shell", "write", "edit", "tree"]);
  });
  it("a caller's enabled:false drops the developer extension and survives on MCP entries", () => {
    const out = ext({
      permissions: pol("sandbox-boundary", []),
      env: {
        EXTENSIONS: JSON.stringify({
          developer: { enabled: false },
          docs: { type: "stdio", cmd: "x", enabled: false },
        }),
      },
    });
    expect(out).not.toHaveProperty("developer");
    expect(out.docs).toMatchObject({ enabled: false });
  });
});

describe("goose invocation", () => {
  it("the proxy URL, not the model prefix, picks the provider", () => {
    const a = inv({ model: "openai/x", modelProxy: { baseUrl: "http://p/anthropic" } });
    expect(arg(a.args, "--provider")).toBe("anthropic");
    expect(a.env.ANTHROPIC_HOST).toBe("http://p/anthropic");
    expect(a.env.OPENAI_BASE_URL).toBeUndefined();
    expect(
      arg(inv({ model: "x", modelProxy: { baseUrl: "http://p/openai/v1/" } }).args, "--provider"),
    ).toBe("openai");
    for (const route of ["ollama", "openai-compatible"]) {
      const local = inv({ model: "qwen", modelProxy: { baseUrl: `http://p/${route}/v1` } });
      expect(arg(local.args, "--provider")).toBe("openai");
      expect(local.env.OPENAI_BASE_URL).toBe(`http://p/${route}/v1`);
      expect(local.env.ANTHROPIC_HOST).toBeUndefined();
    }
  });
  it("a proxy gets the native model id unchanged; direct use drops one vendor prefix", () => {
    const proxied = inv({ model: "openai/gpt-4.1", modelProxy: { baseUrl: "http://p/openai/v1" } });
    expect(arg(proxied.args, "--model")).toBe("openai/gpt-4.1");
    expect(arg(proxied.args, "--provider")).toBe("openai");
    const direct = inv({ model: "openai/gpt-4.1" });
    expect(arg(direct.args, "--model")).toBe("gpt-4.1");
    expect(arg(direct.args, "--provider")).toBe("openai");
  });
  it("argv, env, sanitized deterministic session name, prompt on stdin, resume", () => {
    const a = inv({ model: "m1", limits: { maxTurns: 7 } }, "do it");
    expect(a.stdin).toBe("do it");
    expect(a.args).toEqual(
      expect.arrayContaining(["run", "--output-format", "stream-json", "--instructions", "-"]),
    );
    expect(arg(a.args, "--model")).toBe("m1");
    expect(arg(a.args, "--max-turns")).toBe("7");
    expect(a.args).not.toContain("--no-session");
    expect(arg(a.args, "--name")).toBe("factory-run-1-impl-1");
    expect(a.env).toMatchObject({
      GOOSE_MODE: "auto",
      GOOSE_TELEMETRY_ENABLED: "false",
      CONTEXT_FILE_NAMES: "[]",
      GOOSE_PATH_ROOT: "/run/x/goose",
    });
    const r = inv({}, "go", "factory-r-s").args;
    expect(r).toContain("--resume");
    expect(arg(r, "--name")).toBe("factory-r-s");
  });
  it.each([
    [{ model: "claude-x", modelProxy: { baseUrl: "http://p/anthropic" } }, "claude-x", "anthropic"],
    [{ model: "gpt-x", modelProxy: { baseUrl: "http://p/openai" } }, "gpt-x", "openai"],
    [{ model: "gpt-x", modelProxy: { baseUrl: "http://p/openai/v1" } }, "gpt-x", "openai"],
  ])("proxy %j uses placeholder credentials only", (o, model, provider) => {
    const i = inv(o);
    expect(arg(i.args, "--model")).toBe(model);
    expect(arg(i.args, "--provider")).toBe(provider);
    const key = i.env.ANTHROPIC_API_KEY ?? i.env.OPENAI_API_KEY;
    expect(key).toBeTruthy();
    expect(key).not.toMatch(/^sk-/);
    if (provider === "anthropic") {
      expect(i.env).toMatchObject({
        ANTHROPIC_HOST: o.modelProxy.baseUrl,
        ANTHROPIC_API_KEY: MODEL_PROXY_PLACEHOLDER_KEY,
      });
    } else expect(i.env.OPENAI_BASE_URL).toBe(o.modelProxy.baseUrl);
    expect(inv({}).env.ANTHROPIC_API_KEY).toBeUndefined();
  });
  it.each(["!rm -rf /", "  !ls", "/exit", "\n/recipe x", "\t ! x", "\u0085!ls"])(
    "prompt %j cannot start with ! or / (goose runs those as commands)",
    (prompt) => {
      const { stdin } = inv({}, prompt);
      expect(stdin.trimStart()[0]).not.toMatch(/[!/]/);
      expect(stdin).toContain(prompt.trim());
    },
  );
  it.each(["plain", "a !b /c", "-flag"])("ordinary prompt %j is unchanged", (p) => {
    expect(inv({}, p).stdin).toBe(p);
  });
});

// ---- stream mapping ----
const meta = { userVisible: true, agentVisible: true };
const msg = (id: string | null, role: string, content: unknown[], m: object = meta) =>
  JSON.stringify({ type: "message", message: { id, role, created: 0, content, metadata: m } });
const text = (t: string) => ({ type: "text", text: t });
const req = (id: string, name: string, args: unknown = {}) => ({
  type: "toolRequest",
  id,
  toolCall: { status: "success", value: { name, arguments: args } },
});
const resp = (id: string, out: string, sc?: object, isError = false) => ({
  type: "toolResponse",
  id,
  toolResult: {
    status: "success",
    value: { content: [text(out)], ...(sc ? { structuredContent: sc } : {}), isError },
  },
});
const complete = (o: object = {}) => JSON.stringify({ type: "complete", total_tokens: 0, ...o });
const errLine = (error: string) => JSON.stringify({ type: "error", error });
const errMsg = (kind: string, message: string) =>
  msg("e1", "assistant", [{ type: "error", kind, message }]);
const call = (name: string, args: object, response: object, last = complete()) => [
  msg("m", "assistant", [req("c1", name, args)]),
  msg(null, "user", [response]),
  last,
];
const Z: Usage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
};
const EXIT0: TurnOutcome = { kind: "exited", exit: { code: 0, signal: null } };
const EXIT1: TurnOutcome = { kind: "exited", exit: { code: 1, signal: null } };
const INT: TurnOutcome = { kind: "interrupted", exit: { code: null, signal: "SIGINT" } };

function run(
  lines: string[],
  opts: Parameters<typeof createGooseMapper>[0] = {},
  outcome = EXIT0,
  interrupt = false,
) {
  const t = createTurnTracker({
    turn: 1,
    firstSeq: 0,
    mapper: createGooseMapper(opts),
    permissions: DEFAULT_PERMISSION_POLICY,
  });
  const events: HarnessEvent[] = [...t.start()];
  if (interrupt) t.markInterrupted();
  for (const l of lines) events.push(...t.line(l).events);
  if (!t.state.done) events.push(...t.finish(outcome));
  expect(checkEventInvariants(events)).toEqual([]);
  return {
    events,
    state: t.state,
    of: <T extends HarnessEvent["type"]>(ty: T) =>
      events.filter((e) => e.type === ty) as Extract<HarnessEvent, { type: T }>[],
  };
}

describe("goose mapper", () => {
  it("session.started once; same-id messages are deltas of one message; user/hidden skipped; thinking is reasoning", () => {
    const r = run(
      [
        JSON.stringify({ type: "notification", extension_id: "developer", log: { message: "x" } }),
        msg("m1", "assistant", [
          { type: "thinking", thinking: "hmm", signature: "s" },
          text("Hel"),
        ]),
        msg("m1", "assistant", [text("lo")]),
        msg("m2", "assistant", [text("Bye")]),
        msg("u1", "user", [text("echo")]),
        msg("h1", "assistant", [text("hidden")], { userVisible: false, agentVisible: true }),
        complete(),
      ],
      { sessionId: "factory-r-s" },
    );
    expect(r.of("session.started").map((e) => e.sessionId)).toEqual(["factory-r-s"]);
    const text_ = r.of("message.delta").filter((e) => e.channel === "text");
    expect(text_.map((e) => e.text)).toEqual(["Hel", "lo", "Bye"]);
    expect(text_[0]?.messageId).toBe(text_[1]?.messageId);
    expect(text_[2]?.messageId).not.toBe(text_[0]?.messageId);
    const done = r.of("message.completed").map((e) => [e.channel, e.text]);
    expect(done).toContainEqual(["text", "Hello"]);
    expect(done).toContainEqual(["reasoning", "hmm"]);
    expect(done).toContainEqual(["text", "Bye"]);
    expect(done).toHaveLength(3);
    expect(r.state).toMatchObject({ status: "completed", result: "Bye", sessionId: "factory-r-s" });
  });
  it.each([
    ["shell", "command"],
    ["developer__shell", "command"],
    ["write", "file_change"],
    ["edit", "file_change"],
    ["tree", "search"],
    ["read_image", "file_read"],
    ["gh__search", "mcp"],
    ["wat", "other"],
  ])("tool %s has kind %s", (name, kind) => {
    const r = run(call(name, {}, resp("c1", "ok")));
    expect(r.of("tool.started")[0]).toMatchObject({ callId: "c1", kind });
    expect(r.of("tool.completed")[0]?.status).toBe("ok");
  });
  it.each([
    [resp("c1", "o", { stdout: "o", stderr: "", exit_code: 0 }), 0, "completed", "ok"],
    [resp("c1", "b", { stdout: "", stderr: "b", exit_code: 2 }, true), 2, "failed", "error"],
    [resp("c1", "t", { stdout: "", stderr: "", exit_code: null }, true), null, "failed", "error"],
    [resp("c1", "?"), null, "completed", "ok"],
    [
      { type: "toolResponse", id: "c1", toolResult: { status: "error", error: "boom" } },
      null,
      "failed",
      "error",
    ],
  ])("shell result %j", (response, exitCode, cmdStatus, toolStatus) => {
    const r = run(call("shell", { command: "make" }, response));
    expect(r.of("tool.completed")[0]?.status).toBe(toolStatus);
    expect(r.of("command.executed")[0]).toMatchObject({
      command: "make",
      exitCode,
      status: cmdStatus,
    });
  });
  it("file.changed only when write succeeded", () => {
    const w = { path: "/w/a.ts", content: "x" };
    expect(run(call("write", w, resp("c1", "done"))).of("file.changed")).toMatchObject([
      { path: "/w/a.ts", kind: "update" },
    ]);
    expect(run(call("write", w, resp("c1", "no", undefined, true))).of("file.changed")).toEqual([]);
  });
  it("a command that exits non-zero failed, even when goose does not flag an error", () => {
    const call = { status: "success", value: { name: "shell", arguments: { command: "false" } } };
    const value = { content: [], isError: false, structuredContent: { exit_code: 1 } };
    const r = run([
      msg("m1", "assistant", [{ type: "toolRequest", id: "c1", toolCall: call }]),
      msg("u1", "user", [
        { type: "toolResponse", id: "c1", toolResult: { status: "success", value } },
      ]),
      complete(),
    ]);
    expect(r.of("command.executed")).toMatchObject([{ exitCode: 1, status: "failed" }]);
  });
  it("an invalid tool call from the model neither crashes nor stays open or ok", () => {
    const bad = {
      type: "toolRequest",
      id: "t9",
      toolCall: { status: "error", error: "invalid JSON" },
    };
    const badResp = { type: "toolResponse", id: "t9", toolResult: { status: "error", error: "x" } };
    for (const lines of [
      [msg("m", "assistant", [bad]), complete()],
      [msg("m", "assistant", [bad]), msg(null, "user", [badResp]), complete()],
    ]) {
      const r = run(lines);
      expect(r.of("tool.completed").filter((e) => e.status === "ok")).toEqual([]);
      expect(r.state.status).toBe("completed");
    }
  });
  it("tool output clipped at 65536 chars", () => {
    const r = run(
      call("shell", { command: "yes" }, resp("c1", "x".repeat(70000), { exit_code: 0 })),
    );
    expect(r.of("tool.completed")[0]?.output?.length).toBeLessThanOrEqual(65536);
    expect(r.of("tool.completed")[0]?.truncated).toBe(true);
  });
  it.each([
    [undefined, "factory__ask"],
    ["mcp__q__ask", "q__ask"],
  ])("ask tool %s as %s is a question", (askTool, name) => {
    const r = run(
      call(name, { question: "Which db?" }, resp("c1", "queued")),
      askTool ? { askTool } : {},
    );
    expect(r.of("tool.started")[0]?.kind).toBe("question");
    expect(r.of("question.asked")).toMatchObject([{ questionId: "c1", text: "Which db?" }]);
  });
});

describe("goose usage: totals are cumulative over the session", () => {
  const prior = {
    usage: { ...Z, inputTokens: 120, outputTokens: 60, cacheReadTokens: 20 },
    cost: { usd: 0.1, source: "reported" as const },
  };
  const done = {
    input_tokens: 200,
    output_tokens: 100,
    cache_read_input_tokens: 50,
    cache_write_input_tokens: 7,
    cost_usd: 0.3,
  };
  it("first turn reports totals; later turns subtract prior", () => {
    const first = run([complete(done)]);
    expect(first.state.usage).toEqual({
      ...Z,
      inputTokens: 200,
      outputTokens: 100,
      cacheReadTokens: 50,
      cacheWriteTokens: 7,
    });
    expect(first.state.cost).toEqual({ usd: 0.3, source: "reported" });
    expect(first.of("usage")).toHaveLength(1);
    const next = run([complete(done)], { prior });
    expect(next.state.usage).toEqual({
      ...Z,
      inputTokens: 80,
      outputTokens: 40,
      cacheReadTokens: 30,
      cacheWriteTokens: 7,
    });
    expect(next.state.cost.usd).toBeCloseTo(0.2, 9);
  });
  it("never negative when prior is larger", () => {
    const r = run([complete({ input_tokens: 10, output_tokens: 1, cost_usd: 0.01 })], { prior });
    expect(r.state.usage).toEqual(Z);
    expect(r.state.cost.usd ?? 0).toBeGreaterThanOrEqual(0);
  });
  it("cost is unknown when an earlier turn's cost was", () => {
    const r = run([complete(done)], { prior: { ...prior, cost: UNKNOWN_COST } });
    expect(r.state.cost.usd).toBeNull();
  });
  it("a resumed session keeps the id it was resumed with", () => {
    const mapper = gooseProtocol().createMapper(spec(), { ...prior, sessionId: "factory-old" });
    expect(mapper.map({ type: "complete" }).events[0]).toEqual({
      type: "session.started",
      sessionId: "factory-old",
    });
  });
  it("no cost_usd: unreported; no token fields: no usage event", () => {
    expect(run([complete({ input_tokens: 5, output_tokens: 1 })]).state.cost.source).not.toBe(
      "reported",
    );
    const none = run([JSON.stringify({ type: "complete" })]);
    expect(none.of("usage")).toEqual([]);
    expect(none.state.status).toBe("completed");
  });
});

describe("goose errors are failures with a code", () => {
  it.each([
    ["authentication", "bad key", "auth_failed", false],
    ["creditsExhausted", "no credit", "budget_exceeded", false],
    ["resourceExhausted", "too many turns", "max_turns", false],
    ["other", "Request failed: 401 Unauthorized", "auth_failed", false],
    ["other", "403 Forbidden", "auth_failed", false],
    ["other", "Rate limit exceeded (429)", "rate_limited", true],
    ["other", "kaboom", "harness_error", false],
  ])("block kind %s %j -> %s", (kind, message, code, retryable) => {
    const r = run(
      [msg("m", "assistant", [text("partial")]), errMsg(kind, message), errLine(message)],
      {},
      EXIT1,
    );
    expect(r.state.status).toBe("failed");
    expect(r.state.error).toMatchObject({ code, fatal: true });
    expect(r.state.error?.retryable ?? false).toBe(retryable);
  });
  it("a bare error record is classified from its text", () => {
    expect(run([errLine("HTTP 429 Too Many Requests")]).state.error).toMatchObject({
      code: "rate_limited",
      retryable: true,
    });
  });
  it("error closes an open tool and later lines are ignored", () => {
    const r = run(
      [
        msg("m", "assistant", [req("c", "shell", { command: "x" })]),
        errLine("boom"),
        complete({ input_tokens: 1 }),
      ],
      {},
      EXIT1,
    );
    expect(r.of("tool.completed")[0]?.status).toBe("cancelled");
    expect(r.state).toMatchObject({ status: "failed", linesAfterTerminal: 1 });
  });
  it("exit without a terminal record is a crash", () => {
    expect(run([msg("m", "assistant", [text("half")])], {}, EXIT1).state.error?.code).toBe(
      "harness_crashed",
    );
  });
});

describe("goose interrupt with an open tool call", () => {
  const open = [msg("m", "assistant", [req("c1", "shell", { command: "sleep 99" })])];
  it.each([[[]], [[errLine("Headless run interrupted")]]])(
    "extra lines %j: call cancelled, turn interrupted",
    (extra) => {
      const r = run([...open, ...extra], {}, INT, true);
      expect(r.of("tool.completed")).toMatchObject([{ callId: "c1", status: "cancelled" }]);
      expect(r.state).toMatchObject({ status: "interrupted", error: undefined });
    },
  );
});

describe("goose through the exec driver", () => {
  it("odd chunk boundaries, secret redaction, prompt on stdin", async () => {
    const secret = "test-token-0123456789abcdef";
    const guard = createSecretGuard();
    guard.addCredential(secret);
    const out = `${msg("m1", "assistant", [text(`key is ${secret} é`)])}\n${complete({ input_tokens: 2, output_tokens: 1 })}\n`;
    const bytes = new TextEncoder().encode(out);
    const chunks: Uint8Array[] = [];
    for (let i = 0; i < bytes.length; i += 7) chunks.push(bytes.slice(i, i + 7));
    let stdin: string | undefined;
    const runner: ProcessRunner = {
      async spawn(s) {
        stdin = s.stdin;
        return {
          ok: true,
          process: {
            stdout: (async function* () {
              yield* chunks;
            })(),
            stderr: (async function* () {})(),
            exit: Promise.resolve({ code: 0, signal: null }),
            kill() {},
          },
        };
      },
    };
    const driver = createExecDriver({ protocol: gooseProtocol(), runner, secretGuard: guard });
    const started = await driver.start(spec());
    if (!started.ok) throw new Error(started.error.message);
    const turn = started.value.sendTurn({ prompt: "!hack" });
    if (!turn.ok) throw new Error(turn.error.message);
    const events: HarnessEvent[] = [];
    for await (const e of turn.value.events) events.push(e);
    const result = await turn.value.result;
    expect(checkEventInvariants(events)).toEqual([]);
    expect(JSON.stringify([events, result])).not.toContain(secret);
    expect(result.status).toBe("completed");
    expect(result.usage.inputTokens).toBe(2);
    expect(stdin?.trimStart()[0]).not.toBe("!");
  });
});

describe("goose resume keeps the session's tools", () => {
  // goose --resume restores the extensions saved in the session, whatever EXTENSIONS says now.
  const driver = createExecDriver({
    protocol: gooseProtocol(),
    runner: {
      spawn: async () => ({
        ok: true,
        process: {
          stdout: (async function* () {
            yield new TextEncoder().encode(`${complete()}\n`);
          })(),
          stderr: (async function* () {})(),
          exit: Promise.resolve({ code: 0, signal: null }),
          kill() {},
        },
      }),
    },
  });
  const shell = spec({ permissions: pol("allowlist", ["Bash", "Read"]) });
  const tree = spec({ permissions: pol("allowlist", ["Read"]) });
  const withMcp = { ...tree.permissions, allowTools: ["Read", "mcp__gh__*"] };
  const env = { EXTENSIONS: JSON.stringify({ gh: { type: "streamable_http", uri: "http://g" } }) };
  it.each([
    ["shell dropped", shell, tree, false],
    ["shell added", tree, shell, false],
    ["MCP server dropped", spec({ permissions: withMcp, env }), spec({ ...tree, env }), false],
    ["same tools", shell, shell, true],
  ])("%s", async (_, before, after, resumes) => {
    const started = await driver.start(before);
    if (!started.ok) throw new Error(started.error.message);
    const turn = started.value.sendTurn({ prompt: "go" });
    if (!turn.ok) throw new Error(turn.error.message);
    await turn.value.result;
    const bundle = started.value.exportSession();
    if (!bundle.ok) throw new Error(bundle.error.message);
    const resumed = await driver.resume(bundle.value, after);
    expect(resumed.ok).toBe(resumes);
    if (!resumed.ok) expect(resumed.error.code).toBe("resume_mismatch");
    const { resumeKey: _key, ...old } = bundle.value;
    expect((await driver.resume(old, before)).ok).toBe(false);
  });
});

describe("goose mapper never throws", () => {
  const keys = [
    "type",
    "id",
    "message",
    "content",
    "role",
    "toolCall",
    "toolResult",
    "status",
    "value",
    "name",
    "text",
    "error",
    "kind",
    "total_tokens",
    "input_tokens",
    "cost_usd",
    "metadata",
    "userVisible",
  ];
  const json: fc.Arbitrary<unknown> = fc.letrec((tie) => ({
    v: fc.oneof(
      { depthSize: "small" },
      fc.string(),
      fc.integer(),
      fc.constant(null),
      fc.boolean(),
      fc.array(tie("v"), { maxLength: 3 }),
      fc.dictionary(fc.constantFrom(...keys), tie("v"), { maxKeys: 5 }),
    ),
  })).v;
  const obj = (j: unknown) => (j && typeof j === "object" ? j : {});
  const record = fc.oneof(
    json.map((j) => JSON.stringify({ type: "message", message: j })),
    json.map((j) => JSON.stringify({ type: "complete", ...obj(j) })),
    json.map((j) => JSON.stringify({ type: "error", error: j })),
    json.map((j) => JSON.stringify({ type: "notification", ...obj(j) })),
    json.map((j) => JSON.stringify(j)),
  );
  it("odd input yields valid event streams", () => {
    fc.assert(
      fc.property(fc.array(record, { maxLength: 8 }), fc.boolean(), (lines, interrupt) => {
        const r = run(
          lines,
          { prior: { usage: Z, cost: { usd: 0, source: "reported" } } },
          interrupt ? INT : EXIT0,
          interrupt,
        );
        expect(
          r.events.some((e) => e.type === "error" && e.error.message.startsWith("could not map")),
        ).toBe(false);
      }),
      { numRuns: 300 },
    );
  });
});
