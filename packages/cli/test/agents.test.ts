/**
 * `factory validate` on agents: every `.factory/agents/*.md` parses and fits agent.schema.json,
 * its `name` is the file name, every agent stage names an agent that exists, and the workflows
 * compile as the engine compiles them. Each problem names the file and the line.
 *
 * An absent default agent (triage, plan, implement) is the copy built into `factory`, for
 * `validate`, `simulate` and `factory up` alike; a missing custom agent and a malformed local
 * override of a default are errors in all three.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compileFactory, readFactoryDir } from "@agentrail/workflow";
import { afterEach, describe, expect, it } from "vitest";
import { runAsync } from "../src/main.ts";
import type { Problem } from "../src/problems.ts";
import { agentLoader } from "../src/up-agents.ts";
import { BUN_REPO, type TempRepo, tempRepo } from "./repos.ts";

const repos: TempRepo[] = [];
afterEach(() => {
  for (const repo of repos.splice(0)) repo.dispose();
});

/** A repository after `factory init` (the agent workflow). */
async function initialized(): Promise<TempRepo> {
  const repo = tempRepo(BUN_REPO);
  repos.push(repo);
  const out = await runAsync(["init", "--no-editor"], {
    cwd: repo.dir,
    remoteUrl: () => undefined,
  });
  if (out.code !== 0) throw new Error(out.stdout + out.stderr);
  return repo;
}

const path = (repo: TempRepo, rel: string) => join(repo.dir, ".factory", rel);
const edit = (repo: TempRepo, rel: string, change: (text: string) => string) =>
  writeFileSync(path(repo, rel), change(readFileSync(path(repo, rel), "utf8")));

async function validate(repo: TempRepo) {
  const out = await runAsync(["validate", "--json"], { cwd: repo.dir });
  const report = JSON.parse(out.stdout) as { ok: boolean; problems: Problem[]; files: string[] };
  return { code: out.code, ...report };
}

/** `factory simulate`, which validates and compiles before it walks a workflow. */
const simulate = (repo: TempRepo) =>
  runAsync(["simulate", "--title", "Fix a bug", "--json"], { cwd: repo.dir });

/** The `factory up` compile path: `.factory/` read and compiled with the shared agent loader. */
async function upCompile(repo: TempRepo) {
  const dir = join(repo.dir, ".factory");
  const docs = readFactoryDir(dir);
  if (!docs.ok) throw new Error(JSON.stringify(docs.error));
  return compileFactory(docs.value, { loadAgent: agentLoader(dir) });
}

const brief = (p: Problem) => `${p.file}:${p.line ?? "-"} ${p.code} ${p.message}`;

