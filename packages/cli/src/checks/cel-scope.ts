/**
 * Which CEL variables are in scope at each expression, and their types.
 *
 * The types come from the definition itself: the workflow's `params` (typed from their default
 * values), the artifacts declared by earlier stages (from each artifact's `schema`), the runner
 * a gate runs on, the gate kind's result, and the WorkItem schema for `work`. The mapping from
 * JSON Schema and values to CEL types is in @agentrail/cel (`declare.ts`); this file decides what
 * is visible where. The table is in the README ("CEL scopes").
 */
import {
  builtinVariables,
  type CelShape,
  fromJsonSchema,
  fromValue,
  gateResultVariables,
  intersect,
  type SchemaDocument,
  toVariables,
  unify,
} from "@agentrail/cel";
import { loadSchemas } from "@agentrail/contracts";
import type { CelVariables, Kind } from "../seams.ts";
import { hasTemplate, isRec, type Rec, str } from "../util.ts";
import { type DocEntry, entriesOf, type Workspace } from "../workspace.ts";
import type { Effective } from "./extends.ts";

export interface Scope {
  variables: CelVariables;
  /** Why a name isn't in scope, or why a field was left out, keyed by the name. */
  hints: Map<string, string>;
}

type Shapes = Record<string, CelShape>;

/** Everything the scopes are built from, computed once per run. */
export interface ScopeWorld {
  ws: Workspace;
  effective: Map<DocEntry, Effective>;
}

const BUILTIN: { [K in keyof typeof builtinVariables]: CelShape } = builtinVariables;

let workShape: CelShape | undefined;
/** `work` is a WorkItem, as the schema describes it. */
function work(): CelShape {
  if (workShape === undefined) {
    const docs: SchemaDocument[] = loadSchemas().map((s) => ({ id: s.id, schema: s.schema }));
    const entry = docs.find((d) => d.id.endsWith("/work-item.schema.json"));
    workShape = entry ? fromJsonSchema(entry.schema, { base: entry.id, schemas: docs }) : "dyn";
  }
  return workShape;
}

/** What verify intake binds as `pr` for a github.pull_request source (`matchPullRequest`). */
const PULL_REQUEST: CelShape = fromValue({
  draft: false,
  baseRef: "",
  headRef: "",
  isFork: false,
  labels: [""],
  author: "",
});

const runLevel = (): Shapes => ({
  work: work(),
  change: BUILTIN.change,
  risk: BUILTIN.risk,
  run: BUILTIN.run,
});

/** Names the factory binds itself. An artifact with one of these names is read through it. */
const RESERVED = new Set([
  "work",
  "change",
  "risk",
  "run",
  "params",
  "runner",
  "event",
  "approver",
]);

// ---------------------------------------------------------------------------------------------
// Workflows

interface StageInfo {
  stage: Rec;
  /** Artifacts written by the stages that run before this one, in list order. */
  before: string[];
  /** Also counting this stage's own outputs (and, for a loop, its body's). */
  after: string[];
  /** Ids of the loops this stage sits in, outermost first. Each is readable by its id. */
  loops: string[];
}

interface Flow {
  entry: DocEntry;
  spec: Rec;
  typed: Rec;
  stages: Map<string, StageInfo>;
}

const names = (v: unknown): string[] =>
  typeof v === "string" ? [v] : Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];

function indexStages(spec: Rec): Map<string, StageInfo> {
  const out = new Map<string, StageInfo>();
  const produced: string[] = [];
  const walk = (stages: unknown, loops: string[]) => {
    if (!Array.isArray(stages)) return;
    for (const stage of stages) {
      if (!isRec(stage)) continue;
      const info: StageInfo = { stage, before: [...produced], after: [], loops };
      const id = str(stage.id);
      if (id !== undefined && !out.has(id)) out.set(id, info);
      if (stage.kind === "loop") walk(stage.body, id === undefined ? loops : [...loops, id]);
      if (isRec(stage.stage)) produced.push(...names(stage.stage.outputs));
      produced.push(...names(stage.outputs));
      info.after = [...produced];
    }
  };
  walk(spec.stages, []);
  return out;
}

function flowOf(world: ScopeWorld, entry: DocEntry): Flow {
  const eff = world.effective.get(entry);
  const spec = eff?.spec ?? (isRec(entry.data) && isRec(entry.data.spec) ? entry.data.spec : {});
  const typed =
    eff?.typed ?? (isRec(entry.typed) && isRec(entry.typed.spec) ? entry.typed.spec : {});
  return { entry, spec, typed, stages: indexStages(spec) };
}

