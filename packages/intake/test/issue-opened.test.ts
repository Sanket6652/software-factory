/** `github.issue_opened`: a run for each new issue, asked for by its author. */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type CelEvaluator,
  compileWorkSources,
  createWorkIntake,
  type RejectionNotice,
  type WorkIntakeOptions,
  type WorkSourceConfig,
} from "../src/index.ts";
import {
  bot,
  type FakeIssue,
  fakeCoordinator,
  type IssueForge,
  issueForge,
  repo,
} from "./issue-forge.ts";

let gh: IssueForge;
let coordinator: ReturnType<typeof fakeCoordinator>;
let dir: string;
let now: number;
let errors: string[];
let notices: RejectionNotice[];

const opened: WorkSourceConfig = {
  id: "new_issues",
  type: "github.issue_opened",
  filter: { repos: [repo] },
  admission: { requester_roles: ["none"] },
  workflow: "community.triage",
};
const labeled: WorkSourceConfig = {
  id: "issue_labeled",
  type: "github.issue_labeled",
  filter: { label: "factory", repos: [repo] },
  workflow: "dev.issue-to-pr",
};
/** Reads the two names the dedupe keys below use. */
const cel: CelEvaluator = (expression, bindings) => {
  const { issue } = bindings as { issue: { number: number; title: string } };
  if (expression === "issue.title") return { ok: true, value: issue.title };
  if (expression === "issue.number") return { ok: true, value: issue.number };
  return { ok: false, error: "unknown" };
};

beforeEach(() => {
  gh = issueForge();
  coordinator = fakeCoordinator();
  dir = mkdtempSync(join(tmpdir(), "sf-379-"));
  now = Date.UTC(2026, 10, 25, 12, 0, 30);
  errors = [];
  notices = [];
});
afterEach(() => rmSync(dir, { force: true, recursive: true }));

function intake(work: Partial<WorkIntakeOptions> = {}) {
  return createWorkIntake({
    ...gh.connection,
    cursorPath: join(dir, "work.json"),
    now: () => now,
    onError: (m) => errors.push(m),
    coordinator,
    sources: [opened],
    botLogin: bot,
    notifyRejected: async (n) => {
      notices.push(n);
    },
    ...work,
  });
}
/** One process: start, scan once, stop. */
async function once(work: Partial<WorkIntakeOptions> = {}) {
  const p = intake(work);
  await p.poll();
  await p.close();
}
/** An issue opened a minute from now, with the clock moved past it. */
function openIssue(fields: Partial<FakeIssue> & { actor?: string } = {}) {
  now += 60_000;
  const issue = gh.add({ author: "stranger", createdAt: now, ...fields });
  now += 60_000;
  return issue;
}
const outcomes = () => coordinator.recorded.map((r) => `${r.externalId} ${r.outcome} ${r.reason}`);

describe("github.issue_opened: who may ask", () => {
  it("starts a run for a non-collaborator's new issue, with the author as requester", async () => {
    await once();
    openIssue(); // no label, no assignee, no role on the repository (404)
    await once();
    expect(outcomes()).toEqual([`${repo}#1 matched issue_opened`]);
    expect(coordinator.recorded[0]).toMatchObject({
      sourceType: "github.issue_opened",
      sourceId: "new_issues",
      workflow: "community.triage",
    });
    expect(coordinator.submitted).toMatchObject([
      {
        source: { type: "github.issue_opened", externalId: `${repo}#1` },
        requester: { kind: "user", id: "stranger", displayName: "stranger" },
        workflow: "community.triage",
        labels: [],
      },
    ]);
    expect(gh.requests.some((r) => r.path.includes("/events"))).toBe(false);
  });

  it("needs write access unless the source says otherwise", async () => {
    gh.grant("reader", "read", 7);
    gh.grant("writer", "write", 7);
    const { admission: _, ...plain } = opened;
    const sources = [plain];
    const admission = { on_rejected: "notify_requester" as const };
    await once({ sources, admission });
    openIssue();
    openIssue({ author: "reader" });
    openIssue({ author: "writer" });
    await once({ sources, admission });
    expect(outcomes()).toEqual([
      `${repo}#1 rejected requester_not_admitted`,
      `${repo}#2 rejected requester_not_admitted`,
      `${repo}#3 matched issue_opened`,
    ]);
    expect(notices).toMatchObject([
      { requester: "stranger", sourceType: "github.issue_opened", requiredRole: "write" },
      { requester: "reader", sourceType: "github.issue_opened", requiredRole: "write" },
    ]);
  });

  it("rejects an author whose login now belongs to another account, even with none", async () => {
    gh.grant("renamed", "admin", 99);
    const sources = [
      { ...opened, admission: { ...opened.admission, on_rejected: "notify_requester" as const } },
    ];
    await once({ sources });
    openIssue({ author: "renamed", authorId: 7 });
    openIssue({ author: "renamed", authorId: 99 });
    await once({ sources });
    expect(outcomes()).toEqual([
      `${repo}#1 rejected requester_not_admitted`,
      `${repo}#2 matched issue_opened`,
    ]);
    expect(notices).toMatchObject([{ number: 1, requiredRole: "none" }]);
  });

  it("ignores an issue a bot opened, unless the source sets ignore_bots: false", async () => {
    await once();
    openIssue({ author: "helper[bot]" });
    await once();
    expect(outcomes()).toEqual([`${repo}#1 ignored requester_is_bot`]);
    const sources = [{ ...opened, admission: { ...opened.admission, ignore_bots: false } }];
    openIssue({ author: "helper[bot]" });
    await once({ sources });
    expect(outcomes().at(-1)).toBe(`${repo}#2 matched issue_opened`);
  });
});

