import type { DaemonPtySessionView } from "@agentrail/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { browserHost, findBrowserHost } from "../src/workspace/browser-host.ts";
import type { DaemonCall } from "../src/workspace/desktop.ts";
import { listSessions, listWorktrees, worktreeStatus } from "../src/workspace/host.ts";
import { repoGroups } from "../src/workspace/model.ts";
import { searchTranscripts } from "../src/workspace/WorkspaceScreen.tsx";
import { WorktreeSidebar } from "../src/workspace/WorktreeSidebar.tsx";

const PREFIX = "/api/v0/workspace";

function server(answer: (path: string) => [number, unknown] | undefined) {
  const asked: string[] = [];
  const fetcher = async (path: string) => {
    asked.push(path);
    const reply = answer(path);
    if (!reply) throw new TypeError("network");
    return new Response(typeof reply[1] === "string" ? reply[1] : JSON.stringify(reply[1]), {
      status: reply[0],
    });
  };
  return { asked, fetcher };
}

const session: DaemonPtySessionView = {
  id: "s1",
  title: "Fix the export",
  repoRoot: "/src/billing",
  worktreePath: "/src/billing",
  mode: "local_byos",
  status: "running",
  unreadCount: 0,
  cols: 80,
  rows: 24,
  createdAt: "2026-12-25T10:00:00Z",
  lastActivityAt: "2026-12-25T10:00:00Z",
  queuedPrompts: 0,
};
const worktree = {
  path: "/src/billing",
  branch: "main",
  main: true,
  prunable: false,
  stale: false,
  sizeBytes: 0,
  dirty: false,
};

describe("the workspace daemon from a plain browser", () => {
  it("reads each thing from its own route", async () => {
    const hit = {
      id: "pty_s1",
      source: "pty",
      title: "Fix",
      snippet: "null check",
      updatedAt: "2026-12-25T10:00:00Z",
    };
    const { asked, fetcher } = server((path) => {
      if (path.startsWith(`${PREFIX}/repos`))
        return [200, { repos: [{ root: "/src/billing", directLocal: true }] }];
      if (path.startsWith(`${PREFIX}/sessions`)) return [200, { sessions: [session] }];
      if (path.startsWith(`${PREFIX}/worktrees/status`)) return [200, { status: { ahead: 1 } }];
      if (path.startsWith(`${PREFIX}/worktrees`)) return [200, { worktrees: [worktree] }];
      return [200, { hits: [hit] }];
    });
    const host = browserHost(fetcher);
    expect(host.kind).toBe("browser");
    expect(await host.repos.list()).toEqual([{ root: "/src/billing", directLocal: true }]);
    expect(await listSessions(host)).toEqual({ ok: true, value: [session] });
    expect(await listWorktrees(host, "/src/a b&c")).toEqual({ ok: true, value: [worktree] });
    expect(await worktreeStatus(host, "/w")).toMatchObject({ ok: true, value: { ahead: 1 } });
    expect(await searchTranscripts(host, "null check")).toMatchObject({ ok: true, value: [hit] });
    expect(asked).toEqual([
      `${PREFIX}/repos`,
      `${PREFIX}/sessions`,
      `${PREFIX}/worktrees?repoRoot=%2Fsrc%2Fa+b%26c`,
      `${PREFIX}/worktrees/status?path=%2Fw`,
      `${PREFIX}/vault?q=null+check`,
    ]);
  });

  it("sends nothing for what a browser may not do", async () => {
    const { asked, fetcher } = server(() => [200, {}]);
    const host = browserHost(fetcher);
    const calls: DaemonCall[] = [
      { op: "sessions.create", profile: "shell", repoRoot: "/r", mode: "local_byos" },
      { op: "sessions.remove", sessionId: "s1" },
      { op: "sessions.frame", frame: { kind: "input", sessionId: "s1", data: "ls\r" } },
      { op: "worktrees.create", request: { repoRoot: "/r", branch: "b" } },
      { op: "worktrees.remove", path: "/w" },
    ];
    for (const call of calls)
      expect(await host.daemon.call(call), call.op).toMatchObject({
        ok: false,
        error: expect.stringContaining("desktop app"),
      });
    expect((await host.repos.add()).ok).toBe(false);
    expect((await host.repos.allowDirectLocal("/r")).ok).toBe(false);
    const states: string[] = [];
    host.daemon.stream("s1", { onFrame() {}, onState: (s) => states.push(s) })();
    expect(states).toEqual(["ended"]);
    expect(asked).toEqual([]);
  });

  it("passes on what the server says to do, and survives answers it can't read", async () => {
    const login = browserHost(
      server(() => [401, { ok: false, error: "Run factory login" }]).fetcher,
    );
    expect(await listSessions(login)).toEqual({ ok: false, error: "Run factory login" });
    expect(await login.repos.list()).toEqual([]);
    const html = browserHost(server(() => [502, "<html>"]).fetcher);
    expect(await listSessions(html)).toEqual({ ok: false, error: "HTTP 502" });
    const gone = browserHost(server(() => undefined).fetcher);
    expect(await listSessions(gone)).toMatchObject({
      ok: false,
      error: expect.stringContaining("factory up"),
    });
  });

  it("is used only when factory up offers it", async () => {
    const find = (status: number) =>
      findBrowserHost(server(() => [status, { ok: false, error: "x" }]).fetcher);
    expect(await find(404)).toBeUndefined();
    expect(await findBrowserHost(server(() => undefined).fetcher)).toBeUndefined();
    // Hosted pages answer unknown paths with the app itself
    expect(await findBrowserHost(server(() => [200, "<html>"]).fetcher)).toBeUndefined();
    for (const status of [200, 401, 503]) expect((await find(status))?.kind).toBe("browser");
  });
});

describe("the sidebar without control of this computer", () => {
  const groups = repoGroups({
    repos: [{ root: "/src/billing", directLocal: true }],
    worktrees: new Map([["/src/billing", [worktree]]]),
    statuses: new Map(),
    sessions: [session],
    runs: [],
  });

  it("shows worktrees and sessions, with nothing to press that can't work", () => {
    const html = renderToStaticMarkup(
      createElement(WorktreeSidebar, { groups, onOpenRun() {}, daemon: "ready" }),
    );
    expect(html).toContain("Fix the export");
    expect(html).toContain("main");
    expect(html).not.toContain("<button");
    expect(html).not.toContain("<select");
  });

  it("says how to give the daemon a repository, once it is known to have none", () => {
    const empty = (daemon: "waiting" | "ready") =>
      renderToStaticMarkup(createElement(WorktreeSidebar, { groups: [], onOpenRun() {}, daemon }));
    expect(empty("ready")).toContain("factory daemon --repo");
    expect(empty("waiting")).not.toContain("factory daemon --repo");
    for (const html of [empty("ready"), empty("waiting")])
      expect(html).not.toContain("need the desktop app");
  });
});
