// The read-only bridge to the workspace daemon (#383), against a stand-in daemon that records what
// reaches it.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { TEAM_API_ROUTES } from "@agentrail/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { demoApp, ORIGIN, PORT } from "./helpers.ts";
import { teamApp, teamDirectory } from "./team-app.ts";

const TOKEN = "test-token-for-the-daemon";
const BRIDGE = "/api/v0/workspace";
const closing: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closing.splice(0)) await close();
});

type Seen = { method?: string; url?: string; authorization?: string; host?: string };
async function fakeDaemon(
  answer: (req: IncomingMessage, res: ServerResponse) => void = (_req, res) =>
    void res.writeHead(200, { "content-type": "application/json" }).end('{"sessions":[]}'),
) {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    const { method, url, headers } = req;
    seen.push({ method, url, authorization: headers.authorization, host: headers.host } as Seen);
    answer(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closing.push(
    () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  const { port } = server.address() as AddressInfo;
  return { seen, port, connection: { url: `http://127.0.0.1:${port}`, token: TOKEN } };
}

const json = (status: number, body: unknown) => (_req: IncomingMessage, res: ServerResponse) =>
  void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));

type Bridge = NonNullable<NonNullable<Parameters<typeof demoApp>[0]>["workspaceDaemon"]>;
function app(workspaceDaemon: Bridge) {
  const { api, request } = demoApp({ workspaceDaemon });
  const code = async () => {
    const issued = await api.fetchOn("owner_socket")(
      new Request(`http://localhost${TEAM_API_ROUTES.loginCode}`, {
        method: "POST",
        headers: { host: "localhost", origin: "http://localhost" },
      }),
    );
    expect(issued.status).toBe(200);
    return (await issued.json()) as { code: string; url: string; expiresAt: string };
  };
  const signIn = async () => {
    const { url } = await code();
    const res = await request(new URL(url).pathname + new URL(url).search);
    expect(res.status).toBe(303);
    return { res, cookie: (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "" };
  };
  return { api, request, code, signIn };
}

async function signedIn(options: Bridge) {
  const h = app(options);
  const { cookie } = await h.signIn();
  return { ...h, get: (path: string) => h.request(BRIDGE + path, { headers: { cookie } }) };
}

describe("signing in to the workspace bridge", () => {
  it("opens a private session from a one-time code, and goes to the workspace", async () => {
    const { connection } = await fakeDaemon();
    const h = app({ connection: () => connection });
    const { url } = await h.code();
    expect(url.startsWith(`${ORIGIN}/`)).toBe(true);
    const path = new URL(url).pathname + new URL(url).search;
    const res = await h.request(path);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/workspace");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("set-cookie")).toMatch(
      /^factory_workspace=[\w-]{43}; Path=\/; HttpOnly; SameSite=Strict$/,
    );
    // It works once
    const again = await h.request(path);
    expect(again.status).toBe(401);
    expect(again.headers.get("set-cookie")).toBeNull();
  });

  it("gives codes only to the owner socket", async () => {
    const { connection } = await fakeDaemon();
    const h = app({ connection: () => connection });
    const res = await h.request(TEAM_API_ROUTES.loginCode, {
      method: "POST",
      headers: { origin: ORIGIN },
    });
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain('"code":"ey');
  });

  it("forgets codes and sessions when they expire", async () => {
    const { connection } = await fakeDaemon();
    let now = Date.parse("2026-12-25T10:00:00Z");
    const h = app({ connection: () => connection, now: () => now });
    const { url } = await h.code();
    now += 120_001;
    expect((await h.request(new URL(url).pathname + new URL(url).search)).status).toBe(401);
    const { cookie } = await h.signIn();
    const status = async () =>
      (await h.request(`${BRIDGE}/sessions`, { headers: { cookie } })).status;
    expect(await status()).toBe(200);
    now += 12 * 60 * 60 * 1000 + 1;
    expect(await status()).toBe(401);
  });
});

