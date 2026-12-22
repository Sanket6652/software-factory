import { afterEach, describe, expect, it } from "vitest";
import { run } from "../src/main.ts";
import type { ValidationReport } from "../src/validate.ts";
import { type TempRepo, tempRepo } from "./repos.ts";

/** `factory validate` declares what verify intake binds for a `github.pull_request` source's `when`. */
describe("an intake source's `when`", () => {
  const repos: TempRepo[] = [];
  afterEach(() => {
    for (const repo of repos.splice(0)) repo.dispose();
  });
  const problems = (source: string) => {
    const repo = tempRepo({
      ".factory/factory.yaml": `apiVersion: factory/v1beta1
kind: Factory
metadata: { name: demo }
spec:
  intake:
    sources:
${source}
  pools:
    laptop: { providers: [{ type: docker, isolation: container }] }
  routing:
    - { default: laptop }
`,
    });
    repos.push(repo);
    const out = run(["validate", ".factory/factory.yaml", "--json"], { cwd: repo.dir });
    return (JSON.parse(out.stdout) as ValidationReport).problems
      .filter((p) => p.code.startsWith("cel-"))
      .map((p) => `${p.code}: ${p.message}`);
  };

  it("sees the pull request and the event on a github.pull_request source", () => {
    expect(
      problems(`      - type: github.pull_request
        when: "!pr.isFork && !pr.draft && pr.baseRef == 'main' && pr.headRef != '' && 'x' in pr.labels && pr.author != '' && event.type == 'github.pull_request'"`),
    ).toEqual([]);
  });

  it("doesn't see work on a github.pull_request source, which verify intake doesn't bind", () => {
    expect(
      problems(`      - type: github.pull_request
        when: "work.repo == 'acme/widgets'"`),
    ).toEqual([expect.stringMatching(/^cel-error: .*undeclared reference to 'work'/)]);
  });

  it("doesn't see pr on another source type", () => {
    expect(
      problems(`      - type: github.issue_labeled
        filter: { label: factory }
        when: "pr.isFork"`),
    ).toEqual([expect.stringMatching(/^cel-error: .*undeclared reference to 'pr'/)]);
  });
});
