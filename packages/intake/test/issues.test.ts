import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Identity, validateRef } from "@agentrail/contracts";
import { directoryView, type TeamCommand } from "@agentrail/directory";
import { runIdFor } from "@agentrail/workflow";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { directoryNow, teamDirectory } from "../../cli/src/up-serve-workers.ts";
import { setup } from "../../workflow/test/fixture.ts";
import {
  compileWorkSources,
  createPoller,
  createWorkIntake,
  type WorkIntakeOptions,
  type WorkSourceConfig,
} from "../src/index.ts";
import { forge as prForge, repo as prRepo, pull } from "./forge.ts";
import { bot, fakeCoordinator, type IssueForge, issueForge, repo } from "./issue-forge.ts";

let gh: IssueForge;
let coordinator: ReturnType<typeof fakeCoordinator>;
let dir: string;
let now: number;
let errors: string[];

const labeled: WorkSourceConfig = {
  id: "issue_labeled",
  type: "github.issue_labeled",
  filter: { label: "factory", repos: [repo] },
  workflow: "dev.issue-to-pr",
};
const assigned: WorkSourceConfig = {
  id: "issue_assigned",
  type: "github.issue_assigned",
  filter: { repos: [repo] },
  workflow: "dev.issue-to-pr@2",
};

beforeEach(() => {
  gh = issueForge();
  coordinator = fakeCoordinator();
  dir = mkdtempSync(join(tmpdir(), "sf-p1-23-"));
  now = Date.UTC(2026, 10, 25, 12, 0, 30);
  errors = [];
  gh.grant("maintainer", "maintain");
  gh.grant("writer", "write", 207);
  gh.grant("reader", "read");
});
afterEach(() => rmSync(dir, { force: true, recursive: true }));

function intake(work: Partial<WorkIntakeOptions> = {}) {
  return createWorkIntake({
    ...gh.connection,
    cursorPath: join(dir, "work.json"),
    now: () => now,
    onError: (m) => errors.push(m),
    coordinator,
    sources: [labeled, assigned],
    botLogin: bot,
    ...work,
  });
}
async function once(work: Partial<WorkIntakeOptions> = {}) {
  const p = intake(work);
  await p.poll();
  await p.close();
}
const outcomes = () => coordinator.recorded.map((r) => `${r.externalId} ${r.outcome} ${r.reason}`);

