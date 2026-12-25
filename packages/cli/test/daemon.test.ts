import { type ChildProcessWithoutNullStreams, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDaemonToken, detachedSpawn, superviseDaemon } from "@agentrail/mac";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseArgs } from "../src/args.ts";
import { daemon, parseRepos } from "../src/daemon.ts";
import { run, VERSION } from "../src/main.ts";

const bin = fileURLToPath(new URL("../src/bin.ts", import.meta.url));

function daemonArgs(...argv: string[]) {
  const parsed = parseArgs(["daemon", ...argv]);
  if (parsed.command !== "daemon") throw new Error(JSON.stringify(parsed));
  return parsed.args;
}

describe("factory daemon arguments", () => {
  it("parses the defaults, the command the desktop app runs, and every option", () => {
    const defaults = {
      port: 0,
      readyJson: false,
      tokenStdin: false,
      repos: [],
      allowDirectLocal: false,
    };
    expect(daemonArgs()).toEqual(defaults);
    const app = "--port 0 --ready-json --token-stdin --state-dir /s --repos-file /r.json";
    expect(daemonArgs(...app.split(" "))).toEqual({
      ...defaults,
      readyJson: true,
      tokenStdin: true,
      stateDir: "/s",
      reposFile: "/r.json",
    });
    expect(daemonArgs("--port=4100", "--repo", "a", "--repo=b", "--allow-direct-local")).toEqual({
      ...defaults,
      port: 4100,
      repos: ["a", "b"],
      allowDirectLocal: true,
    });
  });

  it.each([
    [["--port"], "--port needs"],
    [["--port", "65536"], "--port needs"],
    [["--port=1e3"], "--port needs"],
    [["--state-dir", "--ready-json"], "--state-dir needs"],
    [["--repos-file"], "--repos-file needs"],
    [["--repo="], "--repo needs"],
    [["--token-stdin=x"], "takes no value"],
    [["--wat"], "unknown option: --wat"],
    [["extra"], "unexpected argument: extra"],
  ] as const)("refuses %j", (argv, message) => {
    expect(parseArgs(["daemon", ...argv])).toMatchObject({
      command: "error",
      message: expect.stringContaining(message),
    });
  });

  it("refuses a token on the command line without repeating it", () => {
    for (const argv of [["--token", "test-token-secret"], ["--token=test-token-secret"]]) {
      const { code, stderr } = run(["daemon", ...argv], { cwd: "." });
      expect(code).toBe(2);
      expect(stderr).toContain("--token-stdin");
      expect(stderr).not.toContain("test-token-secret");
    }
  });

  it("is in the help", () => {
    expect(run(["daemon", "--help"], { cwd: "." }).stdout).toContain("--repos-file <file>");
    expect(run(["--help"], { cwd: "." }).stdout).toContain("factory daemon [--port <n>]");
  });
});

describe("the repositories file", () => {
  it("takes a list or { repos }, of paths or grants", () => {
    const grants = [
      { root: "/a", directLocal: false },
      { root: "/b", directLocal: true },
    ];
    const list = ["/a", { root: "/b", directLocal: true }];
    expect(parseRepos(JSON.stringify(list))).toEqual(grants);
    expect(parseRepos(JSON.stringify({ repos: list }))).toEqual(grants);
  });

  it("lets --allow-direct-local decide only where the file doesn't", () => {
    const file = JSON.stringify([
      "/a",
      { root: "/b" },
      { root: "/c", directLocal: false },
      { root: "/d", directLocal: "yes" },
    ]);
    expect(parseRepos(file, true).map((r) => r.directLocal)).toEqual([true, true, false, false]);
  });

  it("refuses anything else", () => {
    for (const text of ["{", "null", "{}", '"/a"', '["a"]', "[null]", '[{"root":1}]'])
      expect(() => parseRepos(text), text).toThrow();
  });
});

