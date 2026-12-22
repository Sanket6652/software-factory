import type { FactoryEvent, MeResponse } from "@agentrail/contracts";
import { API_ROUTES } from "@agentrail/contracts";
import { beforeEach, describe, expect, it } from "vitest";
import { REFUSAL_TEXT } from "../src/data/actions.ts";
import { NOT_AVAILABLE, type RunAction } from "../src/data/client.ts";
import { createDemoBackend } from "../src/data/demo/backend.ts";
import { BLOB_HASH, BLOB_TEXT } from "../src/data/demo/blobs.ts";
import {
  AGENT_CAPABILITIES,
  connectHostedWorkspace,
  connectHttpClient,
  createHttpClient,
  ROUTES,
  V0_CAPABILITIES,
} from "../src/data/http-client.ts";
import { selectClient } from "../src/data/select.ts";
import type { Backoff } from "../src/data/sse.ts";
import { decisionInput } from "../src/model/decisions.ts";
import type { RunEvent } from "../src/model/events.ts";
import {
  exampleDetail,
  exampleEvents,
  exampleInbox,
  exampleLedger,
  exampleRuns,
  VERIFY_ID,
  verifyDetail,
  verifyRun,
} from "./contract-fixtures.ts";
import { FakeEventSource, type FakeState, fakeFetch, manualTimers } from "./fake-server.ts";

const ME: MeResponse = { kind: "user", id: "alice", displayName: "Alice Chen" };
const BACKOFF: Backoff = { initialMs: 100, maxMs: 1600, random: () => 0.5 };

function state(): FakeState {
  const detail = exampleDetail();
  return {
    health: { ok: true, version: "0.1.0-test", mode: "local" },
    me: ME,
    runs: [verifyRun, ...exampleRuns],
    details: new Map([
      [VERIFY_ID, verifyDetail],
      [detail.run.id, detail],
    ]),
    inbox: exampleInbox,
    ledger: exampleLedger,
    events: exampleEvents,
  };
}

/** A server that runs agents: the demo backend's runs, seen by Avery (an eligible approver). */
const AVERY: MeResponse = { kind: "user", id: "u_avery", displayName: "Avery Lin" };
function agentState(me: MeResponse = AVERY): FakeState {
  return { ...state(), me, agent: createDemoBackend({ now: () => Date.UTC(2026, 10, 24, 15) }) };
}

/** A client on an agent-run server, with predictable Idempotency-Keys (key-1, key-2, …). */
function agentClient(s = agentState(), opts: Parameters<typeof fakeFetch>[1] = {}) {
  const server = fakeFetch(s, opts);
  let n = 0;
  const c = createHttpClient({
    fetch: server.fetch,
    EventSource: FakeEventSource,
    me: s.me,
    capabilities: AGENT_CAPABILITIES,
    newKey: () => `key-${++n}`,
  });
  const agent = s.agent;
  if (!agent) throw new Error("agentClient needs an agent server");
  return { c, server, agent };
}

const runEvent = (e: FactoryEvent, seq: number, node = "coord-a"): FactoryEvent =>
  ({ ...e, id: `${node}:${seq}`, node, seq }) as FactoryEvent;

const statusEvent = exampleEvents.find((e) => e.type === "run.status_changed") as FactoryEvent;

function client(s = state()) {
  const server = fakeFetch(s);
  const clock = manualTimers();
  const c = createHttpClient({
    fetch: server.fetch,
    EventSource: FakeEventSource,
    me: s.me,
    timers: clock.timers,
    backoff: BACKOFF,
  });
  return { c, server, clock };
}

beforeEach(() => FakeEventSource.reset());

describe("routes", () => {
  it("are exactly the contract's API_ROUTES", () => {
    expect(ROUTES).toEqual(API_ROUTES);
  });

  it("every API v0 route is used by some client call", async () => {
    const s = agentState({ ...AVERY, mode: "team" });
    const server = fakeFetch(s);
    const r = await connectHttpClient({ fetch: server.fetch, EventSource: FakeEventSource });
    if (!r.ok) throw new Error(r.error);
    const c = r.client;
    await c.listRuns();
    await c.getRun(VERIFY_ID);
    await c.listInbox();
    await c.listLedger();
    await c.act(VERIFY_ID, { kind: "rerun_gate" });
    await c.listWorkItems();
    await c.estimate({ title: "Add SSO login" });
    await c.listWorkflows();
    await c.getBlob(BLOB_HASH.planWebhookV2);
    await c.getDirectory();
    await c.listNodes();
    expect(await c.mintNodeToken?.({ role: "replica", pools: ["test"] })).toEqual({
      ok: true,
      value: { token: "test-token-minted" },
    });
    expect(await c.forgetNode?.("test")).toEqual({ ok: true, value: undefined });
    await c.listConnections();
    await c.connect({ server: "issues", scope: "own", flow: "device" }, () => {});
    await c.pushKey();
    await c.registerPush({
      endpoint: "https://push.example/test",
      keys: { p256dh: "test", auth: "test" },
    });
    await c.unregisterPush("test");
    await c.searchContext({});
    await c.getContextRecord("test");
    await c.getTeamPolicy();
    await c.listBudgets();
    await c.listPreviews(VERIFY_ID);
    await c.listFindingsReports();
    await c.configStudio?.tree();
    await c.configStudio?.readFile("factory.yaml");
    await c.configStudio?.validate({ files: [] });
    await c.configStudio?.testFilter({ source: "github.issue", payload: {} });
    await c.configStudio?.apply({ files: [] });
    await c.benchmarks?.list();
    await c.benchmarks?.get("core");
    await c.benchmarks?.run("core");
    await c.benchmarks?.addCase("core", { title: "t", expectedGates: { tests: "pass" } });
    await c.resources?.get();
    await c.resources?.prune({ dryRun: true });
    await c.listQuickCommands?.();
    const stopSession = c.watchSession(VERIFY_ID, { onEvent: () => {} });
    const off1 = c.subscribe(() => {});
    const off2 = c.subscribeRun(VERIFY_ID, () => {});
    const used = new Set(server.hits.map((h) => h.route));
    for (const es of FakeEventSource.instances) {
      const path = new URL(es.url, "http://x").pathname;
      if (path === API_ROUTES.runSession.replace(":id", VERIFY_ID)) used.add("runSession");
      if (path === API_ROUTES.events) used.add("events");
      if (path === API_ROUTES.runEvents.replace(":id", VERIFY_ID)) used.add("runEvents");
    }
    // The owner CLI issues sessions and opens the browser's login page.
    const cliRoutes = ["login", "loginCode", "factoryMcpSessions", "factoryMcpSessionRevoke"];
    expect([...used, ...cliRoutes].sort()).toEqual(Object.keys(API_ROUTES).sort());
    stopSession();
    off1();
    off2();
  });
});

