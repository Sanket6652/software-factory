/**
 * The daemon's local control API: JSON requests and one event stream per terminal.
 *
 * A client can start programs as the user, so every request must come from this machine and from
 * our own pages: the socket is bound to 127.0.0.1, `Host` must name it (a rebound DNS name
 * doesn't), writes from another origin are refused, and a per-process token keeps out other
 * local accounts. Repositories are limited to the ones the user has added.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { realpathSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  type DaemonPtySessionView,
  type DaemonSessionMode,
  isBoundedText,
  isClosedArray,
  isId,
  isPlainClosedRecord,
  isRunId,
  type PtyServerFrame,
  parsePtyClientFrame,
  type SessionVaultQuery,
} from "@agentrail/contracts";
import type { DaemonResult, PtyCreateInput, PtyManager } from "./pty-manager.ts";
import { type SessionVault, vaultCursorOffset } from "./session-vault.ts";
import type { HostInput, HostRegistry } from "./ssh-hosts.ts";
import type { HookConsent, WorktreeManager } from "./worktree-manager.ts";

const PREFIX = "/api/daemon";
const MAX_BODY_BYTES = 1024 * 1024;
/** A client this far behind is dropped. It reconnects and resumes from the scrollback. */
const MAX_STREAM_BACKLOG_BYTES = 8 * 1024 * 1024;

export type RepoGrant = {
  /** Absolute path of the main checkout. */
  root: string;
  /** The user chose to let agents run here directly on this host (ADR-0030, section 3). */
  directLocal: boolean;
};

export type DaemonServerOptions = {
  version: string;
  pty: PtyManager;
  worktrees: WorktreeManager;
  vault: SessionVault;
  hosts: HostRegistry;
  /** The repositories the user has added. Read on every request, so it can change. */
  repos: () => readonly RepoGrant[];
  /**
   * The bearer token clients must send. Null turns the check off, which lets every account on
   * this machine start programs as the user.
   */
  token: string | null;
  /** The commands the user agreed to run for this repository. Default: none. */
  hookConsent?: (repoRoot: string) => HookConsent;
  /** Default 15 s. */
  keepaliveMs?: number;
  now?: () => number;
};

export interface DaemonServer {
  /** Binds 127.0.0.1. Port 0, the default, picks a free one. */
  listen(port?: number): Promise<{ port: number; url: string }>;
  /** Ends the streams and stops listening. Terminals keep running: they belong to the manager. */
  close(): Promise<void>;
}

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function unwrap<T>(result: DaemonResult<T>, status = 409): T {
  if (!result.ok) throw new HttpError(status, result.error);
  return result.value;
}

function realPath(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  // A page elsewhere can send a form or plain text without asking first, but not JSON.
  if (!/^application\/json\s*(?:;|$)/i.test(req.headers["content-type"] ?? "")) {
    throw new HttpError(415, "the body must be application/json");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size <= MAX_BODY_BYTES) chunks.push(chunk);
    // Leaving early closes the connection, so the rest is read and dropped to be able to answer.
    else if (size > MAX_BODY_BYTES * 16) break;
  }
  if (size > MAX_BODY_BYTES) throw new HttpError(413, "the body is too large");
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "the body is not valid JSON");
  }
}

const isText =
  (max: number) =>
  (value: unknown): value is string =>
    isBoundedText(value, max) && !value.includes("\0");
const isPath = isText(4096);
const isArgument = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 65_536 && !value.includes("\0");
const isDimension = (value: unknown) =>
  typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 1000;
const isMode = (value: unknown): value is DaemonSessionMode =>
  value === "sandbox" || value === "local_byos" || value === "ssh";

/** Fields a body may have, each with its check. Anything else in the body is refused. */
function parseBody(
  body: unknown,
  required: Record<string, (value: unknown) => boolean>,
  optional: Record<string, (value: unknown) => boolean> = {},
): Record<string, unknown> {
  if (!isPlainClosedRecord(body, Object.keys(required), Object.keys(optional))) {
    throw new HttpError(400, `expected ${Object.keys(required).join(", ")}`);
  }
  for (const [key, value] of Object.entries(body)) {
    if (!(required[key] ?? optional[key])?.(value)) throw new HttpError(400, `invalid ${key}`);
  }
  return body;
}