describe("github.issue_opened: only new issues", () => {
  it("leaves the backlog alone, whatever happens to it later", async () => {
    const old = gh.add({ author: "stranger" });
    const closed = gh.add({ author: "stranger", state: "closed" });
    await once();
    gh.update(old, { label: "bug" });
    gh.update(closed, { state: "open" });
    await once();
    expect(coordinator.submitted).toEqual([]);
    expect(outcomes()).toEqual([
      `${repo}#1 ignored not_newly_opened`,
      `${repo}#1 ignored not_newly_opened`,
      `${repo}#2 ignored not_newly_opened`,
    ]);
  });

  it("admits an issue opened while the factory was down", async () => {
    await once();
    now += 86_400_000;
    openIssue();
    now += 86_400_000;
    await once();
    expect(outcomes()).toEqual([`${repo}#1 matched issue_opened`]);
  });

  it("compares with the forge's clock, not this machine's", async () => {
    let forgeTime = now;
    gh = issueForge({ date: () => forgeTime });
    now -= 3_600_000; // this machine is an hour behind
    gh.add({ author: "stranger", createdAt: forgeTime - 60_000 });
    await once();
    forgeTime += 60_000;
    gh.add({ author: "stranger", createdAt: forgeTime });
    await once();
    expect(outcomes()).toEqual([
      `${repo}#1 ignored not_newly_opened`,
      `${repo}#2 matched issue_opened`,
    ]);
  });

  it("starts from its first scan with a cursor the previous release wrote", async () => {
    const seen = gh.add({ author: "stranger" });
    const missed = gh.add({ author: "stranger", createdAt: now - 1000 });
    const cursor = {
      version: 1,
      host: "github.example",
      repos: {},
      throttle: { until: 0, failures: 0 },
      work: {
        issues: {
          [repo]: {
            since: "2026-11-25T11:00:00Z",
            pages: {},
            tracked: { [seen.number]: { fingerprint: "0".repeat(64), seq: 1, submitted: {} } },
          },
        },
        cron: {},
      },
    };
    writeFileSync(join(dir, "work.json"), JSON.stringify(cursor));
    await once();
    gh.update(missed, { label: "bug" });
    openIssue();
    await once();
    expect(coordinator.submitted.map((r) => r.source.externalId)).toEqual([`${repo}#3`]);
    expect(errors).toEqual([]);
  });

  it("keeps its first scan's time through a crash before the scan ends", async () => {
    gh.add({ author: "stranger" });
    let saved = "";
    const path = join(dir, "work.json");
    await once({
      coordinator: {
        ...coordinator,
        async recordIntake(payload) {
          saved = existsSync(path) ? readFileSync(path, "utf8") : "";
          return coordinator.recordIntake(payload);
        },
      },
    });
    // The process died while it recorded the backlog: only what it had saved by then is left.
    if (saved) writeFileSync(path, saved);
    else rmSync(path);
    openIssue();
    await once();
    expect(coordinator.submitted.map((r) => r.source.externalId)).toEqual([`${repo}#2`]);
  });

  it("works for a source named like an Object.prototype property", async () => {
    const sources = [{ ...opened, id: "constructor" }];
    await once({ sources });
    openIssue();
    await once({ sources });
    expect(outcomes()).toEqual([`${repo}#1 matched issue_opened`]);
  });

  it("counts from when the source is added, and again when it is added back", async () => {
    await once({ sources: [labeled] });
    openIssue();
    await once({ sources: [labeled, opened] });
    openIssue();
    await once({ sources: [labeled, opened] });
    expect(coordinator.submitted.map((r) => r.source.externalId)).toEqual([`${repo}#2`]);
    await once({ sources: [labeled] });
    openIssue();
    await once({ sources: [labeled, opened] });
    expect(coordinator.submitted).toHaveLength(1);
    // The same while no source watches the repository at all.
    await once({ sources: [] });
    openIssue();
    await once();
    expect(coordinator.submitted).toHaveLength(1);
    expect(readFileSync(join(dir, "work.json"), "utf8")).toContain("new_issues");
  });
});