describe("connecting", () => {
  it("asks /health and /me and reports the server version", async () => {
    const server = fakeFetch(state());
    const r = await connectHttpClient({ fetch: server.fetch, EventSource: FakeEventSource });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.health.version).toBe("0.1.0-test");
    expect(r.client.source).toBe("api");
    expect(r.client.me()).toMatchObject({ id: "alice", name: "Alice Chen", kind: "user" });
    // /health and /me first; then it asks which server this is (see "capabilities")
    expect(server.hits.slice(0, 2).map((h) => h.path)).toEqual([API_ROUTES.health, API_ROUTES.me]);
  });

  it("fails without throwing when the server errors", async () => {
    const server = fakeFetch(state(), { fail: 503 });
    const r = await connectHttpClient({ fetch: server.fetch, EventSource: FakeEventSource });
    expect(r).toEqual({ ok: false, error: "server unavailable" });
  });

  it("gives up on a server that never answers", async () => {
    const server = fakeFetch(state(), { hang: true });
    const clock = manualTimers();
    const pending = connectHttpClient({
      fetch: server.fetch,
      EventSource: FakeEventSource,
      timers: clock.timers,
      timeoutMs: 1000,
    });
    clock.advance(1000);
    const r = await pending;
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/No answer from \/api\/v0\/health in 1000 ms/);
  });

  it("refuses a body that isn't API v0's health", async () => {
    const s = state();
    const server = fakeFetch({ ...s, health: { hello: "world" } as never });
    const r = await connectHttpClient({ fetch: server.fetch, EventSource: FakeEventSource });
    expect(r.ok).toBe(false);
  });
});

describe("client selection", () => {
  it("uses fixtures when ?data=fixtures is set, without asking the server", async () => {
    const server = fakeFetch(state());
    const r = await selectClient({
      search: "?data=fixtures",
      fetch: server.fetch,
      EventSource: FakeEventSource,
    });
    expect(r.source).toBe("fixtures");
    expect(server.hits).toEqual([]);
  });

  it("uses the API when /health answers", async () => {
    const server = fakeFetch(state());
    const r = await selectClient({ search: "", fetch: server.fetch, EventSource: FakeEventSource });
    expect(r.source).toBe("api");
    if (r.source === "api") expect(r.version).toBe("0.1.0-test");
  });

  it("falls back to fixtures, with the reason, when nothing answers", async () => {
    const server = fakeFetch(state(), { fail: 502 });
    const r = await selectClient({
      search: "?tab=gates",
      fetch: server.fetch,
      EventSource: FakeEventSource,
    });
    expect(r).toEqual({
      source: "fixtures",
      reason: "no factory server answered: server unavailable",
    });
  });

  it("falls back when fetch itself throws (connection refused)", async () => {
    const r = await selectClient({
      search: "",
      fetch: () => Promise.reject(new TypeError("Failed to fetch")),
      EventSource: FakeEventSource,
    });
    expect(r).toEqual({
      source: "fixtures",
      reason: "no factory server answered: Failed to fetch",
    });
  });
});

describe("reads", () => {
  it("lists runs as UI summaries, newest first as the server sent them", async () => {
    const { c } = client();
    const runs = await c.listRuns();
    expect(runs.map((r) => r.id)).toEqual([VERIFY_ID, "r_8f2c", "r_c5v9"]);
    expect(runs[0]).toMatchObject({ verifyOnly: true, state: "succeeded" });
    expect(runs[1]).toMatchObject({ risk: "low", autonomy: "shadow", requesterId: "bob" });
  });

  it("learns people from what the server names", async () => {
    const { c } = client();
    expect((await c.listPeople()).map((p) => p.id)).toEqual(["alice"]);
    await c.listRuns();
    const ids = (await c.listPeople()).map((p) => p.id);
    expect(ids).toEqual(expect.arrayContaining(["alice", "bob", "carol", "acme-factory-bot"]));
    const bot = (await c.listPeople()).find((p) => p.id === "acme-factory-bot");
    expect(bot?.kind).toBe("agent");
  });

  it("gets a run's detail, and null for an unknown run (404)", async () => {
    const { c } = client();
    const run = await c.getRun(VERIFY_ID);
    expect(run?.verifyOnly).toBe(true);
    expect(run?.evidence.map((e) => e.gate)).toEqual(["required_checks", "tests", "ai_review"]);
    expect(await c.getRun("r_nope")).toBeNull();
  });

  it("throws a readable error for other failures, so screens can show it", async () => {
    const s = state();
    const server = fakeFetch(s, { fail: 500 });
    const c = createHttpClient({ fetch: server.fetch, EventSource: FakeEventSource, me: ME });
    await expect(c.listRuns()).rejects.toThrow("server unavailable");
    await expect(c.getRun(VERIFY_ID)).rejects.toThrow("server unavailable");
  });

  it("maps the Inbox's gate asks into their own sections", async () => {
    const { c } = client();
    const items = await c.listInbox();
    const sections = new Set(items.map((i) => i.section));
    expect(sections).toEqual(
      new Set(["approvals", "stale", "questions", "blocked", "overrides", "inconclusive"]),
    );
    expect(items.find((i) => i.section === "inconclusive")?.gate).toBeDefined();
  });
});