describe("issue intake", () => {
  it("matches a labelled issue and submits one work item with the issue's fields", async () => {
    const issue = gh.add({ labels: ["factory", "bug"], actor: "writer" });
    await once();
    expect(outcomes()).toEqual([`${repo}#${issue.number} matched label_matched`]);
    expect(coordinator.submitted).toEqual([
      {
        source: {
          type: "github.issue_labeled",
          externalId: `${repo}#${issue.number}`,
          url: `https://github.example/${repo}/issues/${issue.number}`,
          deliveryId: coordinator.recorded[0]?.deliveryId,
        },
        title: "Fix the widget",
        body: "It wobbles.",
        requester: { kind: "user", id: "writer", displayName: "writer" },
        repo,
        labels: ["bug", "factory"],
        workflow: "dev.issue-to-pr",
        dedupeKey: `github.example/${repo}#${issue.number}`,
      },
    ]);
    const [event] = coordinator.recorded;
    expect(event).toMatchObject({
      sourceType: "github.issue_labeled",
      sourceId: "issue_labeled",
      workflow: "dev.issue-to-pr",
      workItemId: "w_1",
    });
    expect(validateRef("events.schema.json#/$defs/IntakeEventReceivedPayload", event).ok).toBe(
      true,
    );
  });

  it("matches an issue assigned to the bot, records the workflow without its version", async () => {
    gh.add({ assignees: [bot], actor: "maintainer" });
    await once();
    expect(outcomes()).toEqual([`${repo}#1 matched assigned_to_bot`]);
    expect(coordinator.recorded[0]?.workflow).toBe("dev.issue-to-pr");
    expect(coordinator.submitted[0]?.workflow).toBe("dev.issue-to-pr@2");
    expect(coordinator.submitted[0]?.requester.id).toBe("maintainer");
  });

  it("keeps the legacy requester shape when the directory has no bound user", async () => {
    const lookups: Identity[] = [];
    const requesterDirectory = () => ({
      resolve(identity: Identity) {
        lookups.push(identity);
        return { kind: "user" as const, id: "writer" };
      },
      user: () => undefined,
    });
    gh.add({ labels: ["factory"], actor: "writer", actorId: 207 });
    gh.add({ labels: ["factory"], actor: "writer" });
    gh.add({ labels: ["factory"], actor: "writer", actorId: -1 });
    await once({ requesterDirectory });
    expect(lookups).toEqual([{ kind: "github", login: "writer", id: 207 }]);
    const fallback = { kind: "user", id: "writer", displayName: "writer" };
    expect(coordinator.submitted.map((item) => item.requester)).toEqual([
      fallback,
      fallback,
      fallback,
    ]);
  });

  it("keeps the GitHub identity when a recycled login has only a login binding", async () => {
    const identity = { kind: "github", login: "writer" } as const;
    const id = "alice.user";
    const directory = directoryView({
      owner: "admin.user",
      users: [{ id, roles: ["requester"], identities: [identity], status: "active" }],
      groups: [],
      bindings: [{ id, identity, from: new Date(now).toISOString() }],
    });
    gh.grant("writer", "write", 999);
    gh.add({ labels: ["factory"], actor: "writer", actorId: 999 });

    await once({ requesterDirectory: () => directory });

    expect(coordinator.submitted.map((item) => item.requester)).toEqual([
      { kind: "user", id: "writer", displayName: "writer" },
    ]);
  });

  it("records a bound GitHub requester for Slack approval and keeps it through rebinding and replay", async () => {
    const t = await setup({
      engine: { directory: teamDirectory },
      docs: [
        {
          file: ".factory/workflows/team-intake.yaml",
          data: {
            apiVersion: "factory/v1beta1",
            kind: "WorkflowTemplate",
            metadata: { name: "team-intake", version: 1 },
            extends: "dev.issue-to-pr@1",
            spec: {
              approvals: {
                review: { approvers: { resolver: "codeowners", fallback: "role:approver" } },
              },
            },
          },
        },
      ],
    });
    const admin = { kind: "user", id: "admin.user" } as const;
    const requester = { kind: "user", id: "writer.user" } as const;
    const reviewer = { kind: "user", id: "reviewer.user" } as const;
    const next = { kind: "user", id: "next.user" } as const;
    const github = { kind: "github", login: "old-writer", id: 207 } as const;
    const selfSlack = { kind: "slack", team: "TACME", user: "UWRITER" } as const;
    const reviewSlack = { ...selfSlack, user: "UREVIEWER" } as const;
    let commands = 0;
    async function manage(command: TeamCommand) {
      const result = await t.engine.core.handle({
        key: `test-directory:${++commands}`,
        stream: "directory",
        actor: admin,
        body: { ...command, authenticatedBy: { kind: "owner_socket" } },
      });
      expect(result.ok).toBe(true);
    }
    await manage({
      kind: "initialize",
      id: admin.id,
      github: { ...github, login: "admin", id: 1 },
    });
    await manage({
      kind: "add_user",
      user: { id: requester.id, roles: ["requester", "approver"], identities: [github, selfSlack] },
    });
    await manage({
      kind: "add_user",
      user: { id: reviewer.id, roles: ["approver"], identities: [reviewSlack] },
    });
    await manage({ kind: "add_user", user: { id: next.id, roles: ["requester"], identities: [] } });

    const issue = gh.add({ labels: ["factory"], actor: "writer", actorId: github.id });
    const runId = runIdFor(`github.example/${repo}#${issue.number}`);
    const requesterDirectory = directoryNow(t.store, admin);
    const sources = [{ ...labeled, workflow: "team-intake" }];
    // Simulate a crash after the real coordinator commits the run, before it records intake.
    await once({
      requesterDirectory,
      sources,
      coordinator: {
        ...t.coordinator,
        recordIntake: async () => ({ ok: false, error: { code: "unavailable", message: "test" } }),
      },
    });
    await t.drain();
    const view = await t.view(runId);
    expect(view.workItem?.requester).toEqual(requester);
    const approval = Object.values(view.approvals).at(-1);
    if (!approval) throw Error("Expected a review approval");
    const action = {
      kind: "decide",
      decision: "approve",
      approvalId: approval.approvalId,
      bindsTo: approval.bindsTo,
    } as const;
    expect(
      await t.coordinator.act(runId, action, requester, "self-approval", {
        channel: "slack",
        authenticatedBy: selfSlack,
      }),
    ).toMatchObject({
      ok: false,
      error: { code: "separation_of_duties" },
    });

    await manage({ kind: "unbind_identity", id: requester.id, identity: github });
    await manage({ kind: "bind_identity", id: next.id, identity: github });
    expect((await requesterDirectory()).resolve({ ...github, login: "writer" })).toEqual(next);
    now += 1000;
    await once({ requesterDirectory, sources, coordinator: t.coordinator });
    expect((await t.events()).filter((event) => event.type === "intake.event_received")).toEqual([
      expect.objectContaining({ payload: expect.objectContaining({ outcome: "matched" }) }),
    ]);
    expect((await t.view(runId)).workItem?.requester).toEqual(requester);
    expect(
      await t.coordinator.act(runId, action, reviewer, "independent-approval", {
        channel: "slack",
        authenticatedBy: reviewSlack,
      }),
    ).toEqual({ ok: true, value: undefined });
    expect((await t.view(runId)).approvals[approval.approvalId]?.status).toBe("satisfied");
  });

  it("skips pull requests in the issues list and records unmatched issues once", async () => {
    gh.add({ labels: ["factory"], pullRequest: true });
    gh.add({ labels: ["docs"] });
    await once();
    await once();
    expect(coordinator.submitted).toEqual([]);
    // Two sources disagree on the reason (label_missing, not_assigned).
    expect(outcomes()).toEqual([`${repo}#2 ignored no_source_matched`]);
    expect(gh.requests.some((r) => r.path.includes("/issues/1/"))).toBe(false);
  });

  it("names the only source's reason", async () => {
    gh.add({ labels: ["docs"] });
    await once({ sources: [labeled] });
    expect(outcomes()).toEqual([`${repo}#1 ignored label_missing`]);
    expect(coordinator.recorded[0]?.sourceId).toBe("issue_labeled");
  });

  it("matches a github.issue source on a label or on the bot's assignment", async () => {
    const either: WorkSourceConfig = {
      type: "github.issue",
      filter: { labels: ["factory"], repos: [repo] },
      workflow: "dev.issue-to-pr",
    };
    gh.add({ labels: ["docs"] });
    gh.add({ labels: ["Factory"], actor: "writer" }); // labels match without case
    gh.add({ assignees: [bot], actor: "writer" });
    await once({ sources: [either] });
    expect(outcomes()).toEqual([
      `${repo}#1 ignored not_labeled_or_assigned`,
      `${repo}#2 matched label_matched`,
      `${repo}#3 matched assigned_to_bot`,
    ]);
    expect(coordinator.recorded[0]).not.toHaveProperty("sourceId");
  });

  it("rejects a read-only requester, records it and notifies when the source asks", async () => {
    gh.add({ labels: ["factory"], actor: "reader" });
    gh.add({ labels: ["factory"], actor: "stranger" }); // not a collaborator: 404
    const notices: unknown[] = [];
    await once({
      admission: { on_rejected: "notify_requester" },
      notifyRejected: async (n) => {
        notices.push(n);
      },
    });
    expect(coordinator.submitted).toEqual([]);
    expect(outcomes()).toEqual([
      `${repo}#1 rejected requester_not_admitted`,
      `${repo}#2 rejected requester_not_admitted`,
    ]);
    expect(notices).toMatchObject([
      { repo, number: 1, requester: "reader", reason: "requester_not_admitted" },
      { repo, number: 2, requester: "stranger" },
    ]);
  });

  it("tells the notifier the lowest role the source admits", async () => {
    gh.add({ labels: ["factory"], actor: "reader" });
    const required: unknown[] = [];
    await once({
      sources: [{ ...labeled, admission: { requester_roles: ["admin", "maintain"] } }],
      admission: { requester_roles: ["triage"], on_rejected: "notify_requester" },
      notifyRejected: async (n) => {
        required.push([n.sourceType, n.requiredRole]);
      },
    });
    expect(required).toEqual([["github.issue_labeled", "maintain"]]);
  });

  it("admits by role rank: requester_roles [triage] lets write through, [admin] does not", async () => {
    gh.add({ labels: ["factory"], actor: "writer" });
    await once({ admission: { requester_roles: ["admin"] } });
    expect(outcomes()).toEqual([`${repo}#1 rejected requester_not_admitted`]);
    gh.add({ labels: ["factory"], actor: "writer" });
    await once({ admission: { requester_roles: ["triage", "admin"] } });
    expect(outcomes().at(-1)).toBe(`${repo}#2 matched label_matched`);
  });

  it("checks who applied the label, not who wrote the issue", async () => {
    gh.add({ labels: ["factory"], author: "maintainer", actor: "reader" });
    await once();
    expect(outcomes()).toEqual([`${repo}#1 rejected requester_not_admitted`]);
  });

  it("binds label and assignment permissions to the triggering account when its ID is known", async () => {
    gh.add({ labels: ["factory"], actor: "writer", actorId: 101 });
    gh.add({ assignees: [bot], actor: "writer", actorId: 101 });
    gh.add({ labels: ["factory"], actor: "maintainer", actorId: 101 });
    gh.add({ assignees: [bot], actor: "writer", actorId: 207 });
    await once();
    expect(outcomes()).toEqual([
      `${repo}#1 rejected requester_not_admitted`,
      `${repo}#2 rejected requester_not_admitted`,
      `${repo}#3 rejected requester_not_admitted`,
      `${repo}#4 matched assigned_to_bot`,
    ]);
    expect(coordinator.submitted).toHaveLength(1);
  });

  it("rejects when no event names a requester", async () => {
    const issue = gh.add({ labels: ["factory"] });
    issue.events = [];
    await once();
    expect(outcomes()).toEqual([`${repo}#1 rejected requester_unknown`]);
  });

  it("ignores a bot requester, unless the source sets ignore_bots: false", async () => {
    gh.add({ labels: ["factory"], actor: "helper[bot]" });
    await once();
    expect(outcomes()).toEqual([`${repo}#1 ignored requester_is_bot`]);
    expect(gh.requests.some((r) => r.path.includes("/collaborators/"))).toBe(false);

    gh.grant("helper[bot]", "write");
    gh.add({ labels: ["factory"], actor: "helper[bot]" });
    await once({
      sources: [{ ...labeled, admission: { ignore_bots: false } }],
      admission: { ignore_bots: true },
    });
    expect(outcomes().at(-1)).toBe(`${repo}#2 matched label_matched`);
    expect(coordinator.submitted.at(-1)?.requester).toEqual({
      kind: "bot",
      id: "helper[bot]",
      displayName: "helper[bot]",
    });
  });

  it("records a second observation of a submitted issue as a duplicate, not a new run", async () => {
    const issue = gh.add({ labels: ["factory"], actor: "writer" });
    await once();
    now += 60_000;
    gh.update(issue, { label: "urgent" });
    await once();
    expect(coordinator.submitted).toHaveLength(1);
    expect(outcomes()).toEqual([
      `${repo}#1 matched label_matched`,
      `${repo}#1 duplicate already_submitted`,
    ]);
    expect(coordinator.recorded[1]?.workItemId).toBe("w_1");
    expect(coordinator.recorded[0]?.deliveryId).not.toBe(coordinator.recorded[1]?.deliveryId);
  });

  it("records a duplicate when the coordinator already has the dedupe key", async () => {
    coordinator.items.set(`github.example/${repo}#1`, "w_web");
    gh.add({ labels: ["factory"], actor: "writer" });
    await once();
    expect(outcomes()).toEqual([`${repo}#1 duplicate dedupe_key_exists`]);
    expect(coordinator.recorded[0]?.workItemId).toBe("w_web");
  });

  it("starts nothing for a closed issue", async () => {
    const issue = gh.add({ labels: ["docs"] });
    await once(); // the first walk lists open issues: records #1 ignored
    gh.update(issue, { label: "factory" });
    gh.update(issue, { state: "closed" });
    await once();
    expect(coordinator.submitted).toEqual([]);
    expect(outcomes().at(-1)).toBe(`${repo}#1 ignored issue_closed`);
  });

  it("reuses the cursor and ETags across restarts: a quiet repository costs one 304", async () => {
    gh.add({ labels: ["factory"], actor: "writer" });
    gh.add({ labels: ["docs"] });
    await once();
    const first = gh.requests.length;
    // `since` moved to a second before the newest update: one 200 re-lists it, already handled.
    await once();
    await once(); // unchanged: 304
    const lists = gh.requests
      .slice(first)
      .filter((r) => r.path.startsWith(`/repos/${repo}/issues?`));
    expect(lists.map((r) => r.status)).toEqual([200, 304]);
    expect(lists[0]?.path).toContain("state=all");
    expect(lists[0]?.path).toContain("since=2026-11-25T12%3A01%3A59Z");
    expect(lists[1]?.etag).toBeTruthy();
    expect(gh.requests.slice(first).every((r) => !r.path.includes("/events"))).toBe(true);
    expect(coordinator.recorded).toHaveLength(2);
  });

  it("walks every page and keeps each page's ETag", async () => {
    gh = issueForge({ pageSize: 1 });
    gh.grant("writer", "write");
    for (let i = 0; i < 3; i++) gh.add({ labels: ["factory"], actor: "writer" });
    await once();
    expect(coordinator.submitted.map((r) => r.source.externalId)).toEqual([
      `${repo}#1`,
      `${repo}#2`,
      `${repo}#3`,
    ]);
    // A new issue: the list changes, the handled issues are not recorded again.
    gh.add({ labels: ["factory"], actor: "writer" });
    await once();
    expect(coordinator.submitted).toHaveLength(4);
    expect(coordinator.recorded).toHaveLength(4);
  });

  it("counts failures like the PR poller: backoff, then three attempts per observation", async () => {
    gh.add({ labels: ["factory"], actor: "writer" });
    coordinator.failSubmit.push("engine down", "engine down", "engine down");
    const p = intake();
    await p.poll();
    expect(errors).toEqual([`Intake failed for ${repo}#1: submitWorkItem: engine down`]);
    await p.poll(); // in backoff: not tried
    expect(errors).toHaveLength(1);
    now += 1000;
    await p.poll();
    now += 2000;
    await p.poll();
    expect(errors.at(-1)).toContain("(automatic retries stopped)");
    now += 60_000;
    await p.poll();
    await p.close();
    expect(errors).toHaveLength(3);
    expect(coordinator.recorded).toEqual([]);
  });

  it("retries a failed list without losing the observation, and a recovered submit is matched", async () => {
    gh.add({ labels: ["factory"], actor: "writer" });
    gh.fail(new Response("{}", { status: 502 }));
    await once();
    expect(errors).toEqual([`Could not list issues for ${repo}`]);
    // The submit lands but recording fails: the retry finds its own delivery as a duplicate.
    coordinator.failRecord.push("log full");
    const p = intake();
    await p.poll();
    now += 1000;
    await p.poll();
    await p.close();
    expect(coordinator.items.size).toBe(1);
    expect(outcomes()).toEqual([`${repo}#1 matched label_matched`]);
  });

  it("shares rate-limit backoff with the connection and does not count it as a failure", async () => {
    gh.add({ labels: ["factory"], actor: "writer" });
    gh.fail(
      new Response(null, {
        status: 403,
        headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(now / 1000 + 60) },
      }),
    );
    await once();
    const count = gh.requests.length;
    await once();
    expect(gh.requests.length).toBe(count);
    now += 61_000;
    await once();
    expect(outcomes()).toEqual([`${repo}#1 matched label_matched`]);
  });

  it("renders a dedupe_key template and evaluates when through the injected CEL", async () => {
    gh.add({ labels: ["factory"], actor: "writer", title: "skip me" });
    gh.add({ labels: ["factory"], actor: "writer" });
    const calls: string[] = [];
    await once({
      sources: [{ ...labeled, when: "issue.title != 'skip me'" }],
      admission: { dedupe_key: "issue:{{ work.repo }}/{{ issue.number }}" },
      cel: (expression, bindings) => {
        calls.push(expression);
        const b = bindings as { work: { repo: string }; issue: { number: number; title: string } };
        if (expression === "issue.title != 'skip me'")
          return { ok: true, value: b.issue.title !== "skip me" };
        if (expression === "work.repo") return { ok: true, value: b.work.repo };
        if (expression === "issue.number") return { ok: true, value: b.issue.number };
        return { ok: false, error: "unknown" };
      },
    });
    expect(outcomes()).toEqual([`${repo}#1 ignored when_false`, `${repo}#2 matched label_matched`]);
    expect(coordinator.submitted[0]?.dedupeKey).toBe(`issue:${repo}/2`);
  });

  it("runs beside the PR poller in one lifecycle and one cursor, leaving PRs alone", async () => {
    const prs = await prForge();
    try {
      prs.pulls.push(pull(1));
      const issues = issueForge();
      issues.grant("writer", "write");
      issues.add({ labels: ["factory"], actor: "writer" });
      const verified: number[] = [];
      const poller = createPoller({
        ...prs.connection,
        // One host: pull requests from the PR fake, issues from the issue fake.
        fetch: async (url, init) =>
          url.pathname.includes("/pulls")
            ? prs.connection.fetch(url, init)
            : issues.connection.fetch(
                new URL(url.pathname + url.search, issues.connection.baseUrl),
                init,
              ),
        repos: [prRepo],
        cursorPath: join(dir, "cursor.json"),
        now: () => now,
        source: { hasRun: async () => false, append: async () => [] },
        verify: async (target) => {
          verified.push(target.number);
          return { ok: true, value: { status: "skipped", reason: "already_verified", detail: "" } };
        },
        onError: (m) => errors.push(m),
        work: { coordinator, sources: [labeled], botLogin: bot },
      });
      await poller.poll();
      await poller.idle();
      await poller.close();
      expect(verified).toEqual([1]);
      expect(outcomes()).toEqual([`${repo}#1 matched label_matched`]);
      expect(errors).toEqual([]);
    } finally {
      await prs.close();
    }
  });
});