const flowCache = new WeakMap<ScopeWorld, Map<DocEntry, Flow>>();
function flows(world: ScopeWorld): Flow[] {
  let cache = flowCache.get(world);
  if (!cache) {
    cache = new Map();
    for (const e of entriesOf(world.ws, "WorkflowTemplate")) cache.set(e, flowOf(world, e));
    flowCache.set(world, cache);
  }
  return [...cache.values()];
}
function flowFor(world: ScopeWorld, entry: DocEntry): Flow {
  return flows(world).find((f) => f.entry === entry) ?? flowOf(world, entry);
}

const paramsShape = (flow: Flow): CelShape =>
  fromValue(isRec(flow.typed.params) ? flow.typed.params : {});

/** Declared artifacts and their shapes. An artifact without a `schema` gets a hint instead. */
function artifactShapes(
  flow: Flow,
  visible: readonly string[] | "all",
  hints: Map<string, string>,
  why = "isn't written by a stage that runs before this expression",
): Shapes {
  const out: Shapes = {};
  const declared = isRec(flow.spec.artifacts) ? flow.spec.artifacts : {};
  const seen = new Set(visible === "all" ? Object.keys(declared) : visible);
  for (const [name, decl] of Object.entries(declared)) {
    if (RESERVED.has(name)) continue;
    if (!seen.has(name)) {
      hints.set(name, `artifact ${JSON.stringify(name)} ${why}`);
      continue;
    }
    const schema = isRec(decl) ? decl.schema : undefined;
    if (!isRec(schema)) {
      hints.set(
        name,
        `artifact ${JSON.stringify(name)} declares no \`schema\`, so CEL can't read its fields; add spec.artifacts.${name}.schema`,
      );
      continue;
    }
    out[name] = fromJsonSchema(schema);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Runners

function factorySpec(ws: Workspace): Rec | undefined {
  const f = entriesOf(ws, "Factory")[0];
  return f && isRec(f.typed) && isRec(f.typed.spec) ? f.typed.spec : undefined;
}

function runnerShape(ws: Workspace, name: string): CelShape | undefined {
  const r = entriesOf(ws, "Runner").find((e) => e.name === name);
  if (!r || !isRec(r.typed) || !isRec(r.typed.spec)) return undefined;
  return fromValue({ name: r.name ?? "", ...r.typed.spec });
}

/** stage `runner` → workflow `defaults.runner` → factory.yaml `defaults.runner`. */
function runnerName(ws: Workspace, flow: Flow, stage: Rec | undefined): string | undefined {
  const pick = (v: unknown) => (typeof v === "string" && !hasTemplate(v) ? v : undefined);
  const fromFactory = factorySpec(ws)?.defaults;
  return (
    pick(stage?.runner) ??
    (isRec(flow.spec.defaults) ? pick(flow.spec.defaults.runner) : undefined) ??
    (isRec(fromFactory) ? pick(fromFactory.runner) : undefined)
  );
}

const NO_RUNNER =
  "no runner is known here: set the stage's `runner`, the workflow's `defaults.runner` or factory.yaml's `defaults.runner`";

function addRunner(
  shapes: Shapes,
  hints: Map<string, string>,
  ws: Workspace,
  runnerNames: readonly (string | undefined)[],
) {
  const found = runnerNames.map((n) => (n === undefined ? undefined : runnerShape(ws, n)));
  if (found.length === 0 || found.some((s) => s === undefined)) {
    // A file on its own sees no runner (they live in .factory/runners/, and factory.yaml picks
    // the default): what reads `runner` is checked without knowing its fields.
    if (ws.single) shapes.runner = "dyn";
    else hints.set("runner", NO_RUNNER);
    return;
  }
  const all = found as CelShape[];
  shapes.runner = all.reduce(intersect);
  // Fields only some of the runners define: say so, since "undefined field" alone is puzzling.
  const used = [...new Set(runnerNames)].join(", ");
  for (const path of missing(all.reduce(unify), shapes.runner, "runner")) {
    hints.set(
      path.split(".").pop() ?? path,
      `${path} isn't defined by every runner this runs on (${used})`,
    );
  }
}

/** Dotted paths of record fields in `wide` that `narrow` lacks. */
function missing(wide: CelShape, narrow: CelShape, prefix: string): string[] {
  if (typeof wide !== "object" || Array.isArray(wide)) return [];
  if (typeof narrow !== "object" || Array.isArray(narrow)) return [];
  const out: string[] = [];
  const n = narrow as Shapes;
  for (const [k, v] of Object.entries(wide as Shapes)) {
    const at = `${prefix}.${k}`;
    if (n[k] === undefined) out.push(at);
    else out.push(...missing(v, n[k], at));
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Sites

function stageScope(world: ScopeWorld, flow: Flow, info: StageInfo | undefined, field: string[]) {
  const hints = new Map<string, string>();
  const isLoopUntil = info?.stage.kind === "loop" && field[0] === "until";
  const shapes: Shapes = {
    ...artifactShapes(flow, (isLoopUntil ? info?.after : info?.before) ?? [], hints),
    ...runLevel(),
    params: paramsShape(flow),
  };
  // `loop` is a reserved word in CEL, so a loop's progress is read through its id.
  const loops = [...(info?.loops ?? [])];
  const ownId = str(info?.stage.id);
  if (isLoopUntil && ownId !== undefined) loops.push(ownId);
  for (const id of loops) shapes[id] = BUILTIN.loop;
  if (field[0] === "event") shapes.event = BUILTIN.event;
  if (info?.stage.kind === "wait") {
    delete shapes.calendar;
    if (field[0] === "until" && str(info.stage.calendar) !== undefined) {
      shapes.calendar = { in_window: "bool" };
    }
  }
  addRunner(shapes, hints, world.ws, [runnerName(world.ws, flow, info?.stage)]);
  return { shapes, hints };
}

/** Stages, across the given workflows, whose `gates` or `preconditions` name the gate. */
function gateUses(candidates: readonly Flow[], gate: string) {
  const uses: Array<{ flow: Flow; info: StageInfo }> = [];
  for (const flow of candidates) {
    for (const info of flow.stages.values()) {
      const listed = [
        ...names(info.stage.gates),
        ...names(info.stage.preconditions),
        ...(isRec(info.stage.stage) ? names(info.stage.stage.gates) : []),
      ];
      if (listed.includes(gate)) uses.push({ flow, info });
    }
  }
  return uses;
}

function gateScope(
  world: ScopeWorld,
  own: Flow | undefined,
  gateName: string,
  gate: Rec,
  field: string[],
) {
  const hints = new Map<string, string>();
  const candidates = own
    ? [own]
    : flows(world).filter((f) => !(isRec(f.spec.gates) && gateName in f.spec.gates));
  const uses = gateUses(candidates, gateName);
  const shapes: Shapes = {};
  if (uses.length > 0) {
    // The expression runs wherever the gate does, so it sees only what every use provides.
    const perUse = uses.map(({ flow, info }) => artifactShapes(flow, info.after, new Map()));
    const common = perUse.reduce((acc, s) => {
      const out: Shapes = {};
      for (const [k, v] of Object.entries(acc)) if (s[k] !== undefined) out[k] = intersect(v, s[k]);
      return out;
    });
    Object.assign(shapes, common);
    const first = uses[0] as { flow: Flow; info: StageInfo };
    artifactShapes(first.flow, first.info.after, hints);
    for (const name of Object.keys(perUse[0] ?? {})) {
      if (!(name in common)) {
        hints.set(
          name,
          `artifact ${JSON.stringify(name)} isn't written before every stage that uses this gate`,
        );
      }
    }
    const distinct = [...new Set(uses.map((u) => u.flow))];
    shapes.params = distinct.map(paramsShape).reduce(intersect);
    addRunner(
      shapes,
      hints,
      world.ws,
      uses.map(({ flow, info }) => runnerName(world.ws, flow, info.stage)),
    );
  } else if (own) {
    shapes.params = paramsShape(own);
    addRunner(shapes, hints, world.ws, [runnerName(world.ws, own, undefined)]);
  } else if (world.ws.single) {
    // A gate file on its own: the workflows that use it, and so its params, are in other files.
    shapes.params = "dyn";
    addRunner(shapes, hints, world.ws, []);
  } else {
    hints.set("params", "this gate isn't used by any workflow here, so its params aren't known");
    const d = factorySpec(world.ws)?.defaults;
    const fallback = isRec(d) && typeof d.runner === "string" ? d.runner : undefined;
    addRunner(shapes, hints, world.ws, [fallback]);
  }
  Object.assign(shapes, runLevel());
  if (field[0] === "pass_when") {
    Object.assign(shapes, gateResultVariables[String(gate.kind)] ?? {});
  }
  return { shapes, hints };
}

function approvalScope(
  world: ScopeWorld,
  own: Flow | undefined,
  name: string,
  policy: Rec,
  field: string[],
) {
  const hints = new Map<string, string>();
  const bound = names(policy.binds_to);
  const users = own
    ? [own]
    : flows(world).filter(
        (f) =>
          !(isRec(f.spec.approvals) && name in f.spec.approvals) &&
          [...f.stages.values()].some((i) => i.stage.policy === name || i.stage.approval === name),
      );
  const shapes: Shapes = {};
  if (users.length > 0) {
    // An approval reads the artifacts it binds to.
    const perFlow = users.map((f) =>
      artifactShapes(f, bound, hints, "isn't one this approval policy `binds_to`"),
    );
    const common = perFlow.reduce((acc, s) => {
      const out: Shapes = {};
      for (const [k, v] of Object.entries(acc)) if (s[k] !== undefined) out[k] = intersect(v, s[k]);
      return out;
    });
    Object.assign(shapes, common);
    shapes.params = users.map(paramsShape).reduce(intersect);
  } else if (world.ws.single) {
    // A policy file on its own: the workflows that use it, and so its params, are in other files.
    shapes.params = "dyn";
  } else {
    hints.set("params", "this approval policy isn't used by any workflow here");
  }
  Object.assign(shapes, runLevel());
  if (field.at(-1) === "policy" && field.includes("approvers")) shapes.approver = BUILTIN.approver;
  return { shapes, hints };
}

/** The stage a path inside `spec.stages` belongs to: `spec.stages.2.body.0.when` → that stage. */
function stageAt(data: unknown, path: ReadonlyArray<string | number>) {
  let node: unknown = data;
  let id: string | undefined;
  let rest: string[] = [];
  let i = 0;
  for (; i < path.length; i++) {
    const seg = path[i] as string | number;
    node = Array.isArray(node) ? node[Number(seg)] : isRec(node) ? node[String(seg)] : undefined;
    const isStage =
      typeof seg === "number" &&
      (path[i - 1] === "stages" || path[i - 1] === "body") &&
      isRec(node);
    if (isStage) {
      id = str((node as Rec).id) ?? id;
      rest = path.slice(i + 1).map(String);
    }
  }
  return { id, field: rest };
}

/** The variables in scope for an expression at `path` in `entry`. */
export function scopeAt(
  world: ScopeWorld,
  entry: DocEntry,
  kind: Kind,
  path: ReadonlyArray<string | number>,
): Scope {
  const seg = path.map(String);
  let built: { shapes: Shapes; hints: Map<string, string> };
  const data = isRec(entry.data) ? entry.data : {};
  const spec = isRec(data.spec) ? data.spec : {};
  switch (kind) {
    case "WorkflowTemplate": {
      const flow = flowFor(world, entry);
      const section = seg[1];
      if (section === "risk") {
        // Risk rules may read any declared artifact: classification is redone as they arrive.
        const hints = new Map<string, string>();
        built = {
          shapes: {
            ...artifactShapes(flow, "all", hints),
            work: work(),
            change: BUILTIN.change,
            params: paramsShape(flow),
          },
          hints,
        };
      } else if (section === "intake") {
        // Intake sees the inbound event and the work item it would create.
        built = { shapes: { event: BUILTIN.event, work: work() }, hints: new Map() };
      } else if (section === "stages") {
        const { id, field } = stageAt(data, path);
        built = stageScope(world, flow, id === undefined ? undefined : flow.stages.get(id), field);
      } else if (section === "gates" && seg[2] !== undefined) {
        const gates = isRec(flow.spec.gates) ? flow.spec.gates : {};
        const gate = isRec(gates[seg[2]]) ? (gates[seg[2]] as Rec) : {};
        built = gateScope(world, flow, seg[2], gate, seg.slice(3));
      } else if (section === "approvals" && seg[2] !== undefined) {
        const approvals = isRec(flow.spec.approvals) ? flow.spec.approvals : {};
        const policy = isRec(approvals[seg[2]]) ? (approvals[seg[2]] as Rec) : {};
        built = approvalScope(world, flow, seg[2], policy, seg.slice(3));
      } else {
        built = { shapes: { ...runLevel(), params: paramsShape(flow) }, hints: new Map() };
      }
      break;
    }
    case "Gate":
      built = gateScope(world, undefined, entry.name ?? "", spec, seg.slice(1));
      break;
    case "ApprovalPolicy":
      built = approvalScope(world, undefined, entry.name ?? "", spec, seg.slice(1));
      break;
    case "Factory": {
      const intake = isRec(spec.intake) ? spec.intake : {};
      const sources = Array.isArray(intake.sources) ? intake.sources : [];
      const source = seg[1] === "intake" ? sources[Number(seg[3])] : undefined;
      built =
        seg[1] !== "intake"
          ? { shapes: { work: work() }, hints: new Map() }
          : isRec(source) && source.type === "github.pull_request"
            ? { shapes: { event: BUILTIN.event, pr: PULL_REQUEST }, hints: new Map() }
            : { shapes: { event: BUILTIN.event, work: work() }, hints: new Map() };
      break;
    }
    case "ModelRouter":
      built = {
        shapes: {
          work: work(),
          change: BUILTIN.change,
          risk: BUILTIN.risk,
          stage: fromValue({ id: "", attempt: 1, retry_count: 0, prior_gate_failures: 0 }),
        },
        hints: new Map(),
      };
      break;
    default:
      // TaskProfile `match`, and templates anywhere else: the work item only.
      built = { shapes: { work: work() }, hints: new Map() };
  }
  // Open schema fields are declared `dyn` (P1-09): readable, and type-checked at evaluation time.
  const { variables } = toVariables(built.shapes);
  return { variables, hints: built.hints };
}
