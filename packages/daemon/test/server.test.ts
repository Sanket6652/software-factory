import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { type IncomingMessage, request } from "node:http";
import { join } from "node:path";
import type { PtyServerFrame } from "@agentrail/contracts";
import { afterEach, describe, expect, it } from "vitest";
import {
  createDaemonServer,
  createHostRegistry,
  createPtyManager,
  createSessionVault,
  createWorktreeManager,
  type DaemonServerOptions,
  spawnSubprocessBackend,
} from "../src/index.ts";
import { fakeSpawner, git, initRepo, tempDirs, until } from "./support.ts";

const temps = tempDirs();
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  temps.clean();
});

const TOKEN = "test-token-for-the-daemon";
type Headers = Record<string, string>;

async function setup(options: Partial<DaemonServerOptions> & { real?: boolean } = {}) {
  const root = temps.make();
  const repo = join(root, "repo");
  mkdirSync(repo);
  initRepo(repo);
  const spawner = fakeSpawner();
  const pty = createPtyManager({
    stateDir: join(root, "state"),
    spawners: { local_byos: options.real ? spawnSubprocessBackend({ pty: false }) : spawner },
    settleMs: 10,
    idleAfterMs: 50,
  });
  const vault = createSessionVault({ stateDir: join(root, "state") });
  const server = createDaemonServer({
    version: "1.2.3",
    pty,
    vault,
    worktrees: createWorktreeManager({ worktreeBaseDir: join(root, "worktrees") }),
    hosts: createHostRegistry(),
    repos: () => [{ root: repo, directLocal: true }],
    token: TOKEN,
    ...options,
  });
  const { port, url } = await server.listen();
  cleanups.push(async () => {
    await server.close();
    await pty.close();
  });

  const send = (method: string, path: string, body: unknown, headers: Headers) =>
    new Promise<IncomingMessage>((resolve, reject) => {
      const text = body === undefined ? undefined : JSON.stringify(body);
      const req = request({
        host: "127.0.0.1",
        port,
        method,
        path: `/api/daemon${path}`,
        headers: {
          authorization: `Bearer ${TOKEN}`,
          ...(text === undefined
            ? {}
            : { "content-type": "application/json", "content-length": Buffer.byteLength(text) }),
          ...headers,
        },
      });
      req.on("response", resolve);
      req.on("error", reject);
      req.end(text);
    });
  // biome-ignore lint/suspicious/noExplicitAny: tests read the parsed JSON freely.
  type Reply = { status: number; body: any };
  const call = async (
    method: string,
    path: string,
    body?: unknown,
    headers: Headers = {},
  ): Promise<Reply> => {
    const res = await send(method, path, body, headers);
    let text = "";
    for await (const chunk of res) text += chunk;
    return { status: res.statusCode ?? 0, body: JSON.parse(text) };
  };
  /** Opens a session's event stream and collects its frames. */
  const watch = async (id: string, query = "", headers: Headers = {}) => {
    const res = await send("GET", `/sessions/${id}/stream${query}`, undefined, headers);
    const seen = { res, frames: [] as PtyServerFrame[], raw: "", ended: false };
    let rest = "";
    res.setEncoding("utf8");
    res.on("data", (chunk: string) => {
      seen.raw += chunk;
      const events = (rest + chunk).split("\n\n");
      rest = events.pop() ?? "";
      for (const event of events) {
        const data = /^data: (.*)$/m.exec(event)?.[1];
        if (data) seen.frames.push(JSON.parse(data));
      }
    });
    res.on("error", () => {});
    res.on("close", () => {
      seen.ended = true;
    });
    return seen;
  };
  const session = { command: ["agent"], repoRoot: repo, mode: "local_byos" };
  return { root, repo, port, url, pty, vault, server, spawner, call, watch, session };
}

