import type { TeamOptions } from "@agentrail/server";
import type { Coordinator, Result, WorkItemRequest, workflowEngine } from "@agentrail/workflow";
import type { RoutedCoordinator } from "./up-agents-types.ts";

/**
 * The coordinator the server calls. Actions on a run the engine doesn't know (a verify-only run
 * of `--verify`) go to `fallback`, which today handles `rerun_gate`.
 */
export function routed(
  coordinator: Coordinator,
  engine: ReturnType<typeof workflowEngine>,
  gate: InputGate,
  localRepo?: string,
): RoutedCoordinator {
  const refused = () =>
    Promise.resolve({
      ok: false as const,
      error: { code: "unavailable", message: "factory up is starting or stopping: try again" },
    });
  function forRepo<T>(request: WorkItemRequest, work: (r: WorkItemRequest) => Promise<Result<T>>) {
    return gate.run(async (): Promise<Result<T>> => {
      if (!localRepo) return work(request);
      if (request.repo !== undefined && request.repo !== localRepo)
        return {
          ok: false,
          error: { code: "invalid_repo", message: `this factory serves only ${localRepo}` },
        };
      return work({ ...request, repo: localRepo });
    }, refused);
  }
  const out: RoutedCoordinator = {
    submitWorkItem: (r) => forRepo(r, (request) => coordinator.submitWorkItem(request)),
    recordIntake: (p) => gate.run(() => coordinator.recordIntake(p), refused),
    estimate: (r) => forRepo(r, (request) => coordinator.estimate(request)),
    act: (runId, action, actor, key, ...rest: unknown[]) =>
      gate.run(async () => {
        // Revert promises a revert pull request, which no forge opens for a local factory (#377).
        if (localRepo && action.kind === "revert")
          return {
            ok: false as const,
            error: {
              code: "not_applicable",
              message: `--local can't open a revert pull request. To withdraw an approved change you haven't merged, delete factory/approved/${runId}; to undo one you merged, use git revert.`,
            },
          };
        if (out.fallback && (await engine.view(runId)) === null) return out.fallback(runId, action);
        return (coordinator.act as (...a: unknown[]) => Promise<Result<void>>)(
          runId,
          action,
          actor,
          key,
          ...rest,
        );
      }, refused),
  };
  return out;
}

// ─── The input gate (P2-R3a M7) ─────────────────────────────────────────────────────────────────

/** How long shutdown waits for admitted requests before it closes what they use anyway. */
export const DRAIN_MS = 10_000;

/**
 * What every input `factory up` serves passes: the coordinator, context, connection, push, link
 * and factory MCP calls the server makes (on every listener: loopback, the owner socket, the
 * tailnet), and the directory changes. Closed until startup has recovered (`open`); `drain` (at
 * shutdown) admits nothing more and waits for what was admitted, so the services those calls
 * depend on are closed only after them.
 */
export type InputGate = {
  readonly state: "starting" | "open" | "draining";
  open(): void;
  /** `work()` if open, counted until it settles (a promise) or returns; else `refused()`. */
  run<T>(work: () => T, refused: () => T): T;
  /** Admits nothing more; resolves once nothing admitted is running (true) or after `ms` (false). */
  drain(ms: number): Promise<boolean>;
  /** Calls admitted and still running. */
  inFlight(): number;
};

export function inputGate(): InputGate {
  let state: InputGate["state"] = "starting";
  let running = 0;
  const idle: (() => void)[] = [];
  const settled = () => {
    if (--running === 0) for (const resolve of idle.splice(0)) resolve();
  };
  return {
    get state() {
      return state;
    },
    open() {
      if (state === "starting") state = "open";
    },
    run(work, refused) {
      if (state !== "open") return refused();
      running++;
      let result: ReturnType<typeof work>;
      try {
        result = work();
      } catch (error) {
        settled();
        throw error;
      }
      // Any thenable is counted until it settles (not only a native promise).
      if (typeof (result as { then?: unknown } | null)?.then === "function")
        return Promise.resolve(result).finally(settled) as typeof result;
      settled();
      return result;
    },
    async drain(ms) {
      state = "draining";
      if (running === 0) return true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          new Promise<boolean>((resolve) => idle.push(() => resolve(true))),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(false), ms);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
    inFlight: () => running,
  };
}

/** Why a call was refused at the gate. */
export class FactoryUnavailable extends Error {
  readonly code = "unavailable";
  constructor() {
    super("factory up is starting or stopping: try again");
  }
}

/** `target`, each of whose methods passes `gate`: refused, it throws `FactoryUnavailable`. */
export function gated<T extends object>(gate: InputGate, target: T): T {
  return new Proxy(target, {
    get(object, key) {
      const value: unknown = Reflect.get(object, key, object);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) =>
        gate.run(
          () => (value as (...a: unknown[]) => unknown).apply(object, args),
          () => {
            throw new FactoryUnavailable();
          },
        );
    },
  });
}

/** A team's server options, whose directory changes pass the gate (reads don't). */
export function gatedTeam(gate: InputGate, team: TeamOptions): TeamOptions {
  const change = team.changeDirectory;
  if (!change) return team;
  return {
    ...team,
    changeDirectory: (...args) =>
      gate.run(
        () => change(...args),
        () => Promise.reject(new FactoryUnavailable()),
      ),
  };
}

/** A 503 while the factory MCP's origin isn't known yet, or input is closed. */
export function notReady(): Promise<Response> {
  return Promise.resolve(new Response(null, { status: 503, headers: { "retry-after": "1" } }));
}

/** 503: starting or stopping. A request body nobody reads is cancelled. */
export async function unavailable(request: Request): Promise<Response> {
  await request.body?.cancel().catch(() => undefined);
  return new Response(null, { status: 503, headers: { "retry-after": "1" } });
}
