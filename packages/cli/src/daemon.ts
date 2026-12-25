/**
 * `factory daemon`: runs `factoryd` (`@agentrail/daemon`) until it is told to stop. The desktop
 * app's supervisor (apps/mac/src/daemon-supervisor.ts) is the main caller and fixes the contract:
 * the token comes in on stdin, one ready line goes out, and SIGTERM ends every terminal.
 */
import { randomBytes } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
  createDaemonServer,
  createHostRegistry,
  createPtyManager,
  createSessionVault,
  createWorktreeManager,
  type RepoGrant,
} from "@agentrail/daemon";
import type { DaemonArgs } from "./daemon-args.ts";
import { defaultDaemonStateDir, writeEndpoint } from "./workspace-daemon.ts";

export interface DaemonRuntime {
  cwd: string;
  version: string;
  stdin: AsyncIterable<Uint8Array | string>;
  out: (text: string) => void;
  err: (text: string) => void;
  stop: Promise<string>;
}

const TOKEN = /^[!-~]{16,512}$/;
const MAX_TOKEN_LINE = 1024;

/** The first line of `input`. It doesn't wait for the end, which a caller may never send. */
async function firstLine(input: DaemonRuntime["stdin"]): Promise<string> {
  let text = "";
  for await (const chunk of input) {
    text += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("latin1");
    if (text.includes("\n") || text.length > MAX_TOKEN_LINE) break;
  }
  return (text.split("\n")[0] ?? "").trim();
}

/** The grants in a repositories file: a list, or `{ repos: [...] }`. Throws when it isn't one. */
export function parseRepos(text: string, directLocal = false): RepoGrant[] {
  const value: unknown = JSON.parse(text);
  const list = Array.isArray(value) ? value : (value as { repos?: unknown } | null)?.repos;
  if (!Array.isArray(list)) throw new Error('expected a list, or { "repos": [...] }');
  return list.map((entry: unknown) => {
    const repo = (typeof entry === "string" ? { root: entry } : entry) as Partial<RepoGrant> | null;
    if (typeof repo?.root !== "string" || !isAbsolute(repo.root))
      throw new Error("every repository needs an absolute path");
    // What the file says for a repository is the person's choice (ADR-0030, section 3); the
    // command line speaks only for those it says nothing about. Anything but `true` is a no.
    const own = repo.directLocal === undefined ? directLocal : repo.directLocal === true;
    return { root: repo.root, directLocal: own };
  });
}

/** Reads the file on every call. One that can't be read grants nothing, and is reported once. */
function reposFrom(file: string, directLocal: boolean, err: (text: string) => void) {
  let reported = "";
  return (): RepoGrant[] => {
    try {
      const repos = parseRepos(readFileSync(file, "utf8"), directLocal);
      reported = "";
      return repos;
    } catch (error) {
      // The app writes the file when the first repository is added.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      const problem = error instanceof SyntaxError ? "not valid JSON" : (error as Error).message;
      if (problem !== reported) err(`factory daemon: --repos-file ${file}: ${problem}\n`);
      reported = problem;
      return [];
    }
  };
}

function pidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function acquireStateLock(stateDir: string): { path: string } | { error: string } {
  const lockPath = join(stateDir, "daemon.pid");
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      try {
        writeFileSync(fd, `${process.pid}\n`);
      } finally {
        closeSync(fd);
      }
      return { path: lockPath };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        return { error: `could not lock ${stateDir}: ${(error as Error).message}` };
      }
      let holder: number | undefined;
      try {
        const raw = Number.parseInt(readFileSync(lockPath, "utf8").trim(), 10);
        if (Number.isSafeInteger(raw) && raw > 0) holder = raw;
      } catch {
        // Lock disappeared or unreadable; retry once.
      }
      if (holder !== undefined && pidAlive(holder)) {
        return { error: `another factory daemon (pid ${holder}) is already using ${stateDir}` };
      }
      rmSync(lockPath, { force: true });
    }
  }
  return { error: `another factory daemon is already using ${stateDir}` };
}