describe("actions", () => {
  it("re-runs a gate with POST runs/:id/actions", async () => {
    const { c, server } = client();
    expect(await c.act(VERIFY_ID, { kind: "rerun_gate", gate: "tests" })).toEqual({
      ok: true,
      value: undefined,
    });
    expect(server.actions).toEqual([
      { runId: VERIFY_ID, body: { kind: "rerun_gate", gate: "tests" } },
    ]);
    const hit = server.hits.at(-1);
    expect(hit?.method).toBe("POST");
  });

  it("reports the server's error text", async () => {
    const { c } = client();
    expect(await c.act("r_nope", { kind: "rerun_gate" })).toEqual({
      ok: false,
      error: "no run r_nope",
    });
  });

  it("answers 'not available yet' for everything API v0 doesn't have, without a request", async () => {
    const { c, server } = client();
    const before = server.hits.length;
    expect(await c.decide({ runId: VERIFY_ID, decision: "approve", artifactHash: "x" })).toEqual({
      ok: false,
      error: NOT_AVAILABLE,
    });
    expect(await c.bulkApprove([])).toEqual({ ok: false, error: NOT_AVAILABLE });
    for (const action of [
      { kind: "cancel" },
      { kind: "retry" },
      { kind: "pause" },
      { kind: "waive", gate: "tests", reason: "because I said so" },
    ] as const)
      expect(await c.act(VERIFY_ID, action)).toEqual({ ok: false, error: NOT_AVAILABLE });
    expect(server.hits.length).toBe(before);
    expect(c.capabilities).toMatchObject({
      decide: false,
      bulkApprove: false,
      ledger: true,
      catalog: false,
    });
    expect([...c.capabilities.actions]).toEqual(["rerun_gate"]);
  });
});

describe("capabilities", () => {
  it("a verify-only server gets the Milestone 1a capabilities", async () => {
    const server = fakeFetch(state());
    const r = await connectHttpClient({ fetch: server.fetch, EventSource: FakeEventSource });
    if (!r.ok) throw new Error(r.error);
    expect(r.client.capabilities).toEqual(V0_CAPABILITIES);
    expect(
      server.hits
        .slice(2)
        .map((h) => h.route)
        .sort(),
    ).toEqual(["workItems", "workflows"]);
  });

  it("a server that lists work items takes decisions and every action kind the API has", async () => {
    const server = fakeFetch(agentState());
    const r = await connectHttpClient({ fetch: server.fetch, EventSource: FakeEventSource });
    if (!r.ok) throw new Error(r.error);
    const caps = r.client.capabilities;
    expect(caps).toMatchObject({
      decide: true,
      workItems: true,
      workflows: true,
      blobs: true,
      ledger: true,
      bulkApprove: false,
      catalog: false,
    });
    expect([...caps.actions].sort()).toEqual(
      [
        "answer",
        "cancel",
        "guide",
        "rerun_gate",
        "resolve_gate",
        "retry",
        "revert",
        "waive",
      ].sort(),
    );
  });

  it("a server that errors on the probes is treated as verify-only", async () => {
    const s = state();
    const inner = fakeFetch(s);
    const r = await connectHttpClient({
      fetch: (input, init) =>
        input.endsWith("/work-items") || input.endsWith("/workflows")
          ? Promise.reject(new TypeError("Failed to fetch"))
          : inner.fetch(input, init),
      EventSource: FakeEventSource,
    });
    expect(r.ok && r.client.capabilities).toEqual(V0_CAPABILITIES);
  });
});

describe("agent runs: reads", () => {
  it("lists agent runs and reads one with its approvals, artifacts, question and estimate", async () => {
    const { c } = agentClient();
    const runs = await c.listRuns();
    expect(runs.filter((r) => r.id.startsWith("r_a")).length).toBe(18);
    const plan = await c.getRun("r_a02");
    expect(plan?.approvalViews?.at(-1)).toMatchObject({
      status: "open",
      viewer: { canDecide: true },
    });
    expect(plan?.artifactViews?.map((a) => a.type)).toEqual([
      "factory/triage",
      "text/spec",
      "text/spec",
    ]);
    expect(plan?.estimate?.usd.expected).toBeGreaterThan(0);
    expect((await c.getRun("r_a06"))?.question?.questionId).toBe("q_a06_1");
    expect((await c.getRun("r_a05"))?.readiness?.headline).toMatch(/^Ready for review: 7 of 7/);
    // Approvers and the asked owner are learned as people, for names on the screens
    expect((await c.listPeople()).map((p) => p.id)).toEqual(
      expect.arrayContaining(["u_avery", "u_priya", "u_marco", "a_factory"]),
    );
  });

  it("puts approvals and questions in the Inbox with their bindings", async () => {
    const { c, agent } = agentClient();
    const items = await c.listInbox();
    const review = items.find((i) => i.runId === "r_a05");
    expect(review).toMatchObject({ section: "approvals", approval: { plan: false } });
    expect(review?.approval?.bindsTo).toEqual(
      agent.detail("r_a05", AVERY)?.approvals?.at(-1)?.bindsTo,
    );
    expect(items.find((i) => i.runId === "r_a06")).toMatchObject({
      section: "questions",
      question: { questionId: "q_a06_1" },
    });
  });

  it("says why the viewer can't decide, from the server", async () => {
    const marco: MeResponse = { kind: "user", id: "u_marco", displayName: "Marco Rossi" };
    const { c } = agentClient(agentState(marco));
    const run = await c.getRun("r_a05");
    expect(run?.approvalViews?.at(-1)?.viewer).toEqual({
      canDecide: false,
      canWithdraw: true,
      refusal: "separation_of_duties",
    });
    const row = (await c.listInbox()).find((i) => i.runId === "r_a05");
    expect(row?.actions?.find((a) => a.id === "approve")?.disabledReason).toBe(
      REFUSAL_TEXT.separation_of_duties,
    );
  });
});

