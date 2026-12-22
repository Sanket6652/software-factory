import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { RunActionRequest } from "@agentrail/contracts";
import { appTokenProvider, createGitHubClient } from "@agentrail/github";
import {
  type CredentialStore,
  GITHUB_COM,
  installationUrl,
  listInstallations,
  platformCredentialStore,
} from "@agentrail/github-app";
import { type Connection, createPoller, repository } from "@agentrail/intake";
import type { CoreSource } from "@agentrail/server";
import {
  baseConfigLoader,
  createPullRequestVerifier,
  directoryEvidenceSink,
  type RunResolution,
  resolveRun,
  sourceVerifyLog,
  type VerifyPullRequest,
} from "@agentrail/verify";
import { parse } from "yaml";
import { gitAuthFor, judgeFrom } from "./gate.ts";
import { loadFactoryConfig } from "./gate-config.ts";
import { selectApp, unwrap } from "./github-app.ts";
import { intakeCel } from "./intake-cel.ts";
import type { UpArgs } from "./up-args.ts";

export interface VerifyRuntime {
  connection?: Connection;
  credentials?: CredentialStore;
  makeVerifier?: (connection: Connection, source: CoreSource) => VerifyPullRequest;
  intervalMs?: number;
}
export async function upConnection(
  slug?: string,
  store = platformCredentialStore(),
  token = process.env.GITHUB_TOKEN,
  useToken = false,
): Promise<Connection> {
  if (useToken && !token) throw Error("--github-token requires GITHUB_TOKEN");
  const listed = useToken ? { apps: [], problems: [] } : unwrap(await store.list());
  if (!listed.apps.length && listed.problems.length)
    throw Error("Could not read stored GitHub App credentials");
  if (token && !slug && !listed.apps.length)
    return {
      host: "github.com",
      baseUrl: GITHUB_COM.apiBaseUrl,
      identityDescription:
        "GITHUB_TOKEN (check-run writes enabled, requires checks:write on the repository)",
      tokenProvider: { getToken: async () => ({ ok: true, value: token }) },
    };
  const app = unwrap(await store.get(selectApp(listed.apps, slug)));
  let installationId = app.installationId;
  if (installationId === null) {
    const installations = unwrap(await listInstallations({ app }));
    if (installations.length !== 1 || !installations[0])
      throw Error(
        installations.length === 0
          ? `The GitHub App ${app.slug} isn't installed yet. Install it on your repository: ${installationUrl(app.htmlUrl)}`
          : `The GitHub App ${app.slug} has ${installations.length} installations; the factory needs exactly one. Remove the extra ones in the App's settings`,
      );
    installationId = installations[0].id;
    unwrap(await store.put({ ...app, installationId }));
  }
  return {
    identityDescription: `GitHub App ${app.slug}@${app.host}, installation ${installationId} (${app.permissions.checks === "write" ? "can write check runs" : "missing checks:write permission"})`,
    host: app.host,
    baseUrl: app.apiBaseUrl,
    tokenProvider: appTokenProvider({
      appId: app.clientId,
      installationId,
      privateKeyPem: app.privateKey.expose(),
      baseUrl: app.apiBaseUrl,
    }),
  };
}

function configuredRepos(root: string) {
  const config = parse(readFileSync(join(root, ".factory", "factory.yaml"), "utf8"));
  const repos: string[] = [];
  for (const source of config?.spec?.intake?.sources ?? []) {
    if (source.type !== "github.pull_request") continue;
    const configured = source.filter?.repos ?? (source.filter?.repo ? [source.filter.repo] : []);
    if (!Array.isArray(configured)) throw Error("filter.repos must be a list");
    repos.push(...configured.map(repository));
  }
  if (!repos.length)
    throw Error("Set filter.repos on a github.pull_request source or pass --repo owner/name");
  return repos;
}
/**
 * The real verify pipeline (P1-12) for `factory up --verify`: the same construction as
 * `factory gate run`, with events in the server's store and evidence in the state directory.
 * `.factory/` is read at each PR's base commit, fetched with the connection's credentials.
 */
function pipelineVerifier(
  connection: Connection,
  source: CoreSource,
  stateDir: string,
  warn: (message: string) => void,
): VerifyPullRequest {
  const github = createGitHubClient({
    baseUrl: connection.baseUrl,
    tokenProvider: connection.tokenProvider,
  });
  const serverUrl =
    connection.host === "github.com" ? "https://github.com" : `https://${connection.host}`;
  const gitAuth = gitAuthFor(connection.tokenProvider, serverUrl);
  const judge = judgeFrom(process.env);
  if (typeof judge === "string") warn(`${judge}; verifying without the judge`);
  return createPullRequestVerifier({
    agentrail: { apiKey: process.env.AGENTRAIL_API_KEY, launchDir: join(stateDir, "agentrail") },
    github,
    host: connection.host,
    loadConfig: baseConfigLoader((dir) => loadFactoryConfig(dir), { gitAuth }),
    cel: intakeCel,
    log: sourceVerifyLog(source),
    verifier: { isolation: "docker", gitAuth },
    evidence: directoryEvidenceSink(
      join(stateDir, existsSync(join(stateDir, "replica.sqlite")) ? "blobs" : "evidence"),
    ),
    ...(judge && typeof judge !== "string" ? { judge } : {}),
    onWarning: warn,
  });
}

export async function prepareVerify(
  args: UpArgs,
  configRoot: string,
  stateDir: string,
  source: CoreSource,
  rt: VerifyRuntime,
  warn: (message: string) => void,
) {
  const repos = args.repos?.length ? args.repos : configuredRepos(configRoot);
  const connection =
    rt.connection ??
    (await upConnection(args.app, rt.credentials, process.env.GITHUB_TOKEN, args.githubToken));
  warn(
    `Verification identity: ${connection.identityDescription ?? (connection.tokenProvider.readOnly ? "configured read-only connection" : "configured connection with writes enabled")}`,
  );
  const verify =
    rt.makeVerifier?.(connection, source) ?? pipelineVerifier(connection, source, stateDir, warn);
  const poller = createPoller({
    ...connection,
    repos,
    cursorPath: join(stateDir, `intake-${encodeURIComponent(connection.host)}.json`),
    verify,
    source,
    // A verified head without a published check run is retried (P1-F1/VER-01: the next
    // attempt finishes the owed check run).
    expectCheckRuns: true,
    // A merge or close ends the run (merged → succeeded, closed → rejected), recorded once.
    resolveRun: async (runId, payload) => {
      const result = await resolveRun(sourceVerifyLog(source), runId, payload as RunResolution);
      if (!result.ok) throw new Error(result.error);
    },
    onError: warn,
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  async function tick() {
    try {
      await poller.poll();
    } catch {
      warn("Could not persist intake cursor");
    }
    if (!closed) timer = setTimeout(tick, rt.intervalMs ?? 30_000);
  }
  return {
    start: () => void tick(),
    actions: (id: string, request: RunActionRequest) =>
      request.kind === "rerun_gate"
        ? poller.rerun(id, request.gate ? [request.gate] : [])
        : Promise.resolve({
            ok: false as const,
            error: `a verify-only factory has no handler for ${request.kind}`,
            status: 501,
          }),
    async close() {
      closed = true;
      clearTimeout(timer);
      await poller.close();
    },
  };
}
