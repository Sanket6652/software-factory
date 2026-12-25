import { chmodSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveNode } from "@agentrail/server/serve-node";
import { openSqlite } from "@agentrail/store";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runAsync } from "../src/main.ts";
import { startUp, type UpRuntime } from "../src/up.ts";
import { parseUpArgs, UP_USAGE, UP_USAGE_LINE } from "../src/up-args.ts";
import { ENDPOINT_FILE, readEndpoint, writeEndpoint } from "../src/workspace-daemon.ts";

const sqliteOpen = (
  process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node")
).open;

const TOKEN = "test-token-for-the-daemon";
const ENDPOINT = { url: "http://127.0.0.1:4100", token: TOKEN };
let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sf-ws-daemon-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("the daemon's endpoint file", () => {
  it("is private, and is read back until its own daemon removes it", () => {
    const remove = writeEndpoint(dir, ENDPOINT);
    expect(statSync(join(dir, ENDPOINT_FILE)).mode & 0o777).toBe(0o600);
    expect(readEndpoint(dir)).toEqual(ENDPOINT);
    // A newer daemon's file stays when the old one goes
    const next = { ...ENDPOINT, url: "http://127.0.0.1:4200" };
    const removeNext = writeEndpoint(dir, next);
    remove();
    expect(readEndpoint(dir)).toEqual(next);
    removeNext();
    expect(readEndpoint(dir)).toBeUndefined();
  });

  it("is ignored when others could read or replace it", () => {
    writeEndpoint(dir, ENDPOINT);
    const path = join(dir, ENDPOINT_FILE);
    chmodSync(path, 0o644);
    expect(readEndpoint(dir)).toBeUndefined();
    chmodSync(path, 0o600);
    const linked = join(dir, "linked");
    writeEndpoint(linked, ENDPOINT);
    rmSync(join(linked, ENDPOINT_FILE));
    symlinkSync(path, join(linked, ENDPOINT_FILE));
    expect(readEndpoint(linked)).toBeUndefined();
  });

  it("is ignored unless it names a port of this computer and a token", () => {
    const path = join(dir, ENDPOINT_FILE);
    for (const value of [
      "{",
      "null",
      "[]",
      JSON.stringify({ url: ENDPOINT.url }),
      JSON.stringify({ ...ENDPOINT, token: "short" }),
      JSON.stringify({ ...ENDPOINT, token: `${TOKEN}\r\nx-evil: 1` }),
      ...[
        "https://127.0.0.1:4100",
        "http://evil.example:4100",
        "http://127.0.0.1:4100@evil.example",
        "http://127.0.0.1:4100/path",
        "http://127.0.0.1",
        "http://127.0.0.1:99999",
      ].map((url) => JSON.stringify({ ...ENDPOINT, url })),
      " ".repeat(10_000),
    ]) {
      writeFileSync(path, value, { mode: 0o600 });
      expect(readEndpoint(dir), value.slice(0, 80)).toBeUndefined();
    }
  });
});

describe("factory up --workspace-daemon", () => {
  const parse = (...argv: string[]) => parseUpArgs(argv);

  it("takes an optional state directory", () => {
    expect(parse("--workspace-daemon")).toMatchObject({ ok: true, args: { workspaceDaemon: {} } });
    expect(parse("--workspace-daemon=/srv/d")).toMatchObject({
      ok: true,
      args: { workspaceDaemon: { stateDir: "/srv/d" } },
    });
    const plain = parse();
    expect(plain).toMatchObject({ ok: true });
    expect(plain).not.toHaveProperty("args.workspaceDaemon");
    expect(UP_USAGE_LINE).toContain("[--workspace-daemon[=<dir>]]");
    expect(UP_USAGE).toContain("--workspace-daemon[=<dir>]");
  });

  it("is refused where it can't work", () => {
    for (const [argv, message] of [
      [["--workspace-daemon="], "needs a directory"],
      [["--workspace-daemon", "--demo"], "--demo"],
      [["--workspace-daemon", "--agents", "--serve-workers"], "--serve-workers"],
    ] as const)
      expect(parse(...argv)).toMatchObject({
        ok: false,
        message: expect.stringContaining(message),
      });
  });

  it("signs a browser in with factory login, and reads from the daemon it finds", async () => {
    const daemon = createServer((req, res) => {
      const ok = req.headers.authorization === `Bearer ${TOKEN}`;
      res.writeHead(ok ? 200 : 401, { "content-type": "application/json" });
      res.end(JSON.stringify(ok ? { sessions: [{ id: "s1" }] } : { error: "no" }));
    });
    await new Promise<void>((resolve) => daemon.listen(0, "127.0.0.1", resolve));
    const { port } = daemon.address() as AddressInfo;
    const [stateDir, daemonDir] = [join(dir, "state"), join(dir, "daemon")];
    const parsed = parseUpArgs([
      "--port=0",
      `--state-dir=${stateDir}`,
      `--workspace-daemon=${daemonDir}`,
    ]);
    if (parsed === "help" || !parsed.ok) throw new Error("bad arguments");
    const rt: UpRuntime = {
      serve: serveNode,
      openStore: (path) => openSqlite(sqliteOpen, path),
      cwd: dir,
      out: () => {},
      err: () => {},
      stop: new Promise(() => {}),
      owner: { kind: "user", id: "tester", displayName: "Tester" },
    };
    const started = await startUp(parsed.args, rt);
    if (!started.ok) throw new Error(started.message);
    try {
      const login = await runAsync(["login", "--state-dir", stateDir], { cwd: dir });
      const link = /(http:\/\/\S+)/.exec(login.stdout)?.[1] ?? "";
      expect(login.stderr).toBe("");
      const opened = await fetch(link, { redirect: "manual" });
      expect(opened.headers.get("location")).toBe("/workspace");
      const cookie = opened.headers.get("set-cookie")?.split(";")[0] ?? "";
      const sessions = () =>
        fetch(`${started.started.url}/api/v0/workspace/sessions`, { headers: { cookie } });
      // The daemon may start after factory up
      expect((await sessions()).status).toBe(503);
      writeEndpoint(daemonDir, { url: `http://127.0.0.1:${port}`, token: TOKEN });
      expect(await (await sessions()).json()).toEqual({ sessions: [{ id: "s1" }] });
    } finally {
      await started.started.close();
      daemon.close();
      daemon.closeAllConnections();
    }
  });
});
