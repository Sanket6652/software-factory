/**
 * The browser's way to the workspace daemon (`factoryd`, ADR-0030) when there is no desktop app:
 * `factory up --workspace-daemon`. Solo mode only, and it only reads.
 *
 * The daemon's token keeps out the other accounts of this computer. Solo mode's loopback listener
 * doesn't (ADR-0015), so every request here needs a session that starts with a code from the
 * owner's private socket (`factory login`). A browser names one of the reads below; it never
 * chooses a path or a method, and never sees the daemon's address or token.
 */
import { request as httpRequest } from "node:http";
import { API_PREFIX, TEAM_API_ROUTES } from "@agentrail/contracts";
import type { Context, Hono } from "hono";
import type { error as errorFn } from "./app.ts";
import { isRecord } from "./requests.ts";
import { denied, loginSessions, type ServerEnv } from "./team.ts";

export type WorkspaceDaemonConnection = {
  /** `http://127.0.0.1:<port>` */
  url: string;
  token: string;
};

export interface WorkspaceDaemonOptions {
  /** Where the daemon is now. Read for every request, so a restarted daemon is found again. */
  connection: () => WorkspaceDaemonConnection | undefined;
  /** Default 10 s. */
  timeoutMs?: number;
  now?: () => number;
}

const WORKSPACE_PREFIX = `${API_PREFIX}/workspace`;
const MAX_ANSWER_BYTES = 8 * 1024 * 1024;

/** What can be read, with the parameters each needs and may have. The daemon checks the values. */
const READS: readonly { path: string; required?: string[]; optional?: string[] }[] = [
  { path: "/repos" },
  { path: "/sessions" },
  { path: "/worktrees", required: ["repoRoot"] },
  { path: "/worktrees/status", required: ["path"] },
  { path: "/vault", required: ["q"], optional: ["harness", "repo", "cursor"] },
];

const SIGN_IN = "Run `factory login` on this computer and open the link it prints.";
const NOT_RUNNING = "The workspace daemon isn't answering. Start it with `factory daemon`.";
const FAILED = "The workspace daemon failed to answer this request.";

/**
 * `node:http` rather than `fetch`: Bun's `fetch` obeys proxy variables, which would hand the token
 * to a proxy, and this follows no redirect. Undefined when there is no complete answer in time.
 */
function read(
  to: WorkspaceDaemonConnection,
  path: string,
  timeoutMs: number,
): Promise<{ status: number; body: unknown } | undefined> {
  return new Promise((resolve) => {
    const req = httpRequest(new URL(`/api/daemon${path}`, to.url), {
      method: "GET",
      agent: false,
      headers: { authorization: `Bearer ${to.token}`, accept: "application/json" },
    });
    const finish = (answer?: { status: number; body: unknown }) => {
      clearTimeout(timer);
      resolve(answer);
      req.destroy();
    };
    const timer = setTimeout(finish, timeoutMs);
    req.on("error", () => finish());
    req.on("response", (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_ANSWER_BYTES) finish({ status: 502, body: undefined });
        else chunks.push(chunk);
      });
      res.on("error", () => finish());
      res.on("close", () => finish());
      res.on("end", () => {
        let body: unknown;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          // Not the daemon's JSON
        }
        finish({ status: res.statusCode ?? 0, body });
      });
    });
    req.end();
  });
}

/** The query to send on, or undefined when a parameter is missing, repeated or unknown. */
function queryFor(route: (typeof READS)[number], given: URLSearchParams): string | undefined {
  const { required = [], optional = [] } = route;
  const names = [...given.keys()];
  if (new Set(names).size !== names.length) return undefined;
  if (names.some((name) => !required.includes(name) && !optional.includes(name))) return undefined;
  if (required.some((name) => !given.get(name))) return undefined;
  return names.length > 0 ? `?${new URLSearchParams([...given])}` : "";
}

export function workspaceRoutes(
  app: Hono<ServerEnv>,
  options: WorkspaceDaemonOptions,
  deps: { error: typeof errorFn; port: () => number },
) {
  const { error } = deps;
  // Its own cookie: this session opens nothing but the reads below.
  const sessions = loginSessions(options.now, "factory_workspace");
  const listener = (c: Context<ServerEnv>) => c.env?.listener ?? "loopback";

  app.post(TEAM_API_ROUTES.loginCode, (c) =>
    listener(c) === "owner_socket"
      ? c.json(sessions.issue(deps.port()))
      : denied(c, "role_required"),
  );
  app.get(TEAM_API_ROUTES.login, (c) => {
    c.header("cache-control", "no-store");
    const cookie =
      listener(c) === "loopback" && sessions.exchange(c.req.query("code") ?? "", false);
    if (!cookie) return denied(c, "unauthenticated");
    c.header("set-cookie", cookie);
    return c.redirect("/workspace", 303);
  });

  for (const route of READS) {
    app.get(WORKSPACE_PREFIX + route.path, async (c) => {
      c.header("cache-control", "no-store");
      // A directory was created since: others may sign in here now.
      if (c.get("caller")?.snapshot) return error(c, 404, "not available in team mode");
      if (listener(c) !== "loopback") return denied(c, "role_required");
      if (!sessions.valid(c.req.header("cookie") ?? "")) return error(c, 401, SIGN_IN);
      const query = queryFor(route, new URL(c.req.url).searchParams);
      if (query === undefined) return error(c, 400, "missing, repeated or unknown parameter");
      const to = options.connection();
      const answer = to && (await read(to, route.path + query, options.timeoutMs ?? 10_000));
      // The daemon's 401 is about our token, from before it restarted, not about the browser.
      if (!answer || answer.status === 401) return error(c, 503, NOT_RUNNING);
      const { status, body } = answer;
      if (status === 200 && isRecord(body)) return c.json(body);
      if (status >= 400 && status < 500 && isRecord(body) && typeof body.error === "string")
        return error(c, status, body.error.slice(0, 500));
      return error(c, 502, FAILED);
    });
    app.all(WORKSPACE_PREFIX + route.path, (c) =>
      error(c, 405, `method not allowed: ${c.req.method}`, { allow: "GET, HEAD" }),
    );
  }
}
