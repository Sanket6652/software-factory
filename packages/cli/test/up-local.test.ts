import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { type HarnessFactory, HEADINGS } from "@agentrail/agent-stage";
import {
  API_ROUTES,
  type RunDetailResponse,
  type RunsResponse,
  type WorkItemCreated,
} from "@agentrail/contracts";
import { claudeCodeProtocol, createExecDriver, sandboxProcessRunner } from "@agentrail/harness";
import { FAKE_HARNESS_PATH, FIXTURES_DIR } from "@agentrail/harness/testkit/support";
import { serveNode } from "@agentrail/server/serve-node";
import { openSqlite } from "@agentrail/store";
import type { GitProxy, GitSessionRequest } from "@agentrail/workflow";
import { describe, expect, it } from "vitest";
import { runCommand } from "../src/run.ts";
import { startUp } from "../src/up.ts";
import { parseUpArgs } from "../src/up-args.ts";
import { LOCAL_REPO } from "../src/up-local-git.ts";

const sqlite = process.versions.bun
  ? await import("@agentrail/store/sqlite-bun")
  : await import("@agentrail/store/sqlite-node");

const exec = promisify(execFile);

async function git(cwd: string, args: string[]) {
  const { stdout } = await exec("git", args, {
    cwd,
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  return stdout.trim();
}

async function scriptedHarness(
  dir: string,
  name: string,
  stdout: string,
  sessionId: string,
  run: string,
): Promise<HarnessFactory> {
  const manifest = join(dir, `${name}.json`);
  await writeFile(
    manifest,
    JSON.stringify({
      version: 1,
      scenarios: [
        {
          name,
          harness: "claude-code",
          sessionId,
          turns: [{ prompt: HEADINGS.workItem, stdout: join(FIXTURES_DIR, stdout), run }],
        },
      ],
    }),
  );
  return async ({ sandbox, root }) => ({
    ok: true,
    value: createExecDriver({
      protocol: claudeCodeProtocol(),
      runner: sandboxProcessRunner(sandbox, { root }),
      command: { path: process.execPath, prefixArgs: [FAKE_HARNESS_PATH] },
      extraEnv: {
        FAKE_HARNESS_SCENARIO: name,
        FAKE_HARNESS_MANIFEST: manifest,
        FAKE_HARNESS_PROMPT_MATCH: "contains",
      },
    }),
  });
}

/** Let Git reach the real, authenticated backend even on machines without factory-net installed. */
async function testGitProxy(bare: string): Promise<{ proxy: GitProxy; stop(): Promise<void> }> {
  const sessions = new Map<string, { request: GitSessionRequest; authorization: string }>();
  const listener = await serveNode({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(message) {
      const url = new URL(message.url);
      const [, id, ...parts] = url.pathname.split("/");
      const session = id && sessions.get(id);
      if (!session) return new Response(null, { status: 404 });
      const headers = new Headers(message.headers);
      headers.delete("host");
      headers.set("authorization", session.authorization);
      return fetch(`${session.request.upstream}/${parts.join("/")}${url.search}`, {
        method: message.method,
        headers,
        ...(message.method === "POST" && { body: await message.arrayBuffer() }),
      });
    },
  });
  return {
    stop: listener.close,
    proxy: {
      async open(request) {
        const credential = await request.credential(AbortSignal.timeout(5000));
        if (!credential.ok) return credential;
        const id = request.id ?? randomUUID();
        const user = Buffer.from(`x-access-token:${credential.value.token}`).toString("base64");
        sessions.set(id, { request, authorization: `Basic ${user}` });
        return {
          ok: true,
          value: {
            id,
            expiresAt: request.expiresAt,
            remoteUrl: `http://127.0.0.1:${listener.port}/${id}`,
          },
        };
      },
      async pushes(id) {
        const refs = sessions.get(id)?.request.pushRefs ?? [];
        const value = [];
        for (const ref of refs) {
          const newSha = await git(bare, ["rev-parse", "--verify", ref]).catch(() => undefined);
          if (newSha)
            value.push({
              ref,
              newSha,
              oldSha: "0".repeat(newSha.length),
              at: Date.now(),
              accepted: true,
            });
        }
        return { ok: true, value };
      },
      async close(id) {
        sessions.delete(id);
      },
    },
  };
}

const FACTORY = `apiVersion: factory/v1beta1
kind: Factory
metadata: { name: acme }
spec:
  intake:
    sources:
      - id: issues
        type: github.issue_labeled
        filter: { label: factory, repos: [acme/widget] }
        workflow: dev.issue-to-pr
  pools:
    dev: { providers: [{ type: local, isolation: direct }] }
  routing: [{ default: dev }]
  defaults: { runner: default, harness: claude-code }
`;
const RUNNER = `apiVersion: factory/v1beta1
kind: Runner
metadata: { name: default }
spec:
  verify_commands: { test: 'grep -qx repaired note.txt' }
`;
const WORKFLOW = `apiVersion: factory/v1beta1
kind: WorkflowTemplate
metadata: { name: dev.issue-to-pr, version: 2 }
extends: dev.issue-to-pr@1
spec:
  stages:
    - { id: implement, gates: [protected_paths, tests, required_checks] }
`;

// One run for the schedule however many due times pass: the factory's own dedupe key.
const DEDUPED = FACTORY.replace(
  "  intake:\n",
  "  intake:\n    admission: { dedupe_key: nightly }\n",
);
// A nightly schedule whose only stage comments: no GitHub, and no agent to run.
const SCHEDULED = `apiVersion: factory/v1beta1
kind: WorkflowTemplate
metadata: { name: acme.nightly, version: 1 }
spec:
  intake:
    sources:
      - { type: schedule.cron, filter: { cron: "0 6 * * *", title: Nightly note } }
  stages:
    - { id: note, kind: effect, effector: github.comment, with: { body: Nightly run } }
`;

function localArgs() {
  const parsed = parseUpArgs(["--agents", "--local", "--dev-unsafe-local-sandbox", "--port", "0"]);
  if (parsed === "help" || !parsed.ok)
    throw new Error(parsed === "help" ? "unexpected help" : parsed.message);
  return parsed.args;
}

describe("factory up --agents --local", () => {
  it("selects local repository mode only with --agents", () => {
    expect(localArgs()).toMatchObject({ agents: true, local: true });
    expect(parseUpArgs(["--local"])).toMatchObject({ ok: false });
    expect(parseUpArgs(["--agents", "--local", "--verify"])).toMatchObject({ ok: false });
  });

  it("checks the HTTP-submitted change, follows it to review, and exports only the approved SHA", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sf-local-agent-"));
    const checkout = join(dir, "acme widget");
    const state = join(dir, "state");
    const bare = join(state, "local-checkout.git");
    const binary = process.env.FACTORY_NET_BIN;
    const proxy = binary ? undefined : await testGitProxy(bare);
    let close: (() => Promise<void>) | undefined;
    try {
      await mkdir(join(checkout, ".factory", "runners"), { recursive: true });
      await mkdir(join(checkout, ".factory", "workflows"));
      await writeFile(join(checkout, ".factory", "factory.yaml"), FACTORY);
      await writeFile(join(checkout, ".factory", "runners", "default.yaml"), RUNNER);
      await writeFile(join(checkout, ".factory", "workflows", "local.yaml"), WORKFLOW);
      await writeFile(join(checkout, "note.txt"), "broken\n");
      await writeFile(join(checkout, "CODEOWNERS"), "* @remote-maintainer\n");
      await git(checkout, ["init", "-b", "feature/acme"]);
      await git(checkout, ["add", "."]);
      await git(checkout, [
        "-c",
        "user.name=Acme",
        "-c",
        "user.email=acme@example.test",
        "commit",
        "-m",
        "Broken note",
      ]);
      const base = (await git(checkout, ["rev-parse", "HEAD"])).trim();
      await writeFile(join(checkout, "note.txt"), "owner's uncommitted edit\n");
      await writeFile(join(checkout, "staged.txt"), "owner's staged edit\n");
      await git(checkout, ["add", "staged.txt"]);
      const initialStatus = await git(checkout, ["status", "--porcelain"]);
      const triage = await scriptedHarness(
        dir,
        "triage",
        "claude/simple.jsonl",
        "77171d01-fb4f-4dff-a961-d9dd334be93d",
        `mkdir -p .factory-out && printf '%s' '{"class":"bugfix","risk":"low","summary":"Repair the note"}' > .factory-out/triage.json`,
      );
      const implement = await scriptedHarness(
        dir,
        "implement",
        "claude/edit_files.jsonl",
        "5f0c2b9e-3d1a-4c8e-9f61-0a7b2c4d6e81",
        "test \"$(cat note.txt)\" = broken && printf 'repaired\\n' > note.txt",
      );
      const warnings: string[] = [];
      const started = await startUp(
        { ...localArgs(), stateDir: state },
        {
          cwd: checkout,
          serve: serveNode,
          openStore: (path) => openSqlite(sqlite.open, path),
          out: () => {},
          err: (warning) => warnings.push(warning),
          stop: new Promise(() => {}),
          agents: {
            env: { PATH: process.env.PATH, FACTORY_NET_BIN: binary },
            ...(proxy && { gitProxy: proxy.proxy }),
            harnesses: (request) => ({
              "claude-code": request.stage.id === "triage" ? triage : implement,
            }),
            verifier: { isolation: "local" },
            pollMs: 25,
          },
        },
      );
      if (!started.ok) throw new Error(started.message);
      const { url, close: shutdown } = started.started;
      close = shutdown;
      const post = (path: string, body: unknown, key?: string) =>
        fetch(`${url}${path}`, {
          method: "POST",
          headers: {
            origin: url,
            "content-type": "application/json",
            ...(key && { "idempotency-key": key }),
          },
          body: JSON.stringify(body),
        });
      const submitted = await post(API_ROUTES.workItems, { title: "Fix bug" });
      expect(submitted.status).toBe(202);
      expect(
        (await post(API_ROUTES.workItems, { title: "Fix another repo", repo: "acme/elsewhere" }))
          .status,
      ).toBe(400);
      const { runId } = (await submitted.json()) as WorkItemCreated;
      const runPath = API_ROUTES.run.replace(":id", runId);
      const actionPath = API_ROUTES.runActions.replace(":id", runId);
      const details = async () =>
        (await (await fetch(`${url}${runPath}`)).json()) as RunDetailResponse;
      const output: string[] = [];
      const errors: string[] = [];
      const follow = await runCommand(
        { title: "Fix bug", url, follow: true, json: false, labels: [] },
        {
          env: {},
          out: (line) => output.push(line),
          err: (line) => errors.push(line),
          signal: AbortSignal.timeout(30_000),
        },
      );
      const review = await details();
      expect({
        follow,
        errors,
        status: review.run.status,
        warnings,
        events: review.events
          .filter(
            (event) => event.type === "stage.completed" || event.type === "run.status_changed",
          )
          .slice(-4)
          .map((event) => event.payload),
      }).toMatchObject({ follow: 0, errors: [], status: "awaiting_approval" });
      expect(output.join("")).toContain(`${url}/runs/${runId}?tab=decision`);
      const approval = review.approvals?.find((entry) => entry.status === "open");
      expect(approval?.viewer.canDecide).toBe(true);
      if (!approval) throw new Error("expected a change approval");
      const gates = review.events.filter((event) => event.type === "gate.result_recorded");
      expect(gates.map((gate) => gate.payload.gate)).toEqual(["protected_paths", "tests"]);
      expect(gates).toContainEqual(
        expect.objectContaining({
          payload: expect.objectContaining({
            gate: "tests",
            result: "pass",
            artifactHash: approval.bindsTo[0]?.hash,
          }),
        }),
      );
      const draft = review.events.find(
        (event) =>
          event.type === "effect.succeeded" && event.payload.effect === "github.open_pull_request",
      );
      if (draft?.type !== "effect.succeeded") throw new Error("expected a local draft result");
      const sha = draft.payload.result?.headSha;
      expect(sha).toMatch(/^[a-f0-9]{40}$/);
      expect(await git(bare, ["show", `${sha}:note.txt`])).toBe("repaired");
      const branch = `factory/approved/${runId}`;
      const refs = () =>
        git(checkout, ["for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`]);
      expect(await refs()).toBe("");
      // Publication uses the approved SHA even if the run ref moves while a human is reviewing.
      const ref = draft.payload.result?.ref;
      if (typeof ref !== "string") throw new Error("expected a local run ref");
      await git(bare, ["update-ref", ref, base]);
      const decision = { kind: "decide", approvalId: approval.approvalId, decision: "approve" };
      const stale = approval.bindsTo.map((binding) => ({
        ...binding,
        hash: `sha256:${"0".repeat(64)}`,
      }));
      expect(
        (await post(actionPath, { ...decision, bindsTo: stale }, "stale-approval")).status,
      ).toBe(409);
      expect(await refs()).toBe("");
      expect(
        (await post(actionPath, { ...decision, bindsTo: approval.bindsTo }, "approve-change"))
          .status,
      ).toBe(202);
      let finished = await details();
      for (let i = 0; i < 200 && finished.run.status !== "succeeded"; i++) {
        await new Promise((done) => setTimeout(done, 50));
        finished = await details();
      }
      expect({
        status: finished.run.status,
        warnings,
        lastEvents: finished.events.slice(-5),
      }).toMatchObject({ status: "succeeded" });
      expect((await refs()).trim()).toBe(sha);
      expect(finished.events).toContainEqual(
        expect.objectContaining({
          type: "effect.succeeded",
          payload: expect.objectContaining({
            effect: "github.merge_pull_request",
            result: expect.objectContaining({ branch, headSha: sha }),
          }),
        }),
      );
      expect((await git(checkout, ["rev-parse", "HEAD"])).trim()).toBe(base);
      expect((await git(checkout, ["branch", "--show-current"])).trim()).toBe("feature/acme");
      expect(await readFile(join(checkout, "note.txt"), "utf8")).toBe("owner's uncommitted edit\n");
      expect(await git(checkout, ["status", "--porcelain"])).toBe(initialStatus);
      await shutdown();
      await expect(fetch(`${url}${runPath}`)).rejects.toThrow();
    } finally {
      await close?.();
      await proxy?.stop();
      await rm(dir, { recursive: true, force: true });
    }
  }, 45_000);

  it("starts a scheduled run without GitHub and records its comment stage locally", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sf-local-cron-"));
    const checkout = join(dir, "checkout");
    const state = join(dir, "state");
    const binary = process.env.FACTORY_NET_BIN;
    const proxy = binary ? undefined : await testGitProxy(join(state, "local-checkout.git"));
    let clock = Date.parse("2026-12-21T05:59:30Z");
    let close: (() => Promise<void>) | undefined;
    try {
      await mkdir(join(checkout, ".factory", "runners"), { recursive: true });
      await mkdir(join(checkout, ".factory", "workflows"));
      await writeFile(join(checkout, ".factory", "factory.yaml"), DEDUPED);
      await writeFile(join(checkout, ".factory", "runners", "default.yaml"), RUNNER);
      await writeFile(join(checkout, ".factory", "workflows", "nightly.yaml"), SCHEDULED);
      await git(checkout, ["init", "-b", "main"]);
      await git(checkout, ["add", "."]);
      await git(checkout, [
        "-c",
        "user.name=Acme",
        "-c",
        "user.email=acme@example.test",
        "commit",
        "-m",
        "Factory",
      ]);
      const warnings: string[] = [];
      const started = await startUp(
        { ...localArgs(), stateDir: state },
        {
          cwd: checkout,
          serve: serveNode,
          openStore: (path) => openSqlite(sqlite.open, path),
          out: () => {},
          err: (warning) => warnings.push(warning),
          stop: new Promise(() => {}),
          agents: {
            env: { PATH: process.env.PATH, FACTORY_NET_BIN: binary },
            ...(proxy && { gitProxy: proxy.proxy }),
            now: () => clock,
            pollMs: 25,
          },
        },
      );
      if (!started.ok) throw new Error(started.message);
      const { url, agents } = started.started;
      close = started.started.close;
      const runs = async () =>
        (await (await fetch(`${url}${API_ROUTES.runs}`)).json()) as RunsResponse;
      await agents?.pollOnce(); // a new schedule starts counting now
      expect(await runs()).toEqual([]);
      clock = Date.parse("2026-12-21T06:00:30Z");
      await agents?.pollOnce(); // 06:00 is due
      const [scheduled] = await runs();
      if (!scheduled) throw new Error(`expected a scheduled run; warnings: ${warnings}`);
      const runPath = API_ROUTES.run.replace(":id", scheduled.id);
      let detail = (await (await fetch(`${url}${runPath}`)).json()) as RunDetailResponse;
      for (let i = 0; i < 200 && detail.run.status !== "succeeded"; i++) {
        await new Promise((done) => setTimeout(done, 25));
        detail = (await (await fetch(`${url}${runPath}`)).json()) as RunDetailResponse;
      }
      expect({ status: detail.run.status, warnings }).toMatchObject({ status: "succeeded" });
      // An agent stage needs a repository; the schedule names none, so it is this checkout's.
      expect(detail.workItem?.repo).toBe(LOCAL_REPO);
      expect(detail.events).toContainEqual(
        expect.objectContaining({
          type: "effect.succeeded",
          payload: expect.objectContaining({
            effect: "github.comment",
            result: { local: true },
          }),
        }),
      );
      clock = Date.parse("2026-12-22T06:00:30Z");
      await agents?.pollOnce(); // the next day's due time has the same dedupe key
      expect((await runs()).map((run) => run.id)).toEqual([scheduled.id]);
    } finally {
      await close?.();
      await proxy?.stop();
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