function removeOwnFile(path: string, expected: string): void {
  try {
    if (readFileSync(path, "utf8").trim() === expected) rmSync(path, { force: true });
  } catch {
    // Already removed.
  }
}

/** Runs the daemon until `rt.stop` resolves. Returns the exit code. */
export async function daemon(args: DaemonArgs, rt: DaemonRuntime): Promise<number> {
  const fail = (message: string) => {
    rt.err(`factory daemon: ${message}\n`);
    return 1;
  };

  const named: RepoGrant[] = [];
  for (const path of args.repos) {
    try {
      const root = realpathSync(resolve(rt.cwd, path));
      named.push({ root, directLocal: args.allowDirectLocal });
    } catch {
      return fail(`--repo ${path}: no such directory`);
    }
  }
  const listed = args.reposFile
    ? reposFrom(resolve(rt.cwd, args.reposFile), args.allowDirectLocal, rt.err)
    : () => [];

  const stateDir = args.stateDir ? resolve(rt.cwd, args.stateDir) : defaultDaemonStateDir();
  let token: string;
  let tokenFile: string | undefined;
  if (args.tokenStdin) {
    const line = await Promise.race([firstLine(rt.stdin), rt.stop.then(() => undefined)]);
    if (line === undefined) return 0;
    if (!TOKEN.test(line))
      return fail("--token-stdin needs one line of 16 to 512 characters without spaces");
    token = line;
  } else {
    token = randomBytes(32).toString("base64url");
    tokenFile = join(stateDir, "token");
  }

  let pty: ReturnType<typeof createPtyManager> | undefined;
  let server: ReturnType<typeof createDaemonServer> | undefined;
  let lockFile: string | undefined;
  let removeEndpoint: (() => void) | undefined;
  try {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const lock = acquireStateLock(stateDir);
    if ("error" in lock) return fail(lock.error);
    lockFile = lock.path;
    pty = createPtyManager({ stateDir });
    server = createDaemonServer({
      version: rt.version,
      pty,
      worktrees: createWorktreeManager({ worktreeBaseDir: join(stateDir, "worktrees") }),
      vault: createSessionVault({ stateDir }),
      hosts: createHostRegistry({ sshConfigPath: join(homedir(), ".ssh", "config") }),
      // The first one that matches counts, so a person's choice in the file stands.
      repos: () => [...listed(), ...named],
      token,
    });
    const { port, url } = await server.listen(args.port);
    if (tokenFile) {
      rmSync(tokenFile, { force: true });
      writeFileSync(tokenFile, `${token}\n`, { mode: 0o600, flag: "wx" });
      removeEndpoint = writeEndpoint(stateDir, { url, token });
    }
    if (args.readyJson) {
      const ready = { event: "ready", url, port, pid: process.pid, version: rt.version };
      rt.out(`${JSON.stringify(ready)}\n`);
    } else {
      rt.out(`factory daemon: listening on ${url}\n`);
      if (tokenFile) rt.out(`The token clients must send is in ${tokenFile}\n`);
      rt.out("Press Ctrl+C to stop it and every terminal in it.\n");
    }
  } catch (error) {
    await pty?.close();
    await server?.close();
    if (tokenFile) removeOwnFile(tokenFile, token);
    removeEndpoint?.();
    if (lockFile) removeOwnFile(lockFile, String(process.pid));
    return fail(
      (error as NodeJS.ErrnoException).code === "EADDRINUSE"
        ? `port ${args.port} is already in use`
        : (error as Error).message,
    );
  }

  await rt.stop;
  // Terminals first: each one's last output is indexed as it ends, and closing the server saves it.
  await pty.close();
  await server.close();
  if (tokenFile) removeOwnFile(tokenFile, token);
  removeEndpoint?.();
  if (lockFile) removeOwnFile(lockFile, String(process.pid));
  return 0;
}
