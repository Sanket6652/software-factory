/**
 * Where terminals and worktrees come from: the workspace daemon through the desktop app, the same
 * daemon read-only through `factory up` (browser-host.ts), or made-up ones beside the demo's
 * made-up runs.
 */
import type {
  DaemonPtySessionView,
  PtyClientFrame,
  PtyServerFrame,
  WorktreeCreateRequest,
  WorktreeGitStatusView,
} from "@agentrail/contracts";
import type { AgentrailDesktop, DaemonCall, DaemonReply, StreamListener } from "./desktop.ts";
import type { Worktree } from "./model.ts";

export type WorkspaceHost = Pick<AgentrailDesktop, "daemon" | "repos"> & {
  /** `browser` can only read: see browser-host.ts. */
  kind: "desktop" | "demo" | "browser";
};

type Answer<T> = { ok: true; value: T } | { ok: false; error: string };

async function ask<T>(
  host: WorkspaceHost,
  call: DaemonCall,
  read: (value: Record<string, unknown>) => T | undefined,
): Promise<Answer<T>> {
  const reply = await host.daemon.call(call).catch(
    (): DaemonReply => ({
      ok: false,
      error: "The desktop app did not answer",
    }),
  );
  if (!reply.ok) return { ok: false, error: reply.error };
  const value = read((reply.value ?? {}) as Record<string, unknown>);
  return value === undefined
    ? { ok: false, error: "The workspace daemon answered with something unexpected" }
    : { ok: true, value };
}

const list =
  <T>(key: string) =>
  (value: Record<string, unknown>) =>
    Array.isArray(value[key]) ? (value[key] as T[]) : undefined;

export const listSessions = (host: WorkspaceHost) =>
  ask(host, { op: "sessions.list" }, list<DaemonPtySessionView>("sessions"));
export const listWorktrees = (host: WorkspaceHost, repoRoot: string) =>
  ask(host, { op: "worktrees.list", repoRoot }, list<Worktree>("worktrees"));
export const worktreeStatus = (host: WorkspaceHost, path: string) =>
  ask(host, { op: "worktrees.status", path }, (v) => v.status as WorktreeGitStatusView | undefined);
export const createWorktree = (host: WorkspaceHost, request: WorktreeCreateRequest) =>
  ask(host, { op: "worktrees.create", request }, (v) => v.worktree as Worktree | undefined);
/** The daemon refuses when uncommitted work would be lost. */
export const removeWorktree = (host: WorkspaceHost, path: string) =>
  ask(host, { op: "worktrees.remove", path }, () => true);
export const createSession = (
  host: WorkspaceHost,
  input: Omit<Extract<DaemonCall, { op: "sessions.create" }>, "op">,
) =>
  ask(host, { op: "sessions.create", ...input }, (v) =>
    v.session ? (v.session as DaemonPtySessionView) : undefined,
  );
export const removeSession = (host: WorkspaceHost, sessionId: string) =>
  ask(host, { op: "sessions.remove", sessionId }, () => true);
export const sendFrame = (host: WorkspaceHost, frame: PtyClientFrame) =>
  ask(host, { op: "sessions.frame", frame }, () => true);

const MAX_INPUT = 65_536;

/**
 * Typed text, in order: keys pressed while a request is on its way wait for it and go together,
 * so two requests can't overtake each other.
 */
export function inputSender(
  host: WorkspaceHost,
  sessionId: string,
  onResult: (error?: string) => void,
): (data: string) => void {
  let waiting = "";
  let sending = false;
  const run = async () => {
    sending = true;
    while (waiting) {
      const data = waiting.slice(0, MAX_INPUT);
      waiting = waiting.slice(MAX_INPUT);
      const result = await sendFrame(host, { kind: "input", sessionId, data });
      if (!result.ok) waiting = "";
      onResult(result.ok ? undefined : result.error);
    }
    sending = false;
  };
  return (data) => {
    waiting += data;
    if (!sending) void run();
  };
}

// ---- the demo ---------------------------------------------------------------------------

const DEMO_ROOT = "/demo/acme/billing";
const GREEN = "\u001b[32m";
const DIM = "\u001b[2m";
const RESET = "\u001b[0m";
const PROMPT = `${GREEN}billing${RESET} ${DIM}$${RESET} `;

