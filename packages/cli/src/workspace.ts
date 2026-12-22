import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { RESOURCE_CATALOG_DIR } from "@agentrail/workflow";
import type { Problem } from "./problems.ts";
import { isRecordKind, KINDS, type Kind, type RecordKind } from "./seams.ts";
import { locate, parseSource, parseSources, type SourceFile, typedData } from "./source.ts";
import { isRec, type Rec, str } from "./util.ts";

/** One loaded YAML file. */
export interface DocEntry {
  /** Display path, such as `.factory/gates/tests.yaml`. */
  file: string;
  abs: string;
  src: SourceFile;
  /** The kind implied by where the file lives. */
  dirKind: Kind | undefined;
  /** The kind the file declares, when it is a known one. */
  kind: Kind | undefined;
  /** The parsed document. Only meaningful when it is a mapping. */
  data: unknown;
  /** The same document with integer literals as `bigint` (see `typedData`). */
  typed: unknown;
  /** Which document in the file this is (files of runtime records can hold several). */
  index: number;
  /** `metadata.name`, when present. */
  name: string | undefined;
  /** True when the YAML parsed without errors. */
  parsed: boolean;
}

export interface Workspace {
  /** Absolute path of the `.factory` directory. */
  root: string;
  /** Display name of the root, relative to its parent: `.factory`. */
  rootDisplay: string;
  entries: DocEntry[];
  /** Everything that isn't a YAML document we load, for example `rubrics/code.md`. */
  otherFiles: Set<string>;
  problems: Problem[];
  /**
   * True when one file was given rather than a `.factory` directory. Only what the file itself
   * defines can be resolved, so checks against other files are skipped.
   */
  single: boolean;
}

const DIR_KINDS: Record<string, Kind> = {
  workflows: "WorkflowTemplate",
  gates: "Gate",
  approvals: "ApprovalPolicy",
  profiles: "TaskProfile",
  runners: "Runner",
  pools: "Pool",
  routers: "ModelRouter",
  benchmarks: "BenchmarkSuite",
};

/**
 * Directories of runtime records. A repo never has them; example and fixture sets do. Their
 * documents have no `kind`, so the directory (or, under `read-models/`, the file name) gives it.
 */
const RECORD_DIRS: Record<string, RecordKind> = {
  events: "Event",
  "work-items": "WorkItem",
  manifests: "ArtifactManifest",
};
const READ_MODELS: Record<string, RecordKind> = {
  "inbox-items": "InboxItem",
  "run-summaries": "RunSummary",
  "evidence-card": "EvidenceCard",
  "evidence-cards": "EvidenceCard",
};

/**
 * The kind a file's location implies. A `.factory/` nested inside the one being checked is a
 * repo overlay on the templates around it (examples/overlay/.factory): its files are read as if
 * they sat at the top, so `extends:` resolves against the enclosing workflows.
 */
function kindForPath(rel: string): Kind | undefined {
  const parts = rel.split("/");
  const inner = parts.slice(parts.lastIndexOf(".factory") + 1);
  if (inner.length === 1 && inner[0] === FACTORY_FILE) return "Factory";
  const first = inner[0] as string;
  if (inner.length > 1 && DIR_KINDS[first]) return DIR_KINDS[first];
  if (inner.length > 1 && RECORD_DIRS[first]) return RECORD_DIRS[first];
  if (inner.length === 2 && first === "read-models") {
    return READ_MODELS[(inner[1] as string).replace(/\.ya?ml$/i, "")];
  }
  return undefined;
}

export const FACTORY_FILE = "factory.yaml";

export type FindResult = { ok: true; root: string } | { ok: false; error: string };

/**
 * Finds the `.factory` directory. With an explicit path: the path itself if it is a `.factory`
 * directory or holds `factory.yaml`, otherwise its `.factory` child. Without one: the nearest
 * `.factory` at or above the current directory.
 */
export function findFactoryDir(arg: string | undefined, cwd: string): FindResult {
  if (arg !== undefined) {
    const p = resolve(cwd, arg);
    if (!existsSync(p)) return { ok: false, error: `no such directory: ${arg}` };
    if (!statSync(p).isDirectory()) return { ok: false, error: `not a directory: ${arg}` };
    if (basename(p) === ".factory" || existsSync(join(p, FACTORY_FILE)))
      return { ok: true, root: p };
    const child = join(p, ".factory");
    if (existsSync(child) && statSync(child).isDirectory()) return { ok: true, root: child };
    return { ok: false, error: `no .factory directory found in ${arg}` };
  }
  let dir = resolve(cwd);
  for (;;) {
    const candidate = join(dir, ".factory");
    if (existsSync(candidate) && statSync(candidate).isDirectory())
      return { ok: true, root: candidate };
    const parent = dirname(dir);
    if (parent === dir)
      return { ok: false, error: "no .factory directory found here or in any parent directory" };
    dir = parent;
  }
}

