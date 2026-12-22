/**
 * `factory validate`'s workspace leaves the resource catalog (`.factory/resources/`, P2-36) out:
 * its bundle manifests aren't configuration, so they get no "unrecognized file" warning.
 */
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadWorkspace } from "../src/workspace.ts";
import { type TempRepo, tempRepo } from "./repos.ts";

const repos: TempRepo[] = [];
afterEach(() => {
  for (const repo of repos.splice(0)) repo.dispose();
});

describe("the workspace and the resource catalog", () => {
  it("skips .factory/resources/, and still warns about a stray YAML file elsewhere", () => {
    const repo = tempRepo({
      ".factory/resources/bundles/review/bundle.yaml": "skills: [review]\n",
      ".factory/stray/notes.yaml": "hello: world\n",
    });
    repos.push(repo);
    const ws = loadWorkspace(join(repo.dir, ".factory"));
    const files = ws.problems.map((p) => p.file);
    expect(files.some((f) => f?.includes("resources/"))).toBe(false);
    expect(files.some((f) => f?.includes("stray/notes.yaml"))).toBe(true);
    expect([...ws.otherFiles].some((f) => f.startsWith("resources/"))).toBe(false);
  });

  it("does not skip a real .factory/community/ directory", () => {
    // Only examples/community/ (standalone recipes) is excluded; a user's own
    // .factory/community/ is configuration and must stay visible to plan/validate.
    const repo = tempRepo({
      ".factory/community/notes.md": "# notes\n",
      ".factory/community/stray.yaml": "hello: world\n",
    });
    repos.push(repo);
    const ws = loadWorkspace(join(repo.dir, ".factory"));
    expect(ws.otherFiles.has("community/notes.md")).toBe(true);
    expect(ws.problems.map((p) => p.file).some((f) => f?.includes("community/stray.yaml"))).toBe(
      true,
    );
  });
});