/** Nothing here runs: each session repeats what is typed and answers with a fixed line. */
export function demoHost(now: () => number = Date.now): WorkspaceHost {
  const at = () => new Date(now()).toISOString();
  type Session = { view: DaemonPtySessionView; text: string; line: string; seq: number };
  const sessions = new Map<string, Session>();
  const listeners = new Map<string, Set<StreamListener>>();
  let worktrees: Worktree[] = ["main", "fix/null-customer-export", "spike/streaming-csv"].map(
    (branch, i) => ({
      path: i === 0 ? DEMO_ROOT : `/demo/worktrees/${branch.replace("/", "-")}`,
      branch,
      main: i === 0,
      prunable: false,
      stale: i === 2,
      sizeBytes: 0,
      dirty: i === 1,
    }),
  );

  function add(input: Partial<DaemonPtySessionView>, text: string): DaemonPtySessionView {
    const view: DaemonPtySessionView = {
      id: `demo-${sessions.size + 1}`,
      title: "Shell",
      repoRoot: DEMO_ROOT,
      worktreePath: DEMO_ROOT,
      mode: "local_byos",
      status: "idle",
      unreadCount: 0,
      cols: 80,
      rows: 24,
      createdAt: at(),
      lastActivityAt: at(),
      queuedPrompts: 0,
      ...input,
    };
    sessions.set(view.id, { view, text, line: "", seq: 1 });
    return view;
  }
  add(
    {
      title: "Handle deleted customers",
      harness: "claude-code",
      worktreePath: worktrees[1]?.path ?? DEMO_ROOT,
      branch: worktrees[1]?.branch ?? "main",
      status: "waiting_input",
      unreadCount: 3,
    },
    `Demo session: nothing here is running.\r\n\r\n${GREEN}✓${RESET} Read billing/export.ts\r\n${GREEN}✓${RESET} Added a test for a deleted customer\r\n\r\nRun the billing tests now? ${DIM}(y/n)${RESET} `,
  );
  add({ branch: "main" }, `Demo session: nothing here is running.\r\n${PROMPT}`);

  const tell = (id: string, frame: PtyServerFrame) => {
    for (const listener of listeners.get(id) ?? []) listener.onFrame(frame);
  };
  function print(session: Session, data: string) {
    session.text += data;
    session.seq++;
    session.view.lastActivityAt = at();
    tell(session.view.id, {
      kind: "output",
      sessionId: session.view.id,
      seq: session.seq,
      data,
    });
  }
  function enter(session: Session, line: string) {
    print(
      session,
      `\r\n${line.trim() ? `${DIM}The demo runs no commands.${RESET}\r\n` : ""}${PROMPT}`,
    );
    session.view.status = "idle";
  }

  function frame(f: PtyClientFrame): DaemonReply {
    if (f.kind === "ping") return { ok: true, value: {} };
    const session = sessions.get(f.sessionId);
    if (!session) return { ok: false, error: "no such session" };
    if (f.kind === "input") {
      for (const ch of f.data) {
        if (ch === "\r") {
          enter(session, session.line);
          session.line = "";
        } else if (ch === "\u0003") {
          session.line = "";
          print(session, `^C\r\n${PROMPT}`);
        } else if (ch === "\u007f" && session.line) {
          session.line = session.line.slice(0, -1);
          print(session, "\b \b");
        } else if (ch >= " " && ch !== "\u007f") {
          session.line += ch;
          print(session, ch);
        }
      }
    } else if (f.kind === "queue_prompt") {
      print(session, f.prompt.replaceAll("\n", "\r\n"));
      enter(session, f.prompt);
    } else if (f.kind === "interrupt") {
      print(session, `^C\r\n${PROMPT}`);
    }
    return { ok: true, value: { session: { ...session.view } } };
  }

  function answer(call: DaemonCall): DaemonReply {
    switch (call.op) {
      case "sessions.list":
        return {
          ok: true,
          value: { sessions: [...sessions.values()].map((s) => ({ ...s.view })) },
        };
      case "sessions.create": {
        const { worktreePath = DEMO_ROOT, profile } = call;
        const branch = worktrees.find((w) => w.path === worktreePath)?.branch;
        const session = add(
          {
            title: call.title ?? (profile === "shell" ? "Shell" : profile),
            worktreePath,
            ...(branch ? { branch } : {}),
            ...(profile === "shell" ? {} : { harness: profile }),
          },
          `Demo session: nothing here is running.\r\n${PROMPT}`,
        );
        return { ok: true, value: { session } };
      }
      case "sessions.remove":
        sessions.delete(call.sessionId);
        return { ok: true, value: {} };
      case "sessions.frame":
        return frame(call.frame);
      case "vault.search":
        return { ok: true, value: { hits: [] } };
      case "worktrees.list":
        return { ok: true, value: { worktrees } };
      case "worktrees.status": {
        const worktree = worktrees.find((w) => w.path === call.path);
        if (!worktree) return { ok: false, error: "no such worktree" };
        const dirty = worktree.dirty ? 1 : 0;
        const status: WorktreeGitStatusView = {
          branch: worktree.branch ?? "",
          ahead: dirty * 2,
          behind: 0,
          staged: dirty,
          unstaged: dirty * 2,
          untracked: 0,
          conflicted: 0,
        };
        return { ok: true, value: { path: call.path, status } };
      }
      case "worktrees.create": {
        const { branch } = call.request;
        if (worktrees.some((w) => w.branch === branch))
          return { ok: false, error: `${branch} already has a worktree` };
        const worktree: Worktree = {
          path: `/demo/worktrees/${branch.replaceAll("/", "-")}`,
          branch,
          main: false,
          prunable: false,
          stale: false,
          sizeBytes: 0,
          dirty: false,
        };
        worktrees = [...worktrees, worktree];
        return { ok: true, value: { worktree } };
      }
      case "worktrees.remove":
        worktrees = worktrees.filter((w) => w.path !== call.path);
        return { ok: true, value: {} };
    }
  }

  return {
    kind: "demo",
    repos: {
      list: async () => [{ root: DEMO_ROOT, directLocal: true }],
      add: async () => ({ ok: false, error: "The demo has one made-up repository" }),
      allowDirectLocal: async () => ({ ok: true, value: undefined }),
    },
    daemon: {
      call: async (call) => answer(call),
      stream(sessionId, listener) {
        const session = sessions.get(sessionId);
        const set = listeners.get(sessionId) ?? new Set();
        listeners.set(sessionId, set.add(listener));
        queueMicrotask(() => {
          if (!set.has(listener)) return;
          listener.onState?.(session ? "live" : "ended");
          if (!session) return;
          session.view.unreadCount = 0;
          const { view, seq, text } = session;
          listener.onFrame({ kind: "snapshot", session: { ...view }, seq, data: text });
        });
        return () => void set.delete(listener);
      },
    },
  };
}