describe("who may use the workspace bridge", () => {
  const paths = ["/repos", "/sessions", "/worktrees?repoRoot=/r", "/vault?q=x"];

  it("asks for a session, and says how to get one", async () => {
    const { connection, seen } = await fakeDaemon();
    const h = app({ connection: () => connection });
    for (const cookie of ["", "factory_workspace=", "factory_workspace=made-up", "factory_owner=x"])
      for (const path of paths) {
        const res = await h.request(BRIDGE + path, { headers: { cookie } });
        expect(res.status).toBe(401);
        expect(await res.json()).toMatchObject({ error: expect.stringContaining("factory login") });
      }
    expect(seen).toEqual([]);
  });

  it("refuses another Host, and answers only the loopback listener", async () => {
    const { connection, seen } = await fakeDaemon();
    const h = app({ connection: () => connection });
    const { cookie } = await h.signIn();
    const rebound = await h.request(`${BRIDGE}/sessions`, {
      host: `evil.example:${PORT}`,
      headers: { cookie },
    });
    expect(rebound.status).toBe(403);
    const socket = await h.api.fetchOn("owner_socket")(
      new Request(`http://localhost${BRIDGE}/sessions`, { headers: { host: "localhost", cookie } }),
    );
    expect(socket.status).toBe(403);
    expect(seen).toEqual([]);
  });

  it("isn't there without the option, or for a team", async () => {
    const plain = demoApp();
    expect((await plain.request(`${BRIDGE}/sessions`)).status).toBe(404);
    expect((await plain.request(`${TEAM_API_ROUTES.login}?code=x`)).status).toBe(404);
    const { connection, seen } = await fakeDaemon();
    const team = await teamApp({ workspaceDaemon: { connection: () => connection } });
    const res = await team.app.fetchOn("owner_socket")(
      new Request(`http://localhost${BRIDGE}/sessions`, { headers: { host: "localhost" } }),
    );
    expect(res.status).toBe(404);
    expect(seen).toEqual([]);
  });
});