describe("github.issue_opened: one decision per issue", () => {
  it("never starts a second run, even when its dedupe key would change", async () => {
    const work = {
      cel,
      sources: [
        { ...opened, admission: { ...opened.admission, dedupe_key: "triage:{{ issue.title }}" } },
      ],
    };
    await once(work);
    const issue = openIssue();
    await once(work);
    issue.title = "Renamed";
    gh.update(issue, { label: "bug" });
    await once(work);
    gh.update(issue, { state: "closed" });
    await once(work);
    gh.update(issue, { state: "open" });
    await once(work);
    expect(coordinator.submitted).toHaveLength(1);
    expect(outcomes().slice(1)).toEqual(Array(3).fill(`${repo}#1 ignored not_newly_opened`));
  });

  it("keeps the first key when the issue is edited before a half-finished delivery is retried", async () => {
    const work = {
      cel,
      sources: [
        { ...opened, admission: { ...opened.admission, dedupe_key: "triage:{{ issue.title }}" } },
      ],
    };
    await once(work);
    const issue = openIssue();
    coordinator.failRecord.push("log full"); // the run started, but the scan didn't finish
    await once(work);
    expect(coordinator.items.size).toBe(1);
    issue.title = "Renamed";
    gh.update(issue, { label: "bug" });
    now += 1000;
    await once(work);
    expect([...coordinator.items.keys()]).toEqual(["triage:Fix the widget"]);
    expect(outcomes()).toEqual([`${repo}#1 matched issue_opened`]);
  });

  it("rejects once, and leaves the issue to a label source after that", async () => {
    gh.grant("maintainer", "maintain");
    const sources = [
      { ...opened, admission: { on_rejected: "notify_requester" as const } },
      labeled,
    ];
    await once({ sources });
    const issue = openIssue();
    await once({ sources });
    gh.update(issue, { label: "bug" });
    await once({ sources });
    expect(notices).toHaveLength(1);
    gh.update(issue, { label: "factory", actor: "maintainer" });
    await once({ sources });
    expect(outcomes()).toEqual([
      `${repo}#1 rejected requester_not_admitted`,
      `${repo}#1 ignored no_source_matched`,
      `${repo}#1 matched label_matched`,
    ]);
    expect(coordinator.submitted[0]?.requester.id).toBe("maintainer");
  });
});

describe("github.issue_opened: configuration", () => {
  const compile = (source: WorkSourceConfig, admission?: WorkIntakeOptions["admission"]) => {
    const result = compileWorkSources({
      sources: [source],
      botLogin: bot,
      cel: false,
      ...(admission ? { admission } : {}),
    });
    return result.ok ? result.value.issues : result.error;
  };

  it("takes none only from its own admission", () => {
    expect(compile(opened)).toMatchObject([{ admission: { minRank: 0, roles: ["none"] } }]);
    const refusal = expect.stringContaining(
      "requester_roles: none is only for a github.issue_opened source's own admission",
    );
    const { admission: _, ...plain } = opened;
    const none = { requester_roles: ["none" as const] };
    expect(compile(plain, none)).toEqual([refusal]);
    expect(compile({ ...labeled, admission: none })).toEqual([refusal]);
    expect(compile({ ...labeled, admission: { requester_roles: ["none", "write"] } })).toEqual([
      refusal,
    ]);
    expect(
      compile({ ...opened, type: "github.issue", filter: { label: "x", repos: [repo] } }),
    ).toEqual([refusal]);
  });

  it("takes no label or assignee, and isn't assigned to the bot by default", () => {
    expect(compile(opened)).toMatchObject([{ labels: [], repos: [repo] }]);
    expect(compile(opened)).not.toMatchObject([{ assignee: expect.anything() }]);
    for (const extra of [{ label: "x" }, { labels: ["x"] }, { assignee: "x" }])
      expect(compile({ ...opened, filter: { ...opened.filter, ...extra } })).toEqual([
        "source new_issues: github.issue_opened takes only filter.repos",
      ]);
  });
});
