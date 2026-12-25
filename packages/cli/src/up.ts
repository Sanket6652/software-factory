/**
 * Starts the local event store, coordinator, web app and optional verification poller.
 * bin.ts supplies the runtime's HTTP server and SQLite driver.
 */
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { type CoordinatorOptions, createChangeGroupCoordinator } from "@agentrail/change-groups";
import type { Principal } from "@agentrail/contracts";
import {
  type CoreSource,
  coreSource,
  type DemoTeam,
  demoData,
  demoTeam,
  PortInUseError,
  type RunningServer,
  type Serve,
  startServer,
} from "@agentrail/server";
import type { EventStore } from "@agentrail/store";
import { gitChangeOf, runIn } from "@agentrail/workflow";
import { renderUpCard } from "./brand.ts";
import {
  admitCoordinator,
  installationApart,
  installationDir,
  installationKey,
  keepCoordinatorNode,
  ownerSocketPath,
  type StoreBinding,
  storeBinding,
} from "./coordinator-identity.ts";
import {
  checkoutRoot,
  type InstallPathOptions,
  installPrefix,
  isCompiled,
} from "./install-paths.ts";
import { VERSION } from "./main.ts";
import {
  type AgentsRuntime,
  type AgentsStarted,
  prepareAgents,
  WORKFLOW_NODE,
} from "./up-agents.ts";
import { localModeError, type UpArgs } from "./up-args.ts";
import { gatewayBuild } from "./up-docker-gateway.ts";
import { readForgeDirectoryBinding } from "./up-forge.ts";
import { findFactoryNet } from "./up-git-proxy.ts";
import { planServeWorkers, type ServeWorkersPlan, showAddress } from "./up-serve-workers.ts";
import { prepareVerify, type VerifyRuntime } from "./up-verify.ts";
import { defaultDaemonStateDir, readEndpoint } from "./workspace-daemon.ts";

export interface UpRuntime {
  /** Trusted scope, directory, policy and forge adapters for the coordinator store. */
  changeGroups?: Omit<CoordinatorOptions, "store">;
  verification?: VerifyRuntime;
  /** Replaceable pieces of `--agents` (tests, the egress gateway). */
  agents?: AgentsRuntime;
  serve: Serve;
  /** Opens (or creates) a SQLite event store; ":memory:" for a throwaway one. */
  openStore: (path: string) => Promise<EventStore>;
  cwd: string;
  out: (text: string) => void;
  err: (text: string) => void;
  /** Resolves with a signal name when the process should stop. */
  stop: Promise<string>;
  /** The web app directory to use when --web-dir is not given. */
  defaultWebDir?: string | undefined;
  /** Who the local owner is (default: the OS user name). */
  owner?: Principal;
  /** Whether a process is still running, for `--parent-pid` (default: `parentAlive`). */
  isAlive?: (pid: number) => boolean;
  /** How often `--parent-pid` checks its parent (default 1 s). */
  parentPollMs?: number;
  /** Gap between the demo's live events (default 4 s). */
  demoLiveMs?: number;
  now?: () => number;
  /**
   * A team coordinator's installation id (coordinator-identity.ts): the directory that holds it
   * (default `installationDir()`).
   */
  installation?: { dir?: string };
  /** True when stdout is an interactive terminal (enables the branded AgentRail status card). */
  tty?: boolean;
  /** Terminal width for layout wrapping when `tty` is true. */
  columns?: number;
}

export interface UpStarted {
  url: string;
  port: number;
  storePath: string;
  webDir: string | undefined;
  source: CoreSource;
  server: RunningServer;
  /** Resolves when every demo live event has been appended. */
  demoDone: Promise<void>;
  /** `--agents`: the engine, scheduler and proxies. */
  agents: AgentsStarted | undefined;
  close(): Promise<void>;
}

/** Resolve the web app relative to the executable or the source module. */
export function checkoutWebDir(options: InstallPathOptions = {}): string {
  const prefix = installPrefix(options.executablePath);
  if (prefix) return join(prefix, "share/factory/web");
  return join(checkoutRoot(options.checkoutRoot), "apps/web/dist");
}