describe("source configuration", () => {
  it("accepts the schema's shapes and rejects what it can't read", () => {
    for (const source of [labeled, assigned]) {
      expect(validateRef("factory.schema.json#/$defs/FactoryIntakeSource", source).ok).toBe(true);
    }
    const ok = compileWorkSources({
      sources: [
        labeled,
        { ...assigned, filter: {} },
        { type: "github.pull_request", workflow: "verify.pull-request" },
      ],
      repos: ["Acme/Widget"],
      botLogin: bot,
      cel: false,
    });
    expect(ok.ok && ok.value.issues.map((s) => [s.key, s.repos, s.assignee])).toEqual([
      ["issue_labeled", [repo], undefined],
      ["issue_assigned", ["acme/widget"], bot],
    ]);
    const bad = compileWorkSources({
      sources: [
        { type: "github.issue_labeled", filter: { labels: ["x"], team: "y" }, workflow: "a" },
        { type: "github.issue_labeled", filter: {}, workflow: "a" },
        { type: "github.issue_assigned", filter: { repos: [repo] }, workflow: "a" },
        {
          type: "github.issue",
          filter: { label: "x", repos: [repo] },
          when: "true",
          workflow: "a",
        },
        { type: "schedule.cron", filter: { cron: "61 * * * *" }, workflow: "a" },
        { type: "github.issue", filter: { label: "x", repos: [repo] }, workflow: "Bad Name" },
      ],
      cel: false,
    });
    expect(bad.ok).toBe(false);
    expect(!bad.ok && bad.error.map((e) => e.replace(/^source #\d+ \([^)]*\): /, ""))).toEqual([
      "unknown filter fields (team)",
      "needs filter.label or filter.labels",
      "needs filter.assignee or the factory's bot login",
      "has a `when` expression, and no CEL evaluator is configured",
      'cron "61 * * * *": invalid minute "61" (0-59)',
      "needs a workflow (name or name@version)",
    ]);
  });

  it("refuses to start with an invalid source", () => {
    expect(() => intake({ sources: [{ ...labeled, filter: { label: "x", team: "y" } }] })).toThrow(
      /Invalid intake sources: source issue_labeled: unknown filter fields/,
    );
  });
});