describe("agent runs: decisions", () => {
  const approvalOf = async (c: ReturnType<typeof agentClient>["c"], runId: string) => {
    const a = (await c.getRun(runId))?.approvalViews?.at(-1);
    if (!a) throw new Error("no approval");
    return a;
  };

  it("sends the approval id and the bindings the person was shown, with an Idempotency-Key", async () => {
    const { c, server, agent } = agentClient();
    const a = await approvalOf(c, "r_a05");
    const r = await c.decide({
      runId: "r_a05",
      decision: "approve",
      artifactHash: a.bindsTo[0]?.hash ?? "",
      approvalId: a.approvalId,
      bindsTo: a.bindsTo,
    });
    expect(r).toEqual({ ok: true, value: undefined });
    const hit = server.hits.at(-1);
    expect(hit).toMatchObject({ method: "POST", route: "runActions" });
    expect(hit?.body).toEqual({
      kind: "decide",
      approvalId: a.approvalId,
      decision: "approve",
      bindsTo: a.bindsTo,
    });
    expect(hit?.headers["idempotency-key"]).toBe("key-1");
    expect(agent.detail("r_a05", AVERY)?.run.status).toBe("approved");
  });

  it("sends requester withdrawal as a rejection bound to the open approval", async () => {
    const { c, server } = agentClient();
    const runId = "r_a17";
    const a = await approvalOf(c, runId);
    expect(a.viewer.canWithdraw).toBe(true);
    const comment = "Rollout postponed until next week";
    expect(await c.decide(decisionInput(runId, a, { decision: "reject", comment }))).toMatchObject({
      ok: true,
    });
    expect(server.hits.at(-1)?.body).toEqual({
      kind: "decide",
      approvalId: a.approvalId,
      bindsTo: a.bindsTo,
      decision: "reject",
      comment,
    });
    expect((await c.getRun(runId))?.state).toBe("rejected");
  });

  it("sends the comment and the plan's line comments when asking for changes", async () => {
    const { c, server } = agentClient();
    const a = await approvalOf(c, "r_a02");
    const comments = [
      { line: 14, quote: "5. After the last attempt", text: "Name the columns." },
      { text: "   " },
    ];
    const r = await c.decide({
      runId: "r_a02",
      decision: "request_changes",
      artifactHash: a.bindsTo[0]?.hash ?? "",
      approvalId: a.approvalId,
      bindsTo: a.bindsTo,
      reason: "  Nearly there.  ",
      comments,
    });
    expect(r.ok).toBe(true);
    expect(server.hits.at(-1)?.body).toEqual({
      kind: "decide",
      approvalId: a.approvalId,
      decision: "request_changes",
      bindsTo: a.bindsTo,
      comment: "Nearly there.",
      comments: [comments[0]],
    });
  });

  it("never sends a decision without the approval and bindings that were shown", async () => {
    const { c, server } = agentClient();
    const before = server.hits.length;
    const r = await c.decide({ runId: "r_a05", decision: "approve", artifactHash: "sha256:x" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/Reload the run/);
    expect(server.hits.length).toBe(before);
  });

  it("surfaces every refusal as its code and a readable message", async () => {
    const { c, agent } = agentClient();
    const a = await approvalOf(c, "r_a02");
    const first = (await c.getRun("r_a02"))?.approvalViews?.[0];
    const base = { runId: "r_a02", artifactHash: "", approvalId: a.approvalId, bindsTo: a.bindsTo };
    // The plan changed since it was loaded: the bindings sent are the old version's
    expect(await c.decide({ ...base, decision: "approve", bindsTo: first?.bindsTo ?? [] })).toEqual(
      { ok: false, code: "stale_binding", error: REFUSAL_TEXT.stale_binding },
    );
    expect(await c.decide({ ...base, decision: "reject", reason: "no" })).toEqual({
      ok: false,
      code: "reason_required",
      error: REFUSAL_TEXT.reason_required,
    });
    expect(await c.decide({ ...base, decision: "approve" })).toEqual({
      ok: true,
      value: undefined,
    });
    expect(await c.decide({ ...base, decision: "approve" })).toEqual({
      ok: false,
      code: "already_decided",
      error: REFUSAL_TEXT.already_decided,
    });
    expect(agent.detail("r_a02", AVERY)?.run.status).toBe("running");

    for (const [who, code] of [
      ["u_marco", "separation_of_duties"],
      ["u_jun", "not_eligible"],
    ] as const) {
      const other = agentClient(agentState({ kind: "user", id: who }));
      const view = await approvalOf(other.c, "r_a05");
      const r = await other.c.decide({
        runId: "r_a05",
        decision: "approve",
        artifactHash: "",
        approvalId: view.approvalId,
        bindsTo: view.bindsTo,
      });
      expect(r).toEqual({ ok: false, code, error: REFUSAL_TEXT[code] });
    }
    const r = await c.act("r_a08", { kind: "retry" });
    expect(r).toMatchObject({ ok: false, code: "not_applicable" });
    if (!r.ok)
      expect(r.error).toBe(
        `${REFUSAL_TEXT.not_applicable} (Only a blocked run can be tried again)`,
      );
  });

  it("retries a dropped request once with the same key, so the decision lands once", async () => {
    const { c, server, agent } = agentClient(agentState(), { dropActions: 1 });
    const a = await approvalOf(c, "r_a05");
    const r = await c.decide({
      runId: "r_a05",
      decision: "approve",
      artifactHash: "",
      approvalId: a.approvalId,
      bindsTo: a.bindsTo,
    });
    // The first request reached the server and the answer was lost; the retry gets the same answer
    expect(r).toEqual({ ok: true, value: undefined });
    const posts = server.hits.filter((h) => h.route === "runActions");
    expect(posts.map((h) => h.headers["idempotency-key"])).toEqual(["key-1", "key-1"]);
    expect(agent.detail("r_a05", AVERY)?.approvals?.at(-1)?.decisions.length).toBe(1);
  });

  it("gives up after the one retry when the connection stays down", async () => {
    const { c, server } = agentClient(agentState(), { dropActions: 2 });
    const r = await c.act("r_a07", { kind: "retry" });
    expect(r).toEqual({ ok: false, error: "Failed to fetch" });
    expect(server.hits.filter((h) => h.route === "runActions").length).toBe(2);
  });
});

describe("agent runs: every action kind", () => {
  const cases: { run: string; action: RunAction; body: unknown }[] = [
    {
      run: "r_a06",
      action: { kind: "answer", questionId: "q_a06_1", text: "No, only active ones" },
      body: { kind: "answer", questionId: "q_a06_1", text: "No, only active ones" },
    },
    {
      run: "r_a07",
      action: { kind: "guide", text: "Do src/billing only." },
      body: { kind: "guide", message: "Do src/billing only." },
    },
    { run: "r_a07", action: { kind: "retry" }, body: { kind: "retry" } },
    {
      run: "r_a03",
      action: { kind: "cancel", reason: "Not needed any more" },
      body: { kind: "cancel", reason: "Not needed any more" },
    },
    { run: "r_a03", action: { kind: "cancel" }, body: { kind: "cancel" } },
    {
      run: "r_a05",
      action: { kind: "rerun_gate", gate: "tests" },
      body: { kind: "rerun_gate", gate: "tests" },
    },
    {
      run: "r_a08",
      action: { kind: "revert", reason: "It broke the install docs." },
      body: { kind: "revert", reason: "It broke the install docs." },
    },
  ];

  it("posts each as the contract's RunActionRequest, each with its own key", async () => {
    for (const k of cases) {
      const { c, server } = agentClient();
      expect(await c.act(k.run, k.action)).toEqual({ ok: true, value: undefined });
      expect(server.hits.at(-1)).toMatchObject({
        method: "POST",
        route: "runActions",
        body: k.body,
      });
    }
    const { c, server } = agentClient();
    await c.act("r_a07", { kind: "guide", text: "Do src/billing only." });
    await c.act("r_a03", { kind: "cancel" });
    expect(server.hits.map((h) => h.headers["idempotency-key"])).toEqual(["key-1", "key-2"]);
  });

  it("waives and settles a gate on the version the person saw", async () => {
    const { c, server, agent } = agentClient();
    const card = agent.peek("r_a05")?.evidence[0];
    const soft = card?.gates.find((g) => g.name === "fail_to_pass");
    const judge = card?.gates.find((g) => g.name === "ai_review");
    if (!soft || !judge) throw new Error("no gates");
    soft.result = "fail";
    judge.result = "inconclusive";
    const artifactHash = soft.artifactHash;
    const reason = "The file is new, so nothing fails on base.";
    expect(
      await c.act("r_a05", { kind: "waive", gate: "fail_to_pass", reason, artifactHash }),
    ).toEqual({
      ok: true,
      value: undefined,
    });
    expect(server.hits.at(-1)?.body).toEqual({
      kind: "waive_gate",
      gate: "fail_to_pass",
      artifactHash,
      reason,
    });
    const settle = {
      kind: "resolve_gate",
      gate: "ai_review",
      artifactHash,
      pass: true,
      reason,
    } as const;
    expect((await c.act("r_a05", settle)).ok).toBe(true);
    expect(server.hits.at(-1)?.body).toEqual(settle);
    const run = await c.getRun("r_a05");
    expect(run?.evidence.find((e) => e.gate === "fail_to_pass")?.result).toBe("waived");
    // A waiver on a version that is no longer current is refused
    const stale = await c.act("r_a05", {
      kind: "waive",
      gate: "tests",
      reason,
      artifactHash: `sha256:${"1".repeat(64)}`,
    });
    expect(stale).toMatchObject({ ok: false, code: "stale_binding" });
  });

  it("sends nothing when what the person saw isn't known", async () => {
    const { c, server } = agentClient();
    expect((await c.act("r_a06", { kind: "answer", text: "No" })).ok).toBe(false);
    expect(
      (await c.act("r_a05", { kind: "waive", gate: "tests", reason: "long enough reason" })).ok,
    ).toBe(false);
    expect(server.hits.length).toBe(0);
  });

  it("says so when the server has no such action (demo-only actions, or a 501)", async () => {
    const { c, server } = agentClient();
    expect(await c.act("r_a03", { kind: "pause" })).toEqual({
      ok: false,
      error: 'The factory server has no "pause" action yet',
    });
    expect(server.hits.length).toBe(0);
    // A verify-only run on the same server: its handler knows only rerun_gate
    expect(await c.act(VERIFY_ID, { kind: "retry" })).toEqual({ ok: false, error: NOT_AVAILABLE });
    expect(server.hits.at(-1)?.route).toBe("runActions");
  });
});

describe("blobs", () => {
  it("fetches a plan by hash, with its media type, once", async () => {
    const { c, server } = agentClient();
    const r = await c.getBlob(BLOB_HASH.planWebhookV2);
    expect(r).toEqual({
      ok: true,
      value: {
        hash: BLOB_HASH.planWebhookV2,
        mediaType: "text/markdown",
        text: BLOB_TEXT.planWebhookV2.text,
      },
    });
    expect(server.hits.at(-1)?.path).toBe(
      `/api/v0/blobs/${encodeURIComponent(BLOB_HASH.planWebhookV2)}`,
    );
    await c.getBlob(BLOB_HASH.planWebhookV2);
    expect(server.hits.length).toBe(1);
    const triage = await c.getBlob(BLOB_HASH.triageCsv);
    expect(triage.ok && JSON.parse(triage.value.text).class).toBe("bugfix");
    const transcript = await c.getBlob(BLOB_HASH.transcriptInvite);
    expect(transcript.ok && transcript.value.mediaType).toBe("application/x-ndjson");
  });

  it("says a blob isn't stored (404), and never asks a verify-only server", async () => {
    const { c } = agentClient();
    const r = await c.getBlob(`sha256:${"0".repeat(64)}`);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/isn't stored/);
    const v0 = client();
    expect(await v0.c.getBlob(BLOB_HASH.planWebhookV2)).toEqual({
      ok: false,
      error: NOT_AVAILABLE,
    });
    expect(v0.server.hits.length).toBe(0);
  });
});

it("pins hosted snapshots, writes and reconnecting streams to the tab's workspace", async () => {
  const s = agentState();
  const server = fakeFetch(s);
  const clock = manualTimers();
  const headers: Headers[] = [];
  const connected = await connectHostedWorkspace("workspace-a", {
    fetch: (input, init) => {
      headers.push(new Headers(init?.headers));
      return server.fetch(input, init);
    },
    EventSource: FakeEventSource,
    timers: clock.timers,
    backoff: BACKOFF,
  });
  if (!connected.ok) throw Error(connected.error);
  const c = connected.client;
  await c.listRuns();
  await c.estimate({ title: "Draft" });
  await c.createWorkItem({ title: "Draft" });
  expect(headers.length).toBeGreaterThanOrEqual(5);
  for (const h of headers) expect(h.get("x-factory-workspace")).toBe("workspace-a");
  expect(headers.at(-1)?.get("idempotency-key")).toBeTruthy();
  expect(headers.at(-1)?.get("content-type")).toBe("application/json");
  const off = c.subscribe(() => {});
  const source = FakeEventSource.latest();
  source.open();
  source.send(runEvent(statusEvent, 42));
  source.dropForGood();
  clock.advance(100);
  expect(FakeEventSource.latest().lastEventIdParam).toBe("coord-a:42");
  const offRun = c.subscribeRun(VERIFY_ID, () => {});
  const offSession = c.watchSession(VERIFY_ID, { onEvent: () => {} });
  expect(FakeEventSource.instances).toHaveLength(4);
  for (const { url } of FakeEventSource.instances)
    expect(new URL(url, "http://localhost").searchParams.get("expectedWorkspace")).toBe(
      "workspace-a",
    );
  offSession();
  offRun();
  off();
  c.close();
});

it("keeps the draft and workspace binding when a second tab switches away and back", async () => {
  const server = fakeFetch(agentState());
  let selected = "first";
  const clock = manualTimers();
  const connect = (id: string) =>
    connectHostedWorkspace(id, {
      fetch: (input, init) =>
        new Headers(init?.headers).get("x-factory-workspace") === selected
          ? server.fetch(input, init)
          : Promise.resolve(
              Response.json(
                { ok: false, code: "workspace_changed", error: "Switch back before retrying." },
                { status: 409 },
              ),
            ),
      EventSource: FakeEventSource,
      timers: clock.timers,
      backoff: BACKOFF,
    });
  const a = await connect(selected);
  if (!a.ok) throw Error(a.error);
  const draft = { title: "Unsaved request", body: "Keep these details." };
  expect((await a.client.estimate(draft)).ok).toBe(true);
  const stopA = a.client.subscribe(() => {});
  const original = FakeEventSource.latest();
  selected = "second";
  const b = await connect(selected);
  if (!b.ok) throw Error(b.error);
  const stopB = b.client.subscribe(() => {});
  expect(FakeEventSource.latest().url).toContain("expectedWorkspace=second");
  original.dropForGood();
  clock.advance(100);
  expect(FakeEventSource.latest().url).toBe(original.url);
  expect(await a.client.createWorkItem(draft)).toEqual({
    ok: false,
    error: "Switch back before retrying.",
  });
  // A per-request refusal keeps the form mounted, unlike a lost session.
  expect(a.client.refusal()).toBeUndefined();
  expect(server.hits.some((h) => h.route === "workItems" && h.method === "POST")).toBe(false);
  selected = "first";
  expect((await a.client.createWorkItem(draft)).ok).toBe(true);
  expect(server.hits.at(-1)?.body).toEqual({
    title: "Unsaved request",
    body: "Keep these details.",
  });
  stopA();
  stopB();
  a.client.close();
  b.client.close();
});

describe("work items, the estimate and workflows", () => {
  it("reuses a key for a dropped submission, and issues a fresh key for a new click", async () => {
    const server = fakeFetch(agentState());
    let key = 0;
    const c = createHttpClient({
      fetch: async (input, init) => {
        const result = await server.fetch(input, init);
        if (server.hits.length === 1) throw new TypeError("Connection dropped");
        return result;
      },
      EventSource: FakeEventSource,
      me: AVERY,
      capabilities: AGENT_CAPABILITIES,
      newKey: () => `submission-${++key}`,
    });
    const req = { title: "A separate task" };
    expect((await c.createWorkItem(req)).ok).toBe(true);
    expect((await c.createWorkItem(req)).ok).toBe(true);
    expect(server.hits.map((h) => h.headers["idempotency-key"])).toEqual([
      "submission-1",
      "submission-1",
      "submission-2",
    ]);
    expect((await c.createWorkItem({ title: " " })).ok).toBe(false);
    expect(server.hits).toHaveLength(4);
  });
  it("retries a lost response body with the original key and serialized draft", async () => {
    const server = fakeFetch(agentState());
    const draft = { title: "Initial task" };
    const c = createHttpClient({
      fetch: async (input, init) => {
        const result = await server.fetch(input, init);
        if (server.hits.length === 1) {
          draft.title = "Another task";
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new TypeError("Connection dropped"));
              },
            }),
            { status: 202 },
          );
        }
        return result;
      },
      EventSource: FakeEventSource,
      me: AVERY,
      capabilities: AGENT_CAPABILITIES,
    });
    expect((await c.createWorkItem(draft)).ok).toBe(true);
    expect(server.hits).toHaveLength(2);
    expect(server.hits[0]).toEqual(server.hits[1]);
  });

  it("lists work items with their runs", async () => {
    const { c } = agentClient();
    const rows = await c.listWorkItems();
    expect(rows.length).toBe(18);
    expect(rows[0]).toMatchObject({ workItem: { id: "w_a01" }, runIds: ["r_a01"] });
  });

  it("asks for the estimate before anything starts, then creates the work item", async () => {
    const { c, server, agent } = agentClient();
    const request = { title: "Add SSO login", body: "With Okta.", repo: "acme/web" };
    const estimate = await c.estimate(request);
    expect(estimate.ok && estimate.value.basis).toMatchObject({
      kind: "history",
      class: "feature",
    });
    expect(server.hits.at(-1)).toMatchObject({ method: "POST", route: "estimate", body: request });
    expect(agent.workItems().length).toBe(18);
    const made = await c.createWorkItem(request);
    expect(made).toEqual({
      ok: true,
      value: { workItemId: "w_n01", runId: "r_n01", duplicate: false },
    });
    expect(server.hits.at(-1)).toMatchObject({ method: "POST", route: "workItems", body: request });
    expect(await c.createWorkItem(request)).toMatchObject({
      value: { runId: "r_n01", duplicate: true },
    });
    expect((await c.getRun("r_n01"))?.state).toBe("queued");
  });

  it("reports the server's error for a request it rejects", async () => {
    const { c } = agentClient();
    expect(await c.createWorkItem({ title: " " })).toEqual({
      ok: false,
      error: "a work item needs a title",
    });
  });

  it("reads the effective workflows", async () => {
    const { c } = agentClient();
    const flows = await c.listWorkflows();
    expect(flows.map((w) => w.name)).toEqual(["dev.issue-to-pr", "verify.pull_request"]);
  });

  it("a verify-only client has none of these, and asks for none", async () => {
    const { c, server } = client();
    expect(await c.listWorkItems()).toEqual([]);
    expect(await c.listWorkflows()).toEqual([]);
    expect(await c.estimate({ title: "x" })).toEqual({ ok: false, error: NOT_AVAILABLE });
    expect(await c.createWorkItem({ title: "x" })).toEqual({ ok: false, error: NOT_AVAILABLE });
    expect(server.hits.length).toBe(0);
  });
});