/** .factory-local/ beside the nearest .factory/ at or above `cwd`, else in `cwd`. */
export function defaultStateDir(cwd: string): string {
  let dir = resolve(cwd);
  while (true) {
    if (isDir(join(dir, ".factory"))) return join(dir, ".factory-local");
    const parent = dirname(dir);
    if (parent === dir) return join(resolve(cwd), ".factory-local");
    dir = parent;
  }
}

function isDir(path: string) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function ownerFromOs(): Principal {
  let name = "owner";
  try {
    const os = process.env.USER ?? process.env.USERNAME;
    if (os && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/.test(os)) name = os;
  } catch {}
  return { kind: "user", id: name, displayName: name };
}

/** Creates the state directory, private and ignored by git. */
function prepareStateDir(dir: string) {
  const fresh = !existsSync(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const ignore = join(dir, ".gitignore");
  if (fresh || !existsSync(ignore))
    writeFileSync(ignore, "# Local factory state (event store). Never commit it.\n*\n");
}

/**
 * Why `factory up` with these flags may not start a store that is bound already (ADR-0018,
 * P2-R2a H2), or undefined when it may. Asked of every start, before the store is replayed,
 * verified against or served: without `--agents --serve-workers` the server has no team checks,
 * so a team's history (a coordinator's store, or a replica's copy of one) is never served by it.
 * A store that was never bound, promoted in solo mode or not, starts as it always has.
 */
export function boundStoreRefusal(
  binding: StoreBinding,
  args: Pick<UpArgs, "agents" | "serveWorkers" | "verify">,
): string | undefined {
  if (binding.kind === "unbound") return undefined;
  if (binding.kind === "replica")
    return `this store is a replica's copy of ${binding.following ? `${binding.following}'s` : "a team coordinator's"} log. factory up never serves or writes one: its owner reads it with \`factory replica\`. Start factory up on its own state directory (--state-dir <dir>). Nothing was read or served.`;
  if (args.agents && args.serveWorkers) return undefined;
  const how = args.agents ? "--agents without --serve-workers" : args.verify ? "--verify" : "plain";
  return `this store is bound to the team coordinator ${binding.identity.coordinator}, and factory up (${how}) has no team checks: a team's history is served only by its coordinator. Start it with \`factory up --agents --serve-workers\` on its own machine. A copy of a team's store can't be run as a solo factory. Nothing was read or served.`;
}

/** Starts everything. Errors that the user can fix come back as `{ ok: false }`. */
export async function startUp(
  args: UpArgs,
  rt: UpRuntime,
): Promise<{ ok: true; started: UpStarted } | { ok: false; message: string }> {
  const localError = localModeError(args);
  if (localError) return { ok: false, message: localError };
  const owner: Principal = args.owner
    ? { kind: "user", id: args.owner, displayName: args.owner }
    : (rt.owner ?? ownerFromOs());
  const now = rt.now ?? Date.now;

  // Web app.
  const candidate = args.webDir ? resolve(rt.cwd, args.webDir) : rt.defaultWebDir;
  const webDir = candidate && existsSync(join(candidate, "index.html")) ? candidate : undefined;
  if (args.webDir && !webDir)
    return { ok: false, message: `--web-dir ${args.webDir}: no index.html there` };

  if (isCompiled && !webDir)
    return {
      ok: false,
      message: `Missing installed web app at ${candidate}. Extract the full release archive or set --web-dir.`,
    };

  // Store.
  let storePath = ":memory:";
  if (!args.demo) {
    const base = defaultStateDir(rt.cwd);
    const dir = args.stateDir
      ? resolve(rt.cwd, args.stateDir)
      : args.local
        ? join(base, "local")
        : base;
    try {
      prepareStateDir(dir);
    } catch (error) {
      return { ok: false, message: `cannot create the state directory ${dir}: ${String(error)}` };
    }
    // A promoted replica retains the same database and cache across restarts.
    const replicaPath = join(dir, "replica.sqlite");
    storePath = join(dir, "factory.sqlite");
    if (existsSync(replicaPath)) {
      if (existsSync(storePath))
        return {
          ok: false,
          message: "state directory contains both a factory and a replica store",
        };
      storePath = replicaPath;
    }
  }
  let store: EventStore;
  try {
    store = await rt.openStore(storePath);
  } catch (error) {
    const text = String((error as Error)?.message ?? error);
    return {
      ok: false,
      message: /locked|busy/i.test(text)
        ? `the event store ${storePath} is in use by another process (is another \`factory up\` running?)`
        : `cannot open the event store ${storePath}: ${text}`,
    };
  }

  // What the store already is, before anything replays, verifies against or serves it.
  let binding: StoreBinding;
  try {
    binding = await storeBinding(store);
  } catch (error) {
    await store.close().catch(() => undefined);
    return {
      ok: false,
      message: `cannot start on the event store ${storePath}: ${String((error as Error)?.message ?? error)}`,
    };
  }
  const refusal = boundStoreRefusal(binding, args);
  if (refusal) {
    await store.close().catch(() => undefined);
    return { ok: false, message: refusal };
  }

  // A state directory that ran a forge keeps its runs, work items and approvals bound to that
  // forge: no later startup — agents, verify-only, or a team's coordinator — resumes it
  // against GitHub (#94). Read before anything writes to the directory (a read-model
  // checkpoint, coordinator.json): an unreadable binding is refused, not ignored. With
  // --forge the agents path records the binding itself (bindForgeDirectory). Demo mode's
  // in-memory store has no directory to bind.
  if (!args.forge && storePath !== ":memory:") {
    const bound = await readForgeDirectoryBinding(dirname(storePath)).catch(
      (error: unknown) =>
        new Error(
          `cannot read the state directory's forge binding: ${error instanceof Error ? error.message : String(error)}`,
        ),
    );
    if (bound instanceof Error) {
      await store.close().catch(() => undefined);
      return { ok: false, message: bound.message };
    }
    if (bound) {
      await store.close().catch(() => undefined);
      return {
        ok: false,
        message: `this state directory is bound to ${bound.kind} ${bound.repo} on ${bound.origin}: use a fresh --state-dir`,
      };
    }
  }

  let source: CoreSource | undefined;
  let server: RunningServer | undefined;
  let liveTimer: ReturnType<typeof setTimeout> | undefined;
  let verification: Awaited<ReturnType<typeof prepareVerify>> | undefined;
  let agents: AgentsStarted | undefined;
  let stopped = false;
  const cleanup = async () => {
    stopped = true;
    if (liveTimer) clearTimeout(liveTimer);
    // Input first (P2-R3a M7): nothing more is admitted, what was admitted finishes, and the
    // server stops listening, before anything those requests use is closed.
    await agents?.stopInput();
    await server?.close();
    await agents?.close();
    await verification?.close();
    await source?.close();
    await store.close();
  };

  try {
    // A team's coordinator: its identity first, so every engine on the store carries it (the
    // server's own engine writes as the workflow engine's node, under the same identity).
    const warn = (message: string) => rt.err(`factory up: ${message}\n`);
    let plan: ServeWorkersPlan | undefined;
    if (args.agents && args.serveWorkers) {
      // The key is this installation's (never derived from the machine's name or id). A store
      // that is bound already is never given a new id to be compared with: if this machine's
      // id is missing, that is said, and nothing is made.
      const bound = binding.kind === "coordinator" ? binding.identity : undefined;
      const installed = () => {
        const key = installationKey({
          ...(rt.installation?.dir ? { dir: rt.installation.dir } : {}),
          create: !bound,
        });
        if (key.ok) return key.value.key;
        throw new Error(
          bound
            ? `this store is bound to coordinator ${bound.coordinator}, installation ${bound.key}, and ${key.error}. Only the installation that started a team's store runs it: restore that id file on this machine, or start this coordinator on a new store (--state-dir <dir>). No new id was made, and nothing was rebound or written.`
            : `${key.error}. A team's coordinator is bound to its installation's id, so factory up --serve-workers doesn't start without one.`,
        );
      };
      const stateDir = dirname(storePath);
      try {
        // Where the id is kept, before one is made or read: never with the store it proves
        // (P2-R2d N6). A key a test supplies has no id file to place.
        if (!rt.agents?.serveWorkers?.machineKey) {
          const apart = installationApart(rt.installation?.dir ?? installationDir(), stateDir);
          if (!apart.ok) throw new Error(apart.error);
        }
        // The candidate is only derived here. The store says whether it is this coordinator's,
        // and only a name it admits is kept in coordinator.json: a refused start leaves no name
        // behind to refuse the corrected one (P2-R2d N10).
        plan = planServeWorkers(args, stateDir, rt.cwd, {
          ...rt.agents?.serveWorkers,
          machineKey: rt.agents?.serveWorkers?.machineKey ?? installed,
        });
        const admitted = await admitCoordinator(store, plan.identity);
        if (!admitted.ok) throw new Error(admitted.error);
        keepCoordinatorNode(stateDir, plan.identity.coordinator);
      } catch (error) {
        await cleanup();
        return { ok: false, message: String((error as Error)?.message ?? error) };
      }
    }
    source = await coreSource(
      store,
      plan
        ? { node: WORKFLOW_NODE, owner, identity: plan.identity }
        : { node: args.demo ? "demo" : "local", owner },
    );
    if (args.agents) {
      const root = dirname(defaultStateDir(rt.cwd));
      if (!isDir(join(root, ".factory"))) {
        await cleanup();
        return {
          ok: false,
          message: `--agents needs a .factory/ directory at or above ${rt.cwd} (factory init writes one)`,
        };
      }
      if (!args.owner && !args.local)
        warn(
          `your actions in the web app are recorded as user:${owner.id}; pass --owner <your GitHub login> so your labels and reviews on GitHub count as the same person`,
        );
      try {
        agents = await prepareAgents({
          args,
          root,
          cwd: rt.cwd,
          stateDir: dirname(storePath),
          store,
          source,
          owner,
          version: VERSION,
          rt: rt.agents ?? {},
          warn,
          ...(plan ? { plan } : {}),
          serve: rt.serve,
        });
      } catch (error) {
        await cleanup();
        return { ok: false, message: String((error as Error)?.message ?? error) };
      }
    }
    if (args.verify)
      verification = await prepareVerify(
        args,
        dirname(defaultStateDir(rt.cwd)),
        dirname(storePath),
        source,
        rt.verification ?? {},
        (message) => rt.err(`factory up: ${message}\n`),
      );
    let demoDone = Promise.resolve();
    let demo: DemoTeam | undefined;
    if (args.demo) {
      const demoNow = now();
      const data = demoData(demoNow, owner);
      await source.append(data.seed.map((fact, i) => ({ ...fact, key: `demo:seed:${i}` })));
      demo = await demoTeam(demoNow, owner, store, source);
      const src = source;
      const gap = rt.demoLiveMs ?? 4000;
      demoDone = new Promise<void>((done) => {
        let i = 0;
        const next = () => {
          if (stopped || i >= data.live.length) return done();
          const fact = data.live[i] as (typeof data.live)[number];
          const key = `demo:live:${i++}`;
          src.append([{ ...fact, key }]).then(
            () => {
              liveTimer = setTimeout(next, gap);
            },
            (error) => {
              rt.err(`factory up: demo event failed: ${String(error)}\n`);
              done();
            },
          );
        };
        liveTimer = setTimeout(next, gap);
      });
    }
    try {
      if (agents && verification) {
        const actions = verification.actions;
        agents.coordinator.fallback = async (id, request) => {
          const result = await actions(id, request);
          return result.ok
            ? { ok: true, value: undefined }
            : { ok: false, error: { code: "not_applicable", message: result.error } };
        };
      }
      const changeGroups = !args.demo && rt.changeGroups;
      const daemonDir =
        args.workspaceDaemon &&
        resolve(rt.cwd, args.workspaceDaemon.stateDir ?? defaultDaemonStateDir());
      server = await startServer({
        ...(changeGroups && {
          changeGroups: {
            coordinator: createChangeGroupCoordinator({
              async readRunChange(tx, runId) {
                const run = await runIn(tx, runId);
                const change = run && gitChangeOf(run);
                if (change && change.git.repo === run?.workItem.repo && change.git.baseRef)
                  return change;
              },
              ...changeGroups,
              store,
            }),
          },
        }),
        actions: verification?.actions,
        ...(agents
          ? {
              coordinator: agents.coordinator,
              blobs: agents.blobs,
              workflows: agents.workflows,
              // Wave 3: context, the connection routes, web push, the Slack link page, /mcp.
              ...agents.server,
            }
          : {}),
        serve: rt.serve,
        source,
        ...(demo && { demo }),
        // A team's coordinator: the owner's socket, and the directory, its changes and the nodes.
        ...(agents?.team && { team: agents.team }),
        ...((agents?.team || changeGroups || daemonDir) && {
          ownerSocket: ownerSocketPath(dirname(storePath)),
        }),
        ...(daemonDir && { workspaceDaemon: { connection: () => readEndpoint(daemonDir) } }),
        ...(isDir(join(dirname(defaultStateDir(rt.cwd)), ".factory"))
          ? {
              configStudio: {
                factoryDir: dirname(defaultStateDir(rt.cwd)),
                ...(args.demo ? { writable: false } : {}),
              },
              // MCP server setup writes .factory/ like Config Studio; the live test comes from
              // the MCP deployment (agents.server.mcpSetup), when one is running.
              mcpSetup: {
                ...agents?.server.mcpSetup,
                factoryDir: dirname(defaultStateDir(rt.cwd)),
                ...(args.demo ? { writable: false } : {}),
              },
              benchmarks: {
                factoryDir: dirname(defaultStateDir(rt.cwd)),
                ...(agents ? { prices: agents.modelProxy.prices } : {}),
                ...(agents?.team ? { teamPolicy: agents.engine.teamPolicy } : {}),
              },
              resources: { repoRoot: dirname(defaultStateDir(rt.cwd)) },
            }
          : {
              configStudio: { writable: false },
              mcpSetup: { ...agents?.server.mcpSetup },
              benchmarks: {},
              resources: {},
            }),
        version: VERSION,
        me: owner,
        port: args.port,
        webDir,
      });
    } catch (error) {
      if (error instanceof PortInUseError) {
        await cleanup();
        return {
          ok: false,
          message: `port ${args.port} on 127.0.0.1 is already in use. Stop whatever is using it, or pass --port <n> (--port 0 picks a free port).`,
        };
      }
      throw error;
    }
    verification?.start();
    await agents?.start(server.url);
    const s = server;
    let closing: Promise<void> | undefined;
    return {
      ok: true,
      started: {
        url: s.url,
        port: s.port,
        storePath,
        webDir,
        source,
        server: s,
        demoDone,
        agents,
        close: () => {
          closing ??= cleanup();
          return closing;
        },
      },
    };
  } catch (error) {
    await cleanup().catch(() => undefined);
    return { ok: false, message: `cannot start: ${String((error as Error)?.message ?? error)}` };
  }
}

/**
 * Whether process `pid` still runs. Signal 0 checks without sending anything; EPERM means it
 * exists but belongs to someone else. When `pid` was our parent at the start, a changed
 * `process.ppid` also counts as gone: the parent died and we were re-parented (to launchd), even
 * if its pid has since been reused.
 */
export function parentAlive(pid: number, startedUnder: number | undefined = process.ppid): boolean {
  if (startedUnder === pid && process.ppid !== pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: unknown } | null)?.code === "EPERM";
  }
}