describe("daemon server: who may call it", () => {
  it("binds to loopback and reports its health", async () => {
    const { call, url, port, session } = await setup();
    expect(url).toBe(`http://127.0.0.1:${port}`);
    await call("POST", "/sessions", session);
    const { status, body } = await call("GET", "/health");
    expect(status).toBe(200);
    expect(body).toMatchObject({ version: "1.2.3", pid: process.pid, activeSessions: 1 });
    expect(body.uptimeMs).toBeGreaterThanOrEqual(0);
  });

  it("refuses a Host that isn't its own, as after DNS rebinding", async () => {
    const { call, port } = await setup();
    for (const host of ["evil.example", `evil.example:${port}`, "127.0.0.1", "localhost:1"]) {
      expect(await call("GET", "/health", undefined, { host })).toEqual({
        status: 403,
        body: { error: "unexpected Host" },
      });
    }
    expect((await call("GET", "/health", undefined, { host: `localhost:${port}` })).status).toBe(
      200,
    );
  });

  it("refuses writes from another origin or in a form's content type", async () => {
    const { call, port, session, pty } = await setup();
    for (const origin of ["https://evil.example", "null", `https://127.0.0.1:${port}`]) {
      expect((await call("POST", "/sessions", session, { origin })).status).toBe(403);
    }
    const form = { "content-type": "text/plain" };
    expect((await call("POST", "/sessions", session, form)).status).toBe(415);
    expect(pty.list()).toEqual([]);
    const own = { origin: `http://127.0.0.1:${port}` };
    expect((await call("POST", "/sessions", session, own)).status).toBe(201);
  });

  it("needs the token on every route, unless it was turned off", async () => {
    const { call } = await setup();
    for (const authorization of ["", "Bearer wrong", TOKEN, `Bearer ${TOKEN}x`]) {
      for (const path of ["/health", "/sessions", "/nothing"]) {
        expect((await call("GET", path, undefined, { authorization })).status).toBe(401);
      }
    }
    const open = await setup({ token: null });
    expect((await open.call("GET", "/health", undefined, { authorization: "" })).status).toBe(200);
    await expect(setup({ token: "short" })).rejects.toThrow("at least 16");
  });

  it("answers unknown paths, methods and oversized or broken bodies", async () => {
    const { call } = await setup();
    expect((await call("GET", "/nothing")).status).toBe(404);
    expect((await call("GET", "/sessions/a/b/c")).status).toBe(404);
    expect((await call("GET", "/sessions/../../x")).status).toBe(404);
    expect((await call("PUT", "/sessions", {})).status).toBe(405);
    expect((await call("POST", "/hosts", { alias: "x".repeat(2 * 1024 * 1024) })).status).toBe(413);
    for (const body of [null, [], "x", {}, { alias: 1 }, { alias: "a", extra: 1 }]) {
      expect((await call("POST", "/hosts", body)).status).toBe(400);
    }
  });
});

describe("daemon server: repositories", () => {
  it("lists the ones the user added, once each, as they are now", async () => {
    let grants = [
      { root: "/src/a", directLocal: true },
      { root: "/src/a", directLocal: false },
      { root: "/src/b", directLocal: false },
    ];
    const { call } = await setup({ repos: () => grants });
    expect(await call("GET", "/repos")).toEqual({
      status: 200,
      body: {
        repos: [
          { root: "/src/a", directLocal: true },
          { root: "/src/b", directLocal: false },
        ],
      },
    });
    grants = [];
    expect((await call("GET", "/repos")).body).toEqual({ repos: [] });
    expect((await call("POST", "/repos", {})).status).toBe(405);
    expect((await call("GET", "/repos", undefined, { authorization: "" })).status).toBe(401);
  });
});

