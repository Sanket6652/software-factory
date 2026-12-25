/**
 * `window.agentrailDesktop`: what the desktop app gives its own pages. The same shape as
 * `AgentrailDesktop` in apps/mac/src/bridge.ts, which web code can't import; keep them equal.
 * In a browser it is absent; browser-host.ts can still read from the daemon there.
 */
import type {
  DaemonSessionMode,
  PtyClientFrame,
  PtyServerFrame,
  WorktreeCreateRequest,
} from "@agentrail/contracts";

export type BridgeResult<T = undefined> = { ok: true; value: T } | { ok: false; error: string };
export type RepoView = { root: string; directLocal: boolean };
/** A tab as the desktop app's window manager knows it. */
export type WindowTab = {
  id: string;
  kind: "workspace" | "session" | "diff" | "preview";
  title: string;
  route: string;
};
export type StreamState = "connecting" | "live" | "reconnecting" | "ended";
export type LaunchProfile = "shell" | "claude-code" | "codex" | "opencode" | "gemini";

/** Everything a page may ask of the workspace daemon. No call names a command to run. */
export type DaemonCall =
  | { op: "sessions.list" }
  | {
      op: "sessions.create";
      profile: LaunchProfile;
      repoRoot: string;
      worktreePath?: string;
      mode: DaemonSessionMode;
      title?: string;
      hostId?: string;
    }
  | { op: "sessions.remove"; sessionId: string }
  | { op: "sessions.frame"; frame: PtyClientFrame }
  | { op: "worktrees.list"; repoRoot: string }
  | { op: "worktrees.status"; path: string }
  | { op: "worktrees.create"; request: WorktreeCreateRequest }
  | { op: "worktrees.remove"; path: string }
  | { op: "vault.search"; q: string; harness?: string; repo?: string; cursor?: string };
export type DaemonReply =
  | { ok: true; value: unknown }
  | { ok: false; error: string; status?: number };

export type StreamListener = {
  onFrame(frame: PtyServerFrame): void;
  onState?(state: StreamState): void;
};

export type DesktopState = {
  platform: string;
  windowId: string;
  mode?: "solo" | "local" | "coordinator" | "replica" | "remote" | "hosted";
  daemon: { state: string };
  hosted: { signedIn: boolean; email?: string; workspaceId?: string };
  /** This window's tabs, as last reported. */
  tabs: WindowTab[];
  activeTabId?: string;
};

export interface AgentrailDesktop {
  state(): Promise<DesktopState>;
  onState(listener: (state: DesktopState) => void): () => void;
  onCommand(listener: (command: string) => void): () => void;
  reportTabs(tabs: WindowTab[], activeTabId?: string): Promise<BridgeResult>;
  tearOffTab(
    tab: WindowTab,
    at: { x: number; y: number },
  ): Promise<BridgeResult<{ windowId: string }>>;
  dockTab(tabId: string, targetWindowId?: string): Promise<BridgeResult>;
  onTabDocked(listener: (tab: WindowTab) => void): () => void;
  openWindow(route: string): Promise<BridgeResult<{ windowId: string }>>;
  daemon: {
    call(call: DaemonCall): Promise<DaemonReply>;
    stream(sessionId: string, listener: StreamListener, sinceSeq?: number): () => void;
  };
  repos: {
    list(): Promise<RepoView[]>;
    add(): Promise<BridgeResult<RepoView>>;
    allowDirectLocal(root: string): Promise<BridgeResult>;
  };
  hosted: {
    signIn(): Promise<BridgeResult>;
    signOut(): Promise<BridgeResult>;
    switchMode?(mode: "local" | "hosted"): Promise<BridgeResult>;
  };
}

declare global {
  interface Window {
    agentrailDesktop?: AgentrailDesktop;
  }
}

export const desktopBridge = (): AgentrailDesktop | undefined =>
  typeof window === "undefined" ? undefined : window.agentrailDesktop;