/**
 * Resolves with a reason once process `pid` is gone, checking every `ms`. `cancel()` stops the
 * checks (the promise then never resolves).
 */
export function watchParent(
  pid: number,
  isAlive: (pid: number) => boolean,
  ms: number,
): { gone: Promise<string>; cancel: () => void } {
  let timer: ReturnType<typeof setInterval> | undefined;
  const gone = new Promise<string>((resolve) => {
    timer = setInterval(() => {
      if (isAlive(pid)) return;
      clearInterval(timer);
      resolve(`parent process ${pid} exited`);
    }, ms);
  });
  return { gone, cancel: () => clearInterval(timer) };
}

/** The line `--ready-json` prints: what a supervising program needs, and nothing else. */
export function readyLine(s: { url: string; port: number }): string {
  return `${JSON.stringify({ event: "ready", url: s.url, port: s.port, version: VERSION })}\n`;
}

/** Runs `factory up` until `rt.stop` resolves (or the `--parent-pid` exits). Returns the exit code. */
export async function up(args: UpArgs, rt: UpRuntime): Promise<number> {
  if (args.printPaths) {
    rt.out(
      `${JSON.stringify({
        webDir: args.webDir ? resolve(rt.cwd, args.webDir) : (rt.defaultWebDir ?? checkoutWebDir()),
        factoryNet: findFactoryNet(process.env),
        gateway: gatewayBuild(),
      })}\n`,
    );
    return 0;
  }
  const startedUnder = process.ppid;
  const isAlive = rt.isAlive ?? ((pid: number) => parentAlive(pid, startedUnder));
  if (args.parentPid !== undefined && !isAlive(args.parentPid)) {
    rt.err(`factory up: parent process ${args.parentPid} is not running\n`);
    return 1;
  }
  const result = await startUp(args, rt);
  if (!result.ok) {
    rt.err(`factory up: ${result.message}\n`);
    return 1;
  }
  const s = result.started;
  // First, and one write, so a program reading stdout sees it whole before anything else.
  if (args.readyJson) rt.out(readyLine(s));
  const storeText =
    s.storePath === ":memory:" ? "in memory (demo data; discarded on exit)" : s.storePath;
  const agentsText = s.agents
    ? `${s.agents.factory.workflows.map((w) => `${w.pin.name}@${w.pin.version}`).join(", ")}; model proxy ${s.agents.modelProxy.url} (${s.agents.modelProxy.providers.join(", ") || "no keys"})`
    : undefined;
  const hooksText = s.agents?.hooks
    ? `http://127.0.0.1:${s.agents.hooks.port}/hooks/v1/<source id>`
    : undefined;
  const workersText = s.agents?.serving
    ? `coordinator ${s.agents.serving.identity.coordinator}, serving ${s.agents.serving.addresses.map(showAddress).join(" and ")}; agents run only on workers: factory worker --coordinator ${showAddress(s.agents.serving.addresses[0] as Parameters<typeof showAddress>[0])} --pool <name>`
    : undefined;
  const workspaceText = args.workspaceDaemon
    ? `terminals and worktrees of factory daemon, read-only; sign in with factory login${args.stateDir ? ` --state-dir ${args.stateDir}` : ""}`
    : undefined;
  const webText =
    s.webDir ??
    "not built. Run `bun run web:build` in the repository (or pass --web-dir); the API works without it.";

  if (rt.tty && !args.readyJson) {
    rt.out(
      renderUpCard(
        {
          version: VERSION,
          url: s.url,
          store: storeText,
          ...(agentsText ? { agents: agentsText } : {}),
          ...(hooksText ? { hooks: hooksText } : {}),
          ...(workersText ? { workers: workersText } : {}),
          ...(workspaceText ? { daemon: workspaceText } : {}),
          webApp: webText,
          webMissing: !s.webDir,
        },
        { isTTY: true, ...(rt.columns ? { columns: rt.columns } : {}) },
      ),
    );
  } else {
    const lines = [
      `factory up: serving ${s.url}`,
      `  store:   ${storeText}`,
      ...(agentsText ? [`  agents:  ${agentsText}`] : []),
      ...(hooksText ? [`  hooks:   ${hooksText}`] : []),
      ...(workersText ? [`  workers: ${workersText}`] : []),
      ...(workspaceText ? [`  daemon:  ${workspaceText}`] : []),
      `  web app: ${webText}`,
      "Press Ctrl+C to stop.",
    ];
    rt.out(`${lines.join("\n")}\n`);
  }
  const parent =
    args.parentPid === undefined
      ? undefined
      : watchParent(args.parentPid, isAlive, rt.parentPollMs ?? 1000);
  const signal = await (parent ? Promise.race([rt.stop, parent.gone]) : rt.stop);
  parent?.cancel();
  rt.out(`factory up: ${signal}, shutting down\n`);
  await s.close();
  rt.out("factory up: stopped\n");
  return 0;
}