describe("daemon server: sessions", () => {
  it("starts sessions only where the user allowed it", async () => {
    const other = temps.make();
    initRepo(other);
    const { call, session, pty, repo, root } = await setup();
    const post = async (more: object) =>
      (await call("POST", "/sessions", { ...session, ...more })).status;
    expect(await post({ repoRoot: other })).toBe(403);
    expect(await post({ worktreePath: other })).toBe(403);
    expect(await post({ worktreePath: root })).toBe(403);
    expect(await post({ command: "agent; id" })).toBe(400);
    expect(await post({ command: [] })).toBe(400);
    expect(await post({ env: { PATH: "/evil" } })).toBe(400);
    expect(await post({ cols: 0 })).toBe(400);
    expect(await post({ mode: "ssh", hostId: "nowhere" })).toBe(400);
    // No sandbox backend is configured here, so nothing may carry that label.
    expect(await post({ mode: "sandbox" })).toBe(409);
    expect(pty.list()).toEqual([]);

    const noDirect = await setup({ repos: () => [{ root: repo, directLocal: false }] });
    expect((await noDirect.call("POST", "/sessions", session)).status).toBe(403);
  });

  it("applies frames and reports the ones that fail", async () => {
    const { call, session, spawner } = await setup();
    const { id } = (await call("POST", "/sessions", session)).body.session;
    const frame = (body: object) => call("POST", `/sessions/${id}/frame`, body);

    spawner.last().output("hello\n");
    expect((await call("GET", `/sessions/${id}`)).body.session.unreadCount).toBe(1);
    const attached = await frame({ kind: "attach", sessionId: id });
    expect(attached.body.frames[0]).toMatchObject({ kind: "snapshot", data: "hello\n" });
    expect(attached.body.session.unreadCount).toBe(0);
    // The request is over, so nobody is watching again.
    spawner.last().output("more\n");
    expect((await call("GET", `/sessions/${id}`)).body.session.unreadCount).toBe(1);

    expect((await frame({ kind: "ping" })).body.frames).toEqual([{ kind: "pong" }]);
    const queued = await frame({ kind: "queue_prompt", sessionId: id, prompt: "next" });
    expect(queued.body.session.queuedPrompts).toBe(1);
    expect((await frame({ kind: "input", sessionId: "other", data: "x" })).status).toBe(400);
    expect((await frame({ kind: "input", sessionId: id })).status).toBe(400);
    expect((await call("POST", "/sessions/none/frame", { kind: "ping" })).status).toBe(404);
    expect((await call("GET", "/sessions/none/stream")).status).toBe(404);
    spawner.last().exit(0);
    expect((await frame({ kind: "input", sessionId: id, data: "x" })).body).toEqual({
      error: "the session has ended",
    });
  });

  it("streams a snapshot, live output and keepalives, and resumes by event id", async () => {
    const { call, watch, session, spawner, server } = await setup({ keepaliveMs: 20 });
    const { id } = (await call("POST", "/sessions", session)).body.session;
    spawner.last().output("one\n");
    const first = await watch(id);
    expect(first.res.headers["content-type"]).toBe("text/event-stream");
    await until("the snapshot", () => first.frames.length > 0);
    expect(first.frames[0]).toMatchObject({ kind: "snapshot", seq: 1, data: "one\n" });
    spawner.last().output("two\n");
    await until("live output", () => first.raw.includes("two"));
    expect(first.raw).toContain('id: 2\ndata: {"kind":"output"');
    await until("a keepalive", () => first.raw.includes(": keepalive\n\n"));

    first.res.destroy();
    spawner.last().output("three\n");
    const resumed = await watch(id, "", { "last-event-id": "2" });
    await until("missed output", () => resumed.frames.length > 0);
    expect(resumed.frames[0]).toEqual({ kind: "output", sessionId: id, seq: 3, data: "three\n" });

    await server.close();
    await until("the stream to end", () => resumed.ended);
  });
});