describe("the running daemon", () => {
  const TOKEN = createDaemonToken();
  let dir = "";
  const children: ChildProcessWithoutNullStreams[] = [];
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "sf-cli-daemon-")));
  });
  afterEach(() => {
    for (const child of children.splice(0)) child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  });

  function launch(...argv: string[]) {
    const args = [bin, "daemon", "--state-dir", join(dir, "state"), ...argv];
    const child = spawn(process.execPath, args, { cwd: dir, stdio: "pipe" });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (text) => {
      stdout += text;
    });
    child.stderr.setEncoding("utf8").on("data", (text) => {
      stderr += text;
    });
    child.stdin.on("error", () => {});
    const done = once(child, "close").then(([code, signal]) => ({ code, signal, stdout, stderr }));
    children.push(child);
    return {
      pid: child.pid,
      stdin: child.stdin,
      done,
      async line(): Promise<string> {
        let over = false;
        void done.then(() => {
          over = true;
        });
        for (let i = 0; i < 1500 && !over && !stdout.includes("\n"); i++)
          await new Promise((resolve) => setTimeout(resolve, 10));
        expect(stdout, stderr).toContain("\n");
        return stdout.split("\n")[0] ?? "";
      },
      async stop(signal: NodeJS.Signals) {
        child.kill(signal);
        const timeout = setTimeout(() => child.kill("SIGKILL"), 10_000);
        try {
          return await done;
        } finally {
          clearTimeout(timeout);
        }
      },
    };
  }

  const request = (url: string, path: string, token = TOKEN, body?: unknown) =>
    fetch(`${url}/api/daemon/${path}`, {
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    });

  function repository(name: string): string {
    const root = join(dir, name);
    execFileSync("git", ["init", "-q", "-b", "main", root]);
    const git = ["-C", root, "-c", "user.name=Test", "-c", "user.email=test@example.test"];
    execFileSync("git", [...git, "commit", "-q", "--allow-empty", "-m", "start"]);
    return root;
  }

  it("takes its token on stdin, prints one ready line, answers, and stops on SIGTERM", async () => {
    const child = launch("--port", "0", "--ready-json", "--token-stdin");
    // Left open: the daemon must not wait for the end of its input.
    child.stdin.write(`${TOKEN}\n`);
    const ready = JSON.parse(await child.line());
    expect(ready).toEqual({
      event: "ready",
      url: `http://127.0.0.1:${ready.port}`,
      port: ready.port,
      pid: child.pid,
      version: VERSION,
    });

    const health = await request(ready.url, "health");
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({
      ok: true,
      version: VERSION,
      pid: child.pid,
      activeSessions: 0,
    });
    expect((await request(ready.url, "health", createDaemonToken())).status).toBe(401);
    // The token is the caller's, so it isn't written anywhere
    expect(existsSync(join(dir, "state", "endpoint.json"))).toBe(false);

    const { code, stdout, stderr } = await child.stop("SIGTERM");
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    expect(stdout.trim().split("\n")).toHaveLength(1);
    expect(stdout).not.toContain(TOKEN);
  }, 30_000);

  it("reads the repositories file again for every request", async () => {
    const file = join(dir, "repos.json");
    const [first, second] = [repository("first"), repository("second")];
    const child = launch("--ready-json", "--token-stdin", "--repo", first, "--repos-file", file);
    child.stdin.end(`${TOKEN}\n`);
    const { url } = JSON.parse(await child.line());
    const status = async (root: string) =>
      (await request(url, `worktrees?repoRoot=${encodeURIComponent(root)}`)).status;
    const start = async (root: string) =>
      (
        await request(url, "sessions", TOKEN, {
          command: ["true"],
          repoRoot: root,
          mode: "local_byos",
        })
      ).status;

    // The file doesn't exist until the app adds a repository.
    expect(await status(first)).toBe(200);
    expect(await status(second)).toBe(403);
    writeFileSync(file, JSON.stringify([{ root: second, directLocal: false }]));
    expect(await status(second)).toBe(200);
    expect(await start(second)).toBe(403);
    writeFileSync(file, JSON.stringify({ repos: [{ root: second, directLocal: true }] }));
    expect(await start(second)).toBe(201);
    expect(await start(first)).toBe(403);
    writeFileSync(file, "{");
    expect(await status(second)).toBe(403);
    expect((await child.stop("SIGINT")).stderr).toContain("not valid JSON");
  }, 30_000);

  it("makes a private token when it is given none", async () => {
    const child = launch();
    const url = /listening on (\S+)$/.exec(await child.line())?.[1] ?? "";
    const path = join(dir, "state", "token");
    for (let i = 0; i < 100 && !existsSync(path); i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    const token = readFileSync(path, "utf8").trim();
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect((await request(url, "health", token)).status).toBe(200);
    // Where `factory up --workspace-daemon` finds it
    const endpoint = join(dir, "state", "endpoint.json");
    for (let i = 0; i < 100 && !existsSync(endpoint); i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect(JSON.parse(readFileSync(endpoint, "utf8"))).toEqual({ url, token });
    expect(statSync(endpoint).mode & 0o777).toBe(0o600);
    const { code, stdout, stderr } = await child.stop("SIGTERM");
    expect(code).toBe(0);
    expect(stdout + stderr).not.toContain(token);
    expect(existsSync(path)).toBe(false);
    expect(existsSync(endpoint)).toBe(false);
  }, 30_000);

  it("explains a bad token, a missing repository and a port in use", async () => {
    const short = launch("--token-stdin");
    short.stdin.end("short-one\n");
    const refused = await short.done;
    expect(refused).toMatchObject({ code: 1, stdout: "" });
    expect(refused.stderr).toContain("--token-stdin needs");
    expect(refused.stderr).not.toContain("short-one");

    const missing = await launch("--repo", "nowhere").done;
    expect(missing).toMatchObject({ code: 1, stderr: expect.stringContaining("--repo nowhere") });

    const other = createServer().listen(0, "127.0.0.1");
    await once(other, "listening");
    const { port } = other.address() as AddressInfo;
    try {
      const taken = await launch("--port", String(port)).done;
      expect(taken).toMatchObject({ code: 1, stderr: expect.stringContaining("already in use") });
    } finally {
      other.close();
    }
  }, 30_000);

  it("stops cleanly when signaled while still waiting for a token", async () => {
    let stopNow: ((signal: string) => void) | undefined;
    const stop = new Promise<string>((resolve) => {
      stopNow = resolve;
    });
    const out: string[] = [];
    const err: string[] = [];
    const silentStdin: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]() {
        return {
          next: () => new Promise<IteratorResult<Uint8Array>>(() => {}),
        };
      },
    };
    const running = daemon(daemonArgs("--token-stdin", "--state-dir", join(dir, "wait-state")), {
      cwd: dir,
      version: VERSION,
      stdin: silentStdin,
      out: (text) => void out.push(text),
      err: (text) => void err.push(text),
      stop,
    });
    stopNow?.("SIGTERM");
    expect(await running).toBe(0);
    expect(out.join("")).toBe("");
    expect(err.join("")).toBe("");
  });

  it("refuses a second daemon on an active state directory", async () => {
    const stateDir = join(dir, "locked");
    const first = launch("--ready-json", "--state-dir", stateDir);
    try {
      await first.line();
      const second = await launch("--state-dir", stateDir).done;
      expect(second.code).toBe(1);
      expect(second.stderr).toContain("already using");
    } finally {
      await first.stop("SIGTERM");
    }
  }, 30_000);

  it("runs under the desktop app's supervisor, and outlives it", async () => {
    let remembered: string | null = null;
    const logs: string[] = [];
    const supervise = () =>
      superviseDaemon({
        command: [process.execPath, bin],
        args: ["--state-dir", join(dir, "state"), "--repos-file", join(dir, "repos.json")],
        env: process.env,
        cwd: dir,
        spawn: detachedSpawn({ logPath: join(dir, "factoryd.log"), pollMs: 10 }),
        memory: {
          get: () => remembered,
          set: (value) => {
            remembered = value;
          },
          clear: () => {
            remembered = null;
          },
        },
        log: (line) => logs.push(line),
      });
    const first = supervise();
    let last = first;
    try {
      await first.start();
      for (let i = 0; i < 1500 && first.status.activeSessions === undefined; i++)
        await new Promise((resolve) => setTimeout(resolve, 10));
      expect(first.status, logs.join("\n")).toMatchObject({
        state: "running",
        version: VERSION,
        activeSessions: 0,
        restarts: 0,
      });
      const { pid } = first.status;
      expect(logs.join("\n")).not.toContain(first.connection?.token);

      expect(first.detach()).toBe(true);
      last = supervise();
      await last.start();
      expect(last.status).toMatchObject({ state: "running", attached: true, pid });
      await last.stop();
      expect(last.status.state).toBe("stopped");
      expect(() => process.kill(pid as number, 0)).toThrow();
    } finally {
      await last.stop();
    }
  }, 30_000);
});