describe("a factory that could become a team's (--agents)", () => {
  it("has the bridge until it has a directory, then only the team's login", async () => {
    const { connection, seen } = await fakeDaemon();
    const h = await teamApp({ workspaceDaemon: { connection: () => connection } }, null);
    const local = (path: string, cookie = "") =>
      h.app.fetch(new Request(ORIGIN + path, { headers: { host: `127.0.0.1:${PORT}`, cookie } }));
    const signIn = async () => {
      const issued = await h.app.fetchOn("owner_socket")(
        new Request(`http://localhost${TEAM_API_ROUTES.loginCode}`, {
          method: "POST",
          headers: { host: "localhost", origin: "http://localhost" },
        }),
      );
      expect(issued.status).toBe(200);
      const { url } = (await issued.json()) as { url: string };
      const res = await local(new URL(url).pathname + new URL(url).search);
      expect(res.status).toBe(303);
      return (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    };
    const cookie = await signIn();
    expect(cookie).toMatch(/^factory_workspace=/);
    expect((await local(`${BRIDGE}/sessions`, cookie)).status).toBe(200);
    expect(seen).toHaveLength(1);

    h.directory(teamDirectory());
    expect((await local(`${BRIDGE}/sessions`, cookie)).status).toBe(401);
    const owner = await signIn();
    expect(owner).toMatch(/^factory_owner=/);
    expect((await local(`${BRIDGE}/sessions`, `${owner}; ${cookie}`)).status).toBe(404);
    expect(seen).toHaveLength(1);
  });
});

describe("what the workspace bridge passes on", () => {
  it("sends each read to its route, with the token", async () => {
    const { connection, seen, port } = await fakeDaemon();
    const { get } = await signedIn({ connection: () => connection });
    for (const [path, target] of [
      ["/repos", "/repos"],
      ["/sessions", "/sessions"],
      ["/worktrees?repoRoot=%2Fsrc%2Fa%20b", "/worktrees?repoRoot=%2Fsrc%2Fa+b"],
      ["/worktrees/status?path=%2Fw%26x", "/worktrees/status?path=%2Fw%26x"],
      ["/vault?q=null+check&repo=%2Fr&cursor=c", "/vault?q=null+check&repo=%2Fr&cursor=c"],
    ] as const) {
      const res = await get(path);
      expect(res.status, path).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
      expect(seen.pop()).toEqual({
        method: "GET",
        url: `/api/daemon${target}`,
        authorization: `Bearer ${TOKEN}`,
        host: `127.0.0.1:${port}`,
      });
    }
  });

  it("has no writes, other routes or unknown parameters", async () => {
    const { connection, seen } = await fakeDaemon();
    const h = app({ connection: () => connection });
    const { cookie } = await h.signIn();
    for (const method of ["POST", "PUT", "PATCH", "DELETE"])
      for (const path of ["/sessions", "/worktrees", "/vault", "/repos"]) {
        const res = await h.request(BRIDGE + path, { method, headers: { cookie, origin: ORIGIN } });
        expect(res.status, `${method} ${path}`).toBe(405);
      }
    const get = async (path: string) =>
      (await h.request(BRIDGE + path, { headers: { cookie } })).status;
    for (const path of ["/hosts", "/health", "/sessions/s1/stream", "/worktrees/commit"])
      expect(await get(path), path).toBe(404);
    for (const path of [
      "/sessions?x=1",
      "/worktrees",
      "/worktrees?repoRoot=",
      "/worktrees?repoRoot=/a&repoRoot=/b",
      "/worktrees/status?repoRoot=/a",
      "/vault",
      "/vault?q=a&limit=5",
    ])
      expect(await get(path), path).toBe(400);
    expect(seen).toEqual([]);
  });
});

describe("when the workspace daemon doesn't answer well", () => {
  it("says it isn't running, and finds it again after a restart", async () => {
    const first = await fakeDaemon();
    let connection: Awaited<ReturnType<typeof fakeDaemon>>["connection"] | undefined;
    const { get } = await signedIn({ connection: () => connection });
    const down = await get("/sessions");
    expect(down.status).toBe(503);
    expect(await down.json()).toMatchObject({ error: expect.stringContaining("factory daemon") });
    connection = first.connection;
    expect((await get("/sessions")).status).toBe(200);
    for (const close of closing.splice(0)) await close();
    expect((await get("/sessions")).status).toBe(503);
    connection = (await fakeDaemon()).connection;
    expect((await get("/sessions")).status).toBe(200);
  });

  it("maps its refusals and failures, and never repeats the token or address", async () => {
    for (const [answer, status, text] of [
      [json(403, { error: "not added" }), 403, "not added"],
      [json(400, { error: "invalid cursor" }), 400, "invalid cursor"],
      // Our token is stale: the browser's own session is fine, so this isn't a 401
      [json(401, { error: "missing or wrong token" }), 503, "factory daemon"],
      [json(500, { error: `broke with ${TOKEN}` }), 502, "failed"],
      [json(200, "text"), 502, "failed"],
      [(_q: IncomingMessage, r: ServerResponse) => void r.end("<html>"), 502, "failed"],
      [(_q: IncomingMessage, r: ServerResponse) => void r.destroy(), 503, "factory daemon"],
      [
        (_q: IncomingMessage, r: ServerResponse) =>
          void r.writeHead(302, { location: "http://evil.example/" }).end(),
        502,
        "failed",
      ],
    ] as const) {
      const daemon = await fakeDaemon(answer);
      const { get } = await signedIn({ connection: () => daemon.connection });
      const res = await get("/sessions");
      expect(res.status, text).toBe(status);
      const body = await res.text();
      expect(body).toContain(text);
      expect(body).not.toContain(TOKEN);
      expect(body).not.toContain(String(daemon.port));
    }
  });

  it("gives up on a daemon that never answers", async () => {
    const daemon = await fakeDaemon(() => {});
    const { get } = await signedIn({ connection: () => daemon.connection, timeoutMs: 50 });
    expect((await get("/sessions")).status).toBe(503);
  });
});