describe("factory validate: agents", () => {
  it("reads the agent files along with the YAML, and reports nothing for the defaults", async () => {
    const repo = await initialized();
    const r = await validate(repo);
    expect(r.problems).toEqual([]);
    expect(r.code).toBe(0);
    expect(r.files).toEqual(
      expect.arrayContaining([
        ".factory/agents/triage.md",
        ".factory/agents/plan.md",
        ".factory/agents/implement.md",
      ]),
    );
  });

  it("reports a missing custom agent at the stage that needs it; an absent default is built in", async () => {
    const repo = await initialized();
    repo.remove(".factory/agents/plan.md");
    edit(repo, "workflows/dev.issue-to-pr.yaml", (t) =>
      t.replace(
        "    - id: implement\n",
        "    - { id: notes, kind: agent, agent: coder, outputs: [spec] }\n    - id: implement\n",
      ),
    );
    const r = await validate(repo);
    expect(r.code).toBe(1);
    const dev = readFileSync(path(repo, "workflows/dev.issue-to-pr.yaml"), "utf8").split("\n");
    const lineOf = (text: string) => dev.findIndex((l) => l.includes(text)) + 1;
    expect(r.problems.map(brief)).toEqual([
      `.factory/workflows/dev.issue-to-pr.yaml:${lineOf("agent: coder")} unknown-agent agent stage "notes" needs the agent "coder": .factory/agents/coder.md doesn't exist`,
    ]);
    expect(r.problems[0]?.hint).toBe(
      'Create .factory/agents/coder.md, or set the stage\'s `agent:` to one that exists: "implement", "plan", "triage".',
    );
    expect(r.problems[0]?.pointer).toBe("/spec/stages/0/agent");

    const sim = await simulate(repo);
    expect(sim.code).toBe(1);
    expect(sim.stderr).toContain('agent stage "notes" needs the agent "coder"');
    expect(sim.stderr).toContain("[unknown-agent]");
    expect(sim.stderr).not.toContain('agent stage "plan"');

    const up = await upCompile(repo);
    expect(up.ok).toBe(false);
    if (!up.ok) {
      expect(up.error.map((e) => e.message).join("\n")).toContain("coder");
      expect(up.error.map((e) => e.message).join("\n")).not.toContain("plan");
    }
  });

  it("accepts a .factory/ with no agent files: the defaults are the copies built in", async () => {
    const repo = await initialized();
    for (const name of ["triage", "plan", "implement"]) repo.remove(`.factory/agents/${name}.md`);
    const r = await validate(repo);
    expect(r.problems).toEqual([]);
    expect(r.code).toBe(0);

    const sim = await simulate(repo);
    expect(sim.stderr).toBe("");
    expect(sim.code).toBe(0);
    expect((JSON.parse(sim.stdout) as { status: string }).status).toBe("succeeded");

    const up = await upCompile(repo);
    expect(up.ok).toBe(true);
    expect(await agentLoader(path(repo, ""))("plan")).toMatchObject({ ok: true });

    // The same with no agents/ directory at all: the workflow extends the built-in template.
    repo.remove(".factory/agents");
    expect((await validate(repo)).problems).toEqual([]);
    expect((await simulate(repo)).code).toBe(0);
    expect((await upCompile(repo)).ok).toBe(true);
  });

  it("refuses a malformed local override of a default agent everywhere", async () => {
    const repo = await initialized();
    writeFileSync(path(repo, "agents/plan.md"), "No front matter here.\n");
    const r = await validate(repo);
    expect(r.code).toBe(1);
    expect(r.problems.map(brief)).toContain(
      ".factory/agents/plan.md:1 agent-front-matter expected front matter: a '---' line, YAML, and a closing '---' line",
    );

    const sim = await simulate(repo);
    expect(sim.code).toBe(1);
    expect(sim.stderr).toContain(".factory/agents/plan.md");
    expect(sim.stdout).toBe("");

    const up = await upCompile(repo);
    expect(up.ok).toBe(false);
    const loaded = await agentLoader(path(repo, ""))("plan");
    expect(loaded.ok).toBe(false);
  });

  it("reports bad front matter with its field and line", async () => {
    const repo = await initialized();
    edit(repo, "agents/triage.md", (t) =>
      t
        .replace("max_turns: 30", 'max_turns: "lots"')
        .replace("permissions: read_only", "permissions: root"),
    );
    writeFileSync(path(repo, "agents/notes.md"), "Just some notes, no front matter.\n");
    const r = await validate(repo);
    expect(r.code).toBe(1);
    const triage = readFileSync(path(repo, "agents/triage.md"), "utf8").split("\n");
    const lineOf = (text: string) => triage.findIndex((l) => l.startsWith(text)) + 1;
    const problems = r.problems.map(brief);
    expect(problems).toContain(
      ".factory/agents/notes.md:1 agent-front-matter expected front matter: a '---' line, YAML, and a closing '---' line",
    );
    expect(problems).toContainEqual(
      expect.stringMatching(
        new RegExp(
          `^\\.factory/agents/triage\\.md:${lineOf("permissions:")} agent-invalid permissions `,
        ),
      ),
    );
    expect(problems).toContainEqual(
      expect.stringMatching(
        new RegExp(
          `^\\.factory/agents/triage\\.md:${lineOf("max_turns:")} agent-invalid max_turns `,
        ),
      ),
    );
    expect(r.problems.every((p) => p.hint !== undefined)).toBe(true);
  });

  it("reports a name that differs from the file name", async () => {
    const repo = await initialized();
    edit(repo, "agents/plan.md", (t) => t.replace("name: plan\n", "name: planner\n"));
    const r = await validate(repo);
    expect(r.code).toBe(1);
    expect(r.problems.map(brief)).toEqual([
      '.factory/agents/plan.md:2 agent-name-mismatch name is "planner" but the file is plan.md; they must match',
    ]);
  });

  it("compiles the workflows: a broken extends is reported the way compile reports it", async () => {
    const repo = await initialized();
    edit(repo, "workflows/dev.issue-to-pr.yaml", (t) =>
      t.replace("extends: dev.issue-to-pr@1", "extends: dev.issue-to-pr@9"),
    );
    const r = await validate(repo);
    expect(r.code).toBe(1);
    const line =
      readFileSync(path(repo, "workflows/dev.issue-to-pr.yaml"), "utf8")
        .split("\n")
        .findIndex((l) => l.startsWith("extends:")) + 1;
    expect(r.problems.map(brief)).toEqual([
      // The engine refuses it...
      `.factory/workflows/dev.issue-to-pr.yaml:${line} compile-extends-unresolved base template dev.issue-to-pr@9 was not found`,
      // ...where validate's own check only warns, as it can't check what the base would provide.
      expect.stringContaining(`.factory/workflows/dev.issue-to-pr.yaml:${line} extends-unresolved`),
    ]);
  });

  it("compiles the workflows: what only the engine checks, such as an agent's task profile", async () => {
    const repo = await initialized();
    edit(repo, "agents/implement.md", (t) =>
      t.replace("max_turns: 150\n", "max_turns: 150\nprofile: bugfix-small\n"),
    );
    const r = await validate(repo);
    expect(r.code).toBe(1);
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]).toMatchObject({
      severity: "error",
      code: "compile-unknown-profile",
      message: "task profile bugfix-small is not defined in .factory/profiles/",
      file: ".factory/workflows/dev.issue-to-pr.yaml",
      pointer: "/spec/stages/3/profile",
    });
    // The overlay patches implement, so the problem is at its id there.
    const line =
      readFileSync(path(repo, "workflows/dev.issue-to-pr.yaml"), "utf8")
        .split("\n")
        .findIndex((l) => l.includes("- id: implement")) + 1;
    expect(r.problems[0]?.line).toBe(line);
  });

  it("leaves a factory with no agents and no agent workflow alone (verify-only)", async () => {
    const repo = tempRepo(BUN_REPO);
    repos.push(repo);
    await runAsync(["init", "--verify-only", "--no-editor"], {
      cwd: repo.dir,
      remoteUrl: () => undefined,
    });
    const r = await validate(repo);
    expect(r.problems).toEqual([]);
    expect(r.files.some((f) => f.includes("/agents/"))).toBe(false);
  });
});
