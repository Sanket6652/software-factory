/**
 * The workspace daemon from a plain browser: `factory up --workspace-daemon` passes these reads on
 * to it (packages/server/src/workspace-routes.ts) once the browser has signed in with
 * `factory login`. Terminals and worktrees can be seen here, but only the desktop app changes them.
 */
import type { DaemonCall, DaemonReply, RepoView } from "./desktop.ts";
import type { WorkspaceHost } from "./host.ts";

type Fetcher = (path: string) => Promise<Response>;

const PREFIX = "/api/v0/workspace";
const READ_ONLY = "A browser can't do this. Use the AgentRail desktop app.";

const browserFetch: Fetcher = (path) =>
  fetch(path, { headers: { accept: "application/json" }, redirect: "error", cache: "no-store" });

/** The route that answers a call, or undefined when a browser may not make it. */
function routeFor(call: DaemonCall): string | undefined {
  switch (call.op) {
    case "sessions.list":
      return "/sessions";
    case "worktrees.list":
      return `/worktrees?${new URLSearchParams({ repoRoot: call.repoRoot })}`;
    case "worktrees.status":
      return `/worktrees/status?${new URLSearchParams({ path: call.path })}`;
    case "vault.search": {
      const { op: _op, ...query } = call;
      return `/vault?${new URLSearchParams(query)}`;
    }
    default:
      return undefined;
  }
}

async function read(fetcher: Fetcher, route: string): Promise<DaemonReply> {
  let res: Response;
  try {
    res = await fetcher(PREFIX + route);
  } catch {
    return { ok: false, error: "factory up did not answer" };
  }
  const body: unknown = await res.json().catch(() => undefined);
  if (res.ok && typeof body === "object" && body !== null) return { ok: true, value: body };
  const error = (body as { error?: unknown } | undefined)?.error;
  return {
    ok: false,
    error: typeof error === "string" ? error : `HTTP ${res.status}`,
    status: res.status,
  };
}

export function browserHost(fetcher: Fetcher = browserFetch): WorkspaceHost {
  const refuse = async () => ({ ok: false as const, error: READ_ONLY });
  return {
    kind: "browser",
    daemon: {
      call: async (call) => {
        const route = routeFor(call);
        return route === undefined ? refuse() : read(fetcher, route);
      },
      stream: (_sessionId, listener) => {
        listener.onState?.("ended");
        return () => {};
      },
    },
    repos: {
      list: async () => {
        const reply = await read(fetcher, "/repos");
        const repos = reply.ok ? (reply.value as { repos?: unknown }).repos : undefined;
        return Array.isArray(repos) ? (repos as RepoView[]) : [];
      },
      add: refuse,
      allowDirectLocal: refuse,
    },
  };
}

/** The host, when this server offers one. It may still ask the person to sign in. */
export async function findBrowserHost(
  fetcher: Fetcher = browserFetch,
): Promise<WorkspaceHost | undefined> {
  const reply = await read(fetcher, "/sessions");
  // 401 and 503 come from the bridge itself; anything else means there is none
  const offered = reply.ok || reply.status === 401 || reply.status === 503;
  return offered ? browserHost(fetcher) : undefined;
}