describe("ledger", () => {
  it("reads GET ledger as the contract's LedgerEntry list, unchanged", async () => {
    const { c, server } = client();
    const entries = await c.listLedger();
    expect(entries).toEqual(exampleLedger);
    expect(server.hits.at(-1)).toMatchObject({ method: "GET", path: API_ROUTES.ledger });
  });

  it("fails loudly on a body that isn't a ledger", async () => {
    const s = state();
    s.ledger = [{ id: "le_x" }] as never;
    const { c } = client(s);
    await expect(c.listLedger()).rejects.toThrow(/Unexpected response/);
  });
});

describe("event streams", () => {
  it("delivers mapped events and shares one stream among subscribers", () => {
    const { c } = client();
    const a: RunEvent[] = [];
    const b: RunEvent[] = [];
    const offA = c.subscribe((e) => a.push(e));
    const offB = c.subscribe((e) => b.push(e));
    expect(FakeEventSource.instances.length).toBe(1);
    const es = FakeEventSource.latest();
    expect(new URL(es.url, "http://x").pathname).toBe(API_ROUTES.events);
    es.open();
    es.send(statusEvent);
    expect(a.map((e) => e.type)).toEqual(["run.state_changed"]);
    expect(b).toEqual(a);
    offA();
    expect(es.closed).toBe(false);
    offB();
    expect(es.closed).toBe(true);
  });

  it("follows one run on its own route", () => {
    const { c } = client();
    const got: RunEvent[] = [];
    const off = c.subscribeRun(VERIFY_ID, (e) => got.push(e));
    const es = FakeEventSource.latest();
    expect(es.url).toBe(`/api/v0/runs/${VERIFY_ID}/events`);
    es.open();
    for (const e of verifyDetail.events) es.send(e);
    expect(got.map((e) => e.type)).toEqual([
      "timeline.appended",
      "gate.result",
      "timeline.appended",
      "run.state_changed",
    ]);
    off();
  });

  it("ignores frames that aren't catalog events", () => {
    const { c } = client();
    const got: RunEvent[] = [];
    c.subscribe((e) => got.push(e));
    const es = FakeEventSource.latest();
    es.open();
    es.onmessage?.({ data: "not json", lastEventId: "coord-a:900" });
    es.onmessage?.({ data: JSON.stringify({ hello: 1 }), lastEventId: "coord-a:901" });
    expect(got).toEqual([]);
  });

  it("lets the browser retry by itself, then takes over with backoff when it gives up", () => {
    const { c, clock } = client();
    const states: string[] = [];
    c.subscribeConnection((s) => states.push(s));
    c.subscribe(() => {});
    const first = FakeEventSource.latest();
    first.open();
    expect(c.connection()).toBe("live");
    first.dropAndRetry();
    // The browser reconnects on its own and sends Last-Event-ID itself: no new EventSource
    expect(FakeEventSource.instances.length).toBe(1);
    expect(c.connection()).toBe("reconnecting");
    first.dropForGood();
    expect(first.closed).toBe(true);
    expect(FakeEventSource.instances.length).toBe(1);
    expect(clock.pendingDelays()).toEqual([200]); // second failure: 100 · 2¹
    clock.advance(200);
    expect(FakeEventSource.instances.length).toBe(2);
    FakeEventSource.latest().open();
    expect(c.connection()).toBe("live");
    expect(states).toEqual(["connecting", "live", "reconnecting", "live"]);
  });

  it("backs off exponentially up to the cap and reads offline after repeated failures", () => {
    const { c, clock } = client();
    c.subscribe(() => {});
    const delays: number[] = [];
    for (let i = 0; i < 7; i++) {
      FakeEventSource.latest().dropForGood();
      delays.push(...clock.pendingDelays());
      clock.advance(clock.pendingDelays()[0] ?? 0);
    }
    expect(delays).toEqual([100, 200, 400, 800, 1600, 1600, 1600]);
    expect(c.connection()).toBe("offline");
    FakeEventSource.latest().open();
    expect(c.connection()).toBe("live");
  });

  it("resumes after the last event it saw and never delivers an event twice", () => {
    const { c, clock } = client();
    const got: string[] = [];
    c.subscribe((e) => {
      if (e.type !== "stream.resynced") got.push(`${e.type}@${e.at}`);
    });
    const ids: string[] = [];
    c.subscribe(() => {});
    const es1 = FakeEventSource.latest();
    es1.open();
    const e1 = runEvent(statusEvent, 10);
    const e2 = runEvent(statusEvent, 11);
    const e3 = runEvent(statusEvent, 12);
    es1.send(e1);
    es1.send(e2);
    ids.push(e1.id, e2.id);
    es1.dropForGood();
    clock.advance(100);
    const es2 = FakeEventSource.latest();
    expect(es2).not.toBe(es1);
    // A new EventSource can't set the Last-Event-ID header, so the position rides in the URL
    expect(es2.lastEventIdParam).toBe("coord-a:11");
    es2.open();
    // A server that ignores the position replays from the start: the replays are dropped
    es2.send(e1);
    es2.send(e2);
    es2.send(e3);
    expect(got.length).toBe(3);
  });

  it("drops a replay delivered through the browser's own reconnect too", () => {
    const { c } = client();
    const seen: RunEvent[] = [];
    c.subscribe((e) => seen.push(e));
    const es = FakeEventSource.latest();
    es.open();
    es.send(runEvent(statusEvent, 5));
    es.dropAndRetry();
    es.open();
    es.send(runEvent(statusEvent, 5));
    es.send(runEvent(statusEvent, 6));
    expect(seen.filter((e) => e.type === "run.state_changed").length).toBe(2);
  });

  it("tracks each node's sequence on its own", () => {
    const { c } = client();
    const seen: RunEvent[] = [];
    c.subscribe((e) => seen.push(e));
    const es = FakeEventSource.latest();
    es.open();
    es.send(runEvent(statusEvent, 7, "laptop"));
    es.send(runEvent(statusEvent, 3, "peer-b"));
    es.send(runEvent(statusEvent, 7, "laptop"));
    expect(seen.length).toBe(2);
  });

  it("tells subscribers to refetch after a reconnect, since events may have been missed", () => {
    const { c, clock } = client();
    const seen: RunEvent["type"][] = [];
    c.subscribeRun(VERIFY_ID, (e) => seen.push(e.type));
    FakeEventSource.latest().open();
    expect(seen).toEqual([]);
    FakeEventSource.latest().dropForGood();
    clock.advance(100);
    FakeEventSource.latest().open();
    expect(seen).toEqual(["stream.resynced"]);
  });

  it("stops reconnecting once nobody listens", () => {
    const { c, clock } = client();
    const off = c.subscribe(() => {});
    FakeEventSource.latest().dropForGood();
    off();
    clock.advance(10_000);
    expect(FakeEventSource.instances.length).toBe(1);
    expect(clock.pendingDelays()).toEqual([]);
  });

  it("close() shuts every stream", () => {
    const { c } = client();
    c.subscribe(() => {});
    c.subscribeRun(VERIFY_ID, () => {});
    c.close();
    expect(FakeEventSource.instances.every((es) => es.closed)).toBe(true);
  });
});