export function createDaemonServer(options: DaemonServerOptions): DaemonServer {
  const { pty, worktrees, vault, hosts } = options;
  const now = options.now ?? Date.now;
  const startedAt = now();
  const digest = (text: string) => createHash("sha256").update(text).digest();
  const expected = options.token === null ? undefined : digest(`Bearer ${options.token}`);
  if (options.token !== null && options.token.length < 16) {
    throw new Error("the daemon token must have at least 16 characters");
  }
  const streams = new Set<() => void>();
  let port = 0;

  /** Throws unless the request may come in at all. */
  function admit(req: IncomingMessage): void {
    const names = [`127.0.0.1:${port}`, `localhost:${port}`];
    if (!names.includes((req.headers.host ?? "").toLowerCase())) {
      throw new HttpError(403, "unexpected Host");
    }
    const { origin } = req.headers;
    const reads = req.method === "GET" || req.method === "HEAD";
    if (!reads && origin !== undefined && !names.some((name) => origin === `http://${name}`)) {
      throw new HttpError(403, "cross-origin request refused");
    }
    if (expected && !timingSafeEqual(expected, digest(req.headers.authorization ?? ""))) {
      throw new HttpError(401, "missing or wrong token");
    }
  }

  function grantFor(path: unknown): RepoGrant {
    const real = isPath(path) ? realPath(path) : undefined;
    for (const grant of options.repos()) {
      const root = realPath(grant.root);
      if (real && root === real) return { ...grant, root };
    }
    throw new HttpError(403, "this repository has not been added");
  }

  /** Looks the path up from the repositories the user added, so Git never runs anywhere else. */
  async function worktreeAt(path: unknown) {
    if (isPath(path)) {
      for (const grant of options.repos()) {
        const root = realPath(grant.root);
        const worktree = root && (await worktrees.findWorktree(root, path));
        if (root && worktree) return { ...worktree, grant: { ...grant, root } };
      }
    }
    throw new HttpError(403, "not a worktree of a repository that has been added");
  }

  function indexSession(session: DaemonPtySessionView) {
    vault.indexDocument({
      id: `pty_${session.id}`,
      source: "pty",
      title: session.title,
      text: pty.scrollback(session.id) ?? "",
      repo: session.repoRoot,
      sessionId: session.id,
      updatedAt: session.lastActivityAt,
      ...(session.harness === undefined ? {} : { harness: session.harness }),
      ...(session.runId === undefined ? {} : { runId: session.runId }),
    });
  }

  function sessionOr404(id: string): DaemonPtySessionView {
    const session = pty.get(id);
    if (!session) throw new HttpError(404, "no such session");
    return session;
  }

  async function createSession(body: unknown) {
    const input = parseBody(
      body,
      {
        command: (value) => isClosedArray(value, 1024, isArgument) && isText(4096)(value[0]),
        repoRoot: isPath,
        mode: isMode,
      },
      {
        worktreePath: isPath,
        title: isText(512),
        branch: isText(512),
        harness: isText(128),
        cols: isDimension,
        rows: isDimension,
        runId: isRunId,
        hostId: isText(253),
      },
    ) as Omit<PtyCreateInput, "env" | "worktreePath"> & { worktreePath?: string };
    const grant = grantFor(input.repoRoot);
    const worktree = await worktreeAt(input.worktreePath ?? input.repoRoot);
    if (worktree.grant.root !== grant.root) {
      throw new HttpError(403, "the worktree belongs to another repository");
    }
    if (input.mode === "local_byos" && !grant.directLocal) {
      throw new HttpError(403, "Direct Local has not been turned on for this repository");
    }
    if (input.mode === "ssh" && !hosts.get(input.hostId ?? "")) {
      throw new HttpError(400, "no such host");
    }
    const branch = input.branch ?? worktree.branch;
    return unwrap(
      pty.create({
        ...input,
        repoRoot: grant.root,
        worktreePath: worktree.path,
        ...(branch === undefined ? {} : { branch }),
      }),
    );
  }

  function stream(req: IncomingMessage, res: ServerResponse, url: URL, id: string) {
    sessionOr404(id);
    // `Last-Event-ID` is what an EventSource sends when it reconnects.
    const since = Number(req.headers["last-event-id"] ?? url.searchParams.get("sinceSeq") ?? 0);
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    const write = (text: string) => {
      if (res.writableLength > MAX_STREAM_BACKLOG_BYTES) res.destroy();
      else res.write(text);
    };
    const send = (frame: PtyServerFrame) => {
      const seq = "seq" in frame ? `id: ${frame.seq}\n` : "";
      write(`${seq}data: ${JSON.stringify(frame)}\n\n`);
    };
    const subscription = pty.subscribe(id, send, {
      sinceSeq: Number.isSafeInteger(since) && since > 0 ? since : 0,
    });
    const keepalive = setInterval(() => write(": keepalive\n\n"), options.keepaliveMs ?? 15_000);
    const end = () => {
      clearInterval(keepalive);
      if (subscription.ok) subscription.value();
      streams.delete(end);
      res.end();
    };
    streams.add(end);
    res.on("close", end);
  }

  function vaultQuery(params: URLSearchParams): SessionVaultQuery {
    const q = params.get("q") ?? "";
    if (!isText(1024)(q)) throw new HttpError(400, "invalid q");
    const query: SessionVaultQuery = { q };
    for (const key of ["harness", "repo", "cursor"] as const) {
      const value = params.get(key);
      if (value === null) continue;
      if (!isPath(value)) throw new HttpError(400, `invalid ${key}`);
      query[key] = value;
    }
    const limit = params.get("limit");
    if (limit !== null) {
      query.limit = /^\d{1,3}$/.test(limit) ? Number(limit) : 0;
      if (query.limit < 1 || query.limit > 100) throw new HttpError(400, "invalid limit");
    }
    if (vaultCursorOffset(query) === undefined) throw new HttpError(400, "invalid cursor");
    return query;
  }

  type Handler = () => unknown;

  /** What the request asks for, or the methods this path does have. */
  function route(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Record<string, Handler> | undefined {
    const { searchParams } = url;
    if (!url.pathname.startsWith(`${PREFIX}/`)) return undefined;
    const [area, id, action, ...rest] = url.pathname.slice(PREFIX.length + 1).split("/");
    if (rest.length > 0) return undefined;

    if (area === "sessions" && id !== undefined) {
      if (!isId(id)) return undefined;
      if (action === undefined) {
        return {
          GET: () => ({ session: sessionOr404(id) }),
          DELETE: async () => {
            sessionOr404(id);
            unwrap(await pty.remove(id));
            vault.removeDocument(`pty_${id}`);
            return { ok: true };
          },
        };
      }
      if (action === "stream") return { GET: () => stream(req, res, url, id) };
      if (action !== "frame") return undefined;
      return {
        POST: async () => {
          const frame = parsePtyClientFrame(await readJson(req));
          if (!frame) throw new HttpError(400, "invalid frame");
          if ("sessionId" in frame && frame.sessionId !== id) {
            throw new HttpError(400, "the frame names another session");
          }
          sessionOr404(id);
          // Attached only for this request; a client that wants to watch opens the stream.
          const frames: PtyServerFrame[] = [];
          const connection = pty.connect((event) => frames.push(event));
          connection.handle(frame);
          connection.close();
          const error = frames.find((event) => event.kind === "error");
          if (error) throw new HttpError(409, error.message);
          return { ok: true, session: sessionOr404(id), frames };
        },
      };
    }

    if (area === "worktrees" && id !== undefined && action === undefined) {
      if (id === "status") {
        return {
          GET: async () => {
            const { path } = await worktreeAt(searchParams.get("path"));
            return { path, status: unwrap(await worktrees.getGitStatus(path)) };
          },
        };
      }
      if (id !== "commit") return undefined;
      return {
        POST: async () => {
          const body = parseBody(
            await readJson(req),
            { path: isPath, message: isText(65_536) },
            { all: (value) => typeof value === "boolean" },
          );
          const { path, grant } = await worktreeAt(body.path);
          const { allowHooks = false } = options.hookConsent?.(grant.root) ?? {};
          const message = body.message as string;
          return unwrap(
            await worktrees.commitWorktree(path, { message, all: body.all === true, allowHooks }),
          );
        },
      };
    }

    if (id !== undefined) return undefined;
    switch (area) {
      case "health":
        return {
          GET: () => ({
            ok: true,
            version: options.version,
            pid: process.pid,
            activeSessions: pty.list().filter((session) => session.status !== "exited").length,
            uptimeMs: now() - startedAt,
          }),
        };
      case "repos":
        return {
          GET: () => {
            const grants = new Map<string, RepoGrant>();
            // The first one counts, as in `grantFor`.
            for (const { root, directLocal } of options.repos())
              if (!grants.has(root)) grants.set(root, { root, directLocal });
            return { repos: [...grants.values()] };
          },
        };
      case "sessions":
        return {
          GET: () => ({ sessions: pty.list() }),
          POST: async () => {
            const session = await createSession(await readJson(req));
            res.statusCode = 201;
            return { session };
          },
        };
      case "worktrees":
        return {
          GET: async () => {
            const { root } = grantFor(searchParams.get("repoRoot"));
            return unwrap(await worktrees.listWorktrees(root));
          },
          POST: async () => {
            const body = await readJson(req);
            const { root } = grantFor((body as { repoRoot?: unknown } | null)?.repoRoot);
            const request = { ...(body as object), repoRoot: root };
            const consent = options.hookConsent?.(root) ?? {};
            const worktree = unwrap(await worktrees.createWorktree(request, consent), 400);
            res.statusCode = 201;
            return { worktree };
          },
          DELETE: async () => {
            const body = parseBody(
              await readJson(req),
              { path: isPath },
              { force: (value) => typeof value === "boolean" },
            );
            const { path, grant } = await worktreeAt(body.path);
            const busy = pty
              .list()
              .some((session) => session.status !== "exited" && session.worktreePath === path);
            // Not even with `force`: end the session first.
            if (busy) throw new HttpError(409, "a session is still running in this worktree");
            const consent = options.hookConsent?.(grant.root) ?? {};
            return unwrap(
              await worktrees.removeWorktree(path, { ...consent, force: body.force === true }),
            );
          },
        };
      case "vault":
        return { GET: () => vault.search(vaultQuery(searchParams)) };
      case "hosts":
        return {
          GET: () => ({ hosts: hosts.list() }),
          POST: async () => {
            const input = parseBody(
              await readJson(req),
              { alias: isText(253) },
              {
                kind: (value) => value === "ssh" || value === "headless",
                hostName: isText(253),
                user: isText(128),
                port: (value) => Number.isInteger(value),
              },
            ) as HostInput;
            const host = unwrap(hosts.add(input), hosts.get(input.alias) ? 409 : 400);
            res.statusCode = 201;
            return { host };
          },
        };
    }
    return undefined;
  }

  async function respond(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      admit(req);
      const target = req.url ?? "/";
      if (!URL.canParse(target, "http://daemon.invalid")) throw new HttpError(400, "invalid URL");
      const url = new URL(target, "http://daemon.invalid");
      const methods = route(req, res, url);
      if (!methods) throw new HttpError(404, "not found");
      const handler = Object.hasOwn(methods, req.method ?? "") && methods[req.method ?? ""];
      if (!handler) {
        res.setHeader("allow", Object.keys(methods).join(", "));
        throw new HttpError(405, "method not allowed");
      }
      const body = await handler();
      if (!res.headersSent) sendJson(res, res.statusCode, body);
    } catch (error) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const known = error instanceof HttpError;
      // The rest of a refused body is never read, so the connection can't be used again.
      if (!req.complete) res.setHeader("connection", "close");
      sendJson(res, known ? error.status : 500, {
        error: known ? error.message : "internal error",
      });
    }
  }

  function sendJson(res: ServerResponse, status: number, body: unknown) {
    res.writeHead(status, {
      "content-type": "application/json",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    res.end(JSON.stringify(body));
  }

  const server = createServer((req, res) => void respond(req, res));
  let stopIndexing = () => {};

  return {
    listen(wanted = 0) {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(wanted, "127.0.0.1", () => {
          server.off("error", reject);
          port = (server.address() as AddressInfo).port;
          stopIndexing = pty.onSettled(indexSession);
          resolve({ port, url: `http://127.0.0.1:${port}` });
        });
      });
    },
    async close() {
      stopIndexing();
      for (const end of [...streams]) end();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      vault.flush();
    },
  };
}