/**
 * Every file under `dir`. Two top-level directories are left out:
 * `.factory/resources/`, the git catalog of task profiles' resources (P2-36), which is not
 * configuration and which the resolver reads; and `community/` at the top of a workspace
 * that is not itself a `.factory/` directory, which holds standalone community recipes
 * (`examples/community/<recipe>/.factory/...`, each validated on its own with
 * `factory validate examples/community/<recipe>`), not part of the enclosing workspace.
 * Without the exclusion a recipe's files would merge into the parent workspace, colliding
 * with its names and breaking its file inventory. A real `.factory/community/` directory
 * is the user's own configuration and is loaded like any other.
 */
function listFiles(dir: string, top = true): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const abs = join(dir, name);
    if (statSync(abs).isDirectory()) {
      if (
        !(
          top &&
          (name === RESOURCE_CATALOG_DIR || (name === "community" && basename(dir) !== ".factory"))
        )
      )
        out.push(...listFiles(abs, false));
    } else out.push(abs);
  }
  return out;
}

function toPosix(p: string): string {
  return sep === "/" ? p : p.split(sep).join("/");
}

export function loadWorkspace(root: string): Workspace {
  const rootDisplay = basename(root);
  const entries: DocEntry[] = [];
  const otherFiles = new Set<string>();
  const problems: Problem[] = [];

  for (const abs of listFiles(root)) {
    const rel = toPosix(relative(root, abs));
    const display = `${rootDisplay}/${rel}`;
    const isYaml = /\.ya?ml$/i.test(rel);
    if (!isYaml) {
      otherFiles.add(rel);
      continue;
    }
    const dirKind = kindForPath(rel);
    if (dirKind === undefined) {
      problems.push({
        severity: "warning",
        code: "unrecognized-file",
        message: `YAML file is not in a directory \`factory validate\` reads (${Object.keys(DIR_KINDS).join(", ")}), so it was skipped`,
        file: display,
        line: null,
        column: null,
      });
      continue;
    }
    loadFile(abs, display, dirKind, entries, problems);
  }
  return { root, rootDisplay, entries, otherFiles, problems, single: false };
}

/**
 * One file on its own, such as an invalid fixture. Its kind is `kind` when given, else the
 * document's `kind:` field. `display` is how the file is named in the output.
 */
export function loadSingleFile(abs: string, display: string, kind: Kind | undefined): Workspace {
  const entries: DocEntry[] = [];
  const problems: Problem[] = [];
  let dirKind = kind;
  if (dirKind === undefined) {
    const { src } = parseSource(display, readFileSync(abs, "utf8"));
    const data = src.doc.errors.length === 0 ? src.doc.toJS() : undefined;
    dirKind = KINDS.find((k) => isRec(data) && k === data.kind);
  }
  loadFile(abs, display, dirKind, entries, problems);
  return {
    root: dirname(abs),
    rootDisplay: dirname(display),
    entries,
    otherFiles: new Set(),
    problems,
    single: true,
  };
}

function loadFile(
  abs: string,
  display: string,
  dirKind: Kind | undefined,
  entries: DocEntry[],
  problems: Problem[],
): void {
  const text = readFileSync(abs, "utf8");
  const multi = isRecordKind(dirKind);
  const parsedFile = multi
    ? parseSources(display, text)
    : (() => {
        const one = parseSource(display, text);
        return { srcs: [one.src], problems: one.problems };
      })();
  for (const p of parsedFile.problems) {
    problems.push({
      severity: p.severity,
      code: p.code,
      message: p.message,
      file: display,
      line: p.pos.line,
      column: p.pos.column,
    });
  }
  parsedFile.srcs.forEach((src, index) => {
    const parsed = src.doc.errors.length === 0;
    const data = parsed ? src.doc.toJS() : undefined;
    const declared = isRec(data) ? str(data.kind) : undefined;
    const kind = multi ? dirKind : KINDS.find((k) => k === declared);
    const meta = isRec(data) && isRec(data.metadata) ? data.metadata : undefined;
    entries.push({
      file: display,
      abs,
      src,
      dirKind,
      kind,
      data,
      typed: parsed ? typedData(src) : undefined,
      index,
      name: meta ? str(meta.name) : undefined,
      parsed,
    });
  });
}

/** Entries of one kind, by the directory they live in. */
export function entriesOf(ws: Workspace, kind: Kind): DocEntry[] {
  return ws.entries.filter((e) => e.parsed && e.dirKind === kind && isRec(e.data));
}

export function at(entry: DocEntry, path: ReadonlyArray<string | number>, at?: "key" | "value") {
  return locate(entry.src, path, at);
}

export type { Rec };