describe("daemon server: worktrees, vault and hosts", () => {
  it("creates, inspects, commits in and removes worktrees of added repositories", async () => {
    const { call, repo, root, session, spawner } = await setup();
    const created = await call("POST", "/worktrees", { repoRoot: repo, branch: "fix/a" });
    expect(created.status).toBe(201);
    const { path } = created.body.worktree;
    expect(path).toBe(join(root, "worktrees", "fix-a"));
    const bad = { repoRoot: repo, branch: "--bad" };
    expect((await call("POST", "/worktrees", bad)).status).toBe(400);

    writeFileSync(join(path, "new.txt"), "x");
    const at = `path=${encodeURIComponent(path)}`;
    const status = await call("GET", `/worktrees/status?${at}`);
    expect(status.body.status).toMatchObject({ branch: "fix/a", untracked: 1 });
    const listed = await call("GET", `/worktrees?repoRoot=${encodeURIComponent(repo)}`);
    expect(listed.body.worktrees[1]).toMatchObject({ path, dirty: true });

    expect((await call("DELETE", "/worktrees", { path })).body).toEqual({
      error: "worktree has uncommitted changes",
    });
    const commit = await call("POST", "/worktrees/commit", {
      path,
      message: "Add file",
      all: true,
    });
    expect(commit.body.commit).toBe(git(path, "rev-parse", "HEAD"));

    await call("POST", "/sessions", { ...session, worktreePath: path });
    expect((await call("DELETE", "/worktrees", { path, force: true })).body).toEqual({
      error: "a session is still running in this worktree",
    });
    spawner.last().exit(0);
    expect((await call("DELETE", "/worktrees", { path })).status).toBe(200);
    expect(existsSync(path)).toBe(false);

    const elsewhere = temps.make();
    initRepo(elsewhere);
    const there = encodeURIComponent(elsewhere);
    for (const [method, route, body] of [
      ["GET", `/worktrees?repoRoot=${there}`],
      ["GET", "/worktrees"],
      ["GET", `/worktrees/status?path=${there}`],
      ["POST", "/worktrees", { repoRoot: elsewhere, branch: "x" }],
      ["POST", "/worktrees/commit", { path: elsewhere, message: "x", all: true }],
      ["DELETE", "/worktrees", { path: elsewhere, force: true }],
    ] as [string, string, unknown?][]) {
      expect([method, route, (await call(method, route, body)).status]).toEqual([
        method,
        route,
        403,
      ]);
    }
  });

  it("validates Vault queries and adds hosts", async () => {
    const { call, vault } = await setup();
    const updatedAt = "2026-12-01T00:00:00.000Z";
    for (const [id, harness] of [
      ["a", "one"],
      ["b", "two"],
    ] as const) {
      vault.indexDocument({ id, source: "run", title: id, text: "deploy", updatedAt, harness });
    }
    const first = await call("GET", "/vault?q=deploy&limit=1");
    expect(first.body.hits).toHaveLength(1);
    const next = await call("GET", `/vault?q=deploy&limit=1&cursor=${first.body.next}`);
    expect([first.body.hits[0].id, next.body.hits[0].id]).toEqual(["a", "b"]);
    expect((await call("GET", "/vault?q=deploy&harness=two")).body.hits[0].id).toBe("b");
    for (const query of ["", "?q=", "?q=a&limit=0", "?q=a&limit=x", "?q=a&cursor=junk"]) {
      expect((await call("GET", `/vault${query}`)).status).toBe(400);
    }

    const host = { alias: "ci-1", kind: "headless", hostName: "192.0.2.1" };
    expect((await call("POST", "/hosts", host)).status).toBe(201);
    expect((await call("POST", "/hosts", host)).status).toBe(409);
    expect((await call("POST", "/hosts", { alias: "-oProxyCommand=x" })).status).toBe(400);
    expect((await call("GET", "/hosts")).body.hosts).toHaveLength(1);
  });

  it("runs a real session from start to search to deletion", async () => {
    const { call, watch, repo, server, pty } = await setup({ real: true });
    const { path } = (await call("POST", "/worktrees", { repoRoot: repo, branch: "talk" })).body
      .worktree;
    const started = await call("POST", "/sessions", {
      command: ["/bin/sh", "-c", 'echo ready; read line; echo "heard $line in $(pwd)"'],
      repoRoot: repo,
      worktreePath: path,
      mode: "local_byos",
      title: "Talk",
      harness: "shell",
    });
    const { id, branch } = started.body.session;
    expect(branch).toBe("talk");
    const live = await watch(id);
    await until("the command to start", () => live.raw.includes("ready"));
    await call("POST", `/sessions/${id}/frame`, {
      kind: "input",
      sessionId: id,
      data: "marmalade\r",
    });
    await until("the exit", () => live.frames.some((frame) => frame.kind === "exit"));
    expect(live.raw).toContain(`heard marmalade in ${path}`);

    const replay = await watch(id);
    await until("the replay", () => replay.frames.length > 1);
    expect(replay.frames[0]).toMatchObject({
      kind: "snapshot",
      data: `ready\nheard marmalade in ${path}\n`,
    });
    expect(replay.frames[1]).toEqual({ kind: "exit", sessionId: id, exitCode: 0 });

    const found = await call("GET", "/vault?q=marmalade&harness=shell");
    expect(found.body.hits[0]).toMatchObject({ sessionId: id, title: "Talk", source: "pty" });
    expect(found.body.hits[0].snippet).toContain("**marmalade**");

    expect((await call("DELETE", `/sessions/${id}`)).status).toBe(200);
    expect((await call("GET", `/sessions/${id}`)).status).toBe(404);
    expect((await call("GET", "/vault?q=marmalade")).body.hits).toEqual([]);

    await server.close();
    await expect(call("GET", "/health")).rejects.toThrow();
    expect(pty.list()).toEqual([]);
  });
});
