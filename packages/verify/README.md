# @agentrail/verify

Verify-only mode (architecture plan §5.5, Milestone 1a "Verify"): the factory's gates on a pull request that any agent or person opened, with the result on the PR as a check run, the evidence card.

`createPullRequestVerifier(deps)` is the one implementation of `VerifyPullRequest` (`src/contract.ts`, owned by the lead). Three callers share it: `factory gate run --pr N`, the GitHub Action in [`action/`](../../action), and `factory up`'s PR poller (P1-13).

```ts
import { baseConfigLoader, createPullRequestVerifier, sourceVerifyLog } from "@agentrail/verify";

const verify = createPullRequestVerifier({
  github,                                   // @agentrail/github client; checks: write to publish
  loadConfig: baseConfigLoader(loadFactoryConfig, { localRepo, gitAuth }),
  log: sourceVerifyLog(coreSource),         // or memoryVerifyLog() in tests
  verifier: { isolation: "docker", gitAuth },
});
const result = await verify({ repo: "acme/web", number: 913 }, { signal });
```

## The pipeline, step by step

1. **Read the PR.** Its state first: a closed or merged PR is `skipped: closed`. Then `readPullRequest` (packages/github) builds the `Change` and its `ChangeReader`. A draft is `skipped: draft`. When the caller passes `target.headSha` (the poller passes what it saw) and the head has moved, it is `skipped: head_moved`.
2. **Ids** (`src/ids.ts`, the shared identity rules in `src/contract.ts`): the work item is `w_<32 hex>` of `sha256("<host>/<owner>/<name>#<number>")`. A verify-only run is one per *open period* of the PR: the first period's run is `r_` + the same digest; after the k-th reopen it is `r_` + 32 hex of `sha256("…#<number>@<k>")`. k is the number of `reopened` events on the PR's issue timeline (`countReopens` in `src/periods.ts`), so a laptop and an Action agree. If the forge answers 404 for the timeline, k comes from this store (the first period whose run hasn't ended) and `onWarning` says so; any other timeline failure is an error.
3. **Load `.factory/` from the base revision, never the head** (`deps.loadConfig`), on every verification: a new base is a new artifact version, verified under that base's configuration, and the intake source must still admit the PR before an earlier result is reused. `baseConfigLoader` copies `.factory/` at `change.base.sha` into a temporary directory, from a local repository that already has the commit (an Actions checkout) or by a shallow fetch of that one commit from the clone URL, with Git's ambient configuration, prompts, redirects and replacement objects (`GIT_NO_REPLACE_OBJECTS`) off. Only regular files are written. `factory gate run` parses the directory with `factory validate`'s own loader (`packages/cli/src/gate-config.ts`: schemas, references, CEL, `extends:`); a base that doesn't validate is an error, never a weaker gate set. No `.factory/` at the base is `skipped: no_matching_source`.
4. **Match intake** (`src/intake.ts`): the sources with `type: github.pull_request`, in order. A PR matches on any listed label (case-insensitive) or any author glob (`*`, `?`; `[bot]` is literal). A source with neither list matches every PR. Admission is per source over `intake.admission`: `ignore_bots` defaults to true, so agent PRs need `ignore_bots: false`. `requester_roles` is not checked for PRs (verifying writes only a check run, and adding a label already needs triage access). A source's `when` (CEL) is evaluated with the injected `cel` evaluator after its filter matches and before admission, over `pr` (`draft`, `baseRef`, `headRef`, `isFork`, `labels`, `author`) and `event` (`type`, `source`); it matches only when the result is exactly `true`. `pr.draft` is always false here, because drafts are skipped in step 1. A source with an unknown filter field, with `when` but no evaluator, or whose `when` fails to compile or evaluate is skipped, with the reason in the detail. No match is `skipped: no_matching_source`; a match that admission turns down is `skipped: admission_rejected`.
5. **Resolve the workflow** (`src/resolve.ts`): `name` or `name@version` (highest version without one). A verify workflow has exactly one stage, of kind `gate`. Each gate name resolves to the workflow's inline `spec.gates` first, then `.factory/gates/<name>.yaml`; `resolveGate` (packages/gates) gives its definition digest and timeout (the spec's, else the engine default of 10 minutes). The runner is the stage's, then the workflow's `defaults.runner`, then factory.yaml's; every runner named must exist.
6. **Take the run lock** (`src/lock.ts`). Calls sharing a log take turns in one process. A plan with an Agentrail simulation and persistent state also takes a per-run SQLite writer lock before reading history. The next verifier sees the previous pass and can reuse it.
7. **Read the run so far** (`src/state.ts`): its status, the artifact it tracks now and every one it has seen, every pass with its results and whether it was settled, waivers and inconclusive decisions. A run that has ended while the PR is open (the reopen isn't on the timeline yet) is an error to retry.
8. **Finish owed work.** A pass that completed (`gate.pass_completed` is in the log) but whose `stage.completed` or settling status change is missing, because a verification was interrupted, is settled now from its logged results. Nothing already in the log is appended again.
9. **Reuse an earlier pass** when one completed for this artifact version with the same *pass key*, unless `options.rerun` is set (`[]` re-runs every gate; `["tests"]` re-runs that gate and reuses cached results for the rest). The key is 32 hex digits (128 bits) of a digest over the plan's `configDigest` and `changeInputsDigest(change)` (title, body, draft flag, work item, author, labels), carried in the pass id: a corrected title or a new label is verified again. Reuse first puts the run back on that pass: a return to an earlier version is recorded as `artifact.recorded` again, and the status becomes that pass's own. Then its card is published (step 13), finishing a check run an interruption left open. The answer is `skipped: already_verified`; `onEvidenceCard` gets the card with that pass's outcome.
10. **Lifecycle up to `verifying`**, appended in one go:
    - first time only: `work_item.created` (requester = the PR author, `bot` or `user`; source `github.pull_request`) and `run.created` (template pinned by name, version and digest; `configDigest` over the workflow, its gates and runners). The work item's append key names its content, so a retry after an interruption between the two restates it instead of conflicting with the first attempt's receipt;
    - a different version than the run tracks: `artifact.recorded` (`change`, `git/pull_request`, the PR's git pointer; `supersedes` the version it replaces);
    - `run.status_changed` → `verifying` (`verify_only` the first time, `new_artifact_version` after a push or a retarget, `rerun` when asked, `inputs_changed` when the metadata or the base configuration changed), unless it is already `verifying`;
    - `stage.started` (`kind: gate`, runner, isolation). Each verification is one attempt of the stage. The pass id is `<run>.p<attempt>.<key>-<nonce>`.
11. **Check run** "Factory gates" started `in_progress` on the head SHA, with `external_id` = the pass id (which starts with the run id), so two PRs sharing a head commit can be told apart and a later verification can find it (`deps.checkRuns`, default on). If GitHub refuses (no `checks: write`, a fork's read-only token), the verification goes on and `onWarning` says so.
12. **Gate pass**: `runGatePass` with `trigger: verify_only`, the recorded waivers and decisions, and every evaluator (`src/evaluators.ts`):
    | Tier | Kinds | From |
    |---|---|---|
    | static | `builtin.protected_paths`, `builtin.diff_limits`, `builtin.dedupe`, `builtin.changed_files_match_intent`, `policy` | @agentrail/gates; dedupe's lookup is "one run per PR" |
    | execution | `command`, `builtin.fail_to_pass`, `builtin.secret_scan` | @agentrail/verifier, Docker by default, `local` on request |
    | external | `builtin.required_checks`, `external_check` | @agentrail/github |
    | judge | `llm_judge` | @agentrail/judge, only when `deps.judge` (model catalog + model-proxy access) is given |

    Without `deps.judge`, `llm_judge` gates get an evaluator that returns `error` ("No judge model is configured"): an advisory judge is recorded and doesn't block; a soft_mandatory one fails closed. With it, a judge's `pass_when` is evaluated with @agentrail/cel over `verdict`, `confidence` and `findings` (`celPassWhen`), and an expression that doesn't compile is an `error` before any model call. Every `gate.*` event is appended before the next one is made; if the log refuses one, the pass stops. The engine caches a gate's result by definition digest, artifact hash, base SHA and, for gates that can read the change's metadata (every tier but execution), `changeInputsDigest`.
13. **Lifecycle after the pass**: `stage.completed` (not for an inconclusive pass, which waits on a person), then `run.status_changed` from `verifying`:

    | Pass outcome | Status | Reason | Waiting on |
    |---|---|---|---|
    | satisfied | `awaiting_approval` (the approval is a person merging on GitHub) | `gates_satisfied` | `deps.maintainers` |
    | failed | `blocked`, `blocked.gate` = the gate it stopped at | `gate_failed` | the PR author |
    | error | `blocked` | `gate_error` | `deps.maintainers` (the workflow maintainer owns a broken gate) |
    | inconclusive | `awaiting_input` | `gate_inconclusive` | `deps.maintainers` |

    The deadline is `waitingDays` (7) out. `change.resolved` ends the run (merged → `succeeded`, closed → `rejected`) through `resolvePullRequest`/`resolveRun` (`src/resolution.ts`); the poller (P1-13) or an Action on `pull_request: closed` reports it. A resolution already in the log is recognized whoever reports it again, and `resolvePullRequest` ends the run of the period that was open.
14. **Evidence card** (`src/card.ts`): the pass's rows bound to the artifact hash, the files with protected ones marked, the diff stat, cost and time, validated against `evidence-card.schema.json`. The rows are folded from the run's events by the same rules as the server's projection (`evidenceRows`), so `evidenceHash` is the same on the check run and in the web app, and a card can be rebuilt from the log alone. The check run is completed with the card's summary and annotations (resuming from the annotation count GitHub acknowledged) and a conclusion from the pass outcome and each gate's enforcement (`conclusionOf`: `failure` for a failed or errored pass, `action_required` for an inconclusive one, `neutral` for a satisfied pass with an advisory gate that didn't pass, else `success`). A forge failure here is a warning; the next verification of that version finishes it. `onEvidenceCard` hands the card to the caller.

Every event the pipeline appends validates against `events.schema.json`: `memoryVerifyLog` refuses one that doesn't, and `sourceVerifyLog` appends through `coreSource`, which validates too. Appends carry idempotency keys (`verify:<run>:…`, `verify:<pass>:…`), and the pipeline decides what to append from what the log already holds, so a retry neither repeats a fact nor conflicts with the receipt of an earlier attempt.

`VerifyResult` is `{ ok: false, error }` only for infrastructure trouble (GitHub unreachable, a base `.factory/` that doesn't validate, a broken workflow, a pass the log stopped). Failing gates are `verified` with `outcome: "failed"`.

## What a repository adds

`.factory/factory.yaml`, an intake source:

```yaml
intake:
  sources:
    - id: verify_prs
      type: github.pull_request
      filter:
        labels: ["factory:verify"]
        authors: ["claude[bot]", "copilot-swe-agent[bot]"]
      admission: { ignore_bots: false }
      workflow: verify.pull-request
```

`.factory/workflows/verify.pull-request.yaml`, one gate stage: see [`examples/workflows/verify.pull-request.yaml`](../../examples/workflows/verify.pull-request.yaml) (protected paths, diff limits, secret scan, tests, fail-to-pass, required checks, an advisory judge). A runner for the execution gates, such as [`examples/runners/factory-ci.yaml`](../../examples/runners/factory-ci.yaml) (Bun 1.4.5 and Node 24, built from [`action/runner/Dockerfile`](../../action/runner/Dockerfile) with both base images pinned by digest). Runner images need Python 3.12+ (the sandbox's process wrapper).

## `factory gate run`

```sh
factory gate run --pr 913 [--repo acme/web] [--ledger-out ledger.jsonl] [--state-dir .factory-local] \
  [--isolation docker|local] [--head <sha>] [--rerun] [--app <slug>] [--json]
```

- `--repo` defaults to the `origin` remote of the repository you're in.
- Auth: `GITHUB_TOKEN` against `GITHUB_API_URL` (default `https://api.github.com`; `GITHUB_SERVER_URL` names the web host). An Actions token can create check runs with `checks: write`. Without it, a GitHub App stored by `factory github-app create` (P1-11's credential store); `--app` picks one when several are stored. Git fetches get the same token as `Basic x-access-token:…`, and only for the forge's own origin; it never enters the sandbox.
- Events go to `--state-dir`'s SQLite store (the `factory up` one), else an in-memory store that is gone when the command ends. With a state directory, evidence goes to `<state-dir>/evidence/sha256-<hex>`.
- `--ledger-out` writes the run's ledger entry as JSONL (`exportJsonl`). When `GITHUB_RUN_ID` is set, its provenance is `{ kind: "github_action", repo, workflowRunId, workflowRunAttempt, url }` and the node is `gha-<run id>-<attempt>`.
- With `GITHUB_STEP_SUMMARY` set, the evidence card is also written to the job summary.
- The judge is wired only when `FACTORY_JUDGE_PROXY_URL`, `FACTORY_JUDGE_PROXY_TOKEN` (a model-proxy run token, never a vendor key) and `FACTORY_JUDGE_CATALOG` (JSON: `[{"vendor":"openai","model":"gpt-6.2"}]`) are all set.

| Exit code | Meaning |
|---|---|
| 0 | Satisfied, or skipped (no matching source, admission, draft, closed, head moved) |
| 1 | A mandatory gate failed: the change is wrong |
| 2 | Usage: a bad command line, no repository, no credentials |
| 3 | A gate kept erroring, a mandatory gate is inconclusive, or verification itself failed |

An `already_verified` head exits with its earlier outcome's code, so re-running a job doesn't turn a red check green.

`factory ledger import <file> [--state-dir <dir>]` imports such a file into the local store (default: the `factory up` state directory) as `ledger.entry_imported` events on the `ledger:import` stream, through `planImport`: only entries that change the ledger are appended, keyed by their content, so importing a file twice changes nothing. Bad lines are reported and skipped (exit 0); a file with nothing readable exits 1.

## The GitHub Action

[`action/action.yml`](../../action/action.yml) is a composite action: it sets up Bun 1.4.5, installs this repository's workspace, optionally builds the runner image (`runner-dockerfile`), runs `factory gate run --pr <the triggering PR>` with `GITHUB_TOKEN`, exposes the exit code as `outputs.exit-code`, and uploads the ledger JSONL as the artifact `factory-ledger-<pr>-<run id>-<attempt>` (also on failure). Actions are pinned by commit SHA with the tag in a comment.

[`action/examples/factory-gates.yml`](../../action/examples/factory-gates.yml) is the workflow a repository copies. It uses `pull_request_target`, so the workflow, the checkout and the action come from the base branch and a PR can't edit the job that judges it; permissions are `checks: write` and reads. Don't add steps that check out or run the PR's head there, and don't use `isolation: local` with that trigger.

## Security rules

- **Configuration from the base.** `.factory/` is read at `change.base.sha` and nowhere else; the head's `.factory/` is never parsed. A PR that edits `.factory/` is verified with the base's gates, and the default `protected_paths` set includes `.factory/**`. The judge reads its rubric at the base too (packages/judge).
- **No credentials in the verifier sandbox.** The GitHub token is used by the host-side Git fetch (an `http.extraHeader` in the fetch's own environment) and the REST client. The Docker sandbox gets the tracked tree as a tar, with no Git metadata, no network (`--network none`) and only the runner's own environment. Local isolation passes only `PATH`, but runs on the host: use it for trusted code or a throwaway CI machine only.
- **Fail closed.** A base `.factory/` that doesn't validate, a workflow that isn't one gate stage, a gate or runner that doesn't exist, or an intake rule this version can't read is an error or a non-match, never a pass. A gate kind without an evaluator fails closed in the engine.
- **One writer per run.** `withRunLock` serializes calls sharing a log. For simulation plans, `factory up` and `factory gate run --state-dir` sharing the same state directory also take turns across processes. The lock uses a separate SQLite file per PR run, so unrelated PRs can progress independently. Closing the connection or exiting the process releases the lock.

## Tests

```sh
bunx vitest run packages/verify packages/cli/test/gate.test.ts
bun test packages/verify packages/cli/test/gate.test.ts
CI=true bunx vitest run packages/verify/test/docker.test.ts   # Docker required
docker ps -a --filter name=sf-p1-12- --format '{{.Names}}'     # nothing left behind
```

- `pipeline.test.ts`: the real engine and the local verifier against the fake GitHub and a local fixture repository. A labeled PR passes, with a successful check run, the exact lifecycle event sequence (each validated against the catalog) and a pending verify-only ledger entry; a protected path fails and blocks as `gate_failed`; a PR that edits `.factory/` to drop a gate is verified with the base's gates; unmatched, admission-rejected, draft, closed and moved-head PRs are skipped and record nothing; a re-run is `already_verified` unless `rerun`; a push is a new artifact version that supersedes the first; a base without `.factory/` is skipped and a broken workflow is an error; an advisory judge without a model is an error that doesn't block; a refused check run is a warning.
- `fixes.test.ts`, against SQLite receipts and the server's projection: one evidence hash for the check run and the API (with gates the pass never ran, a rerun, a satisfied pass), a retargeted base verified again with each check run's `external_id`, a reopened PR's new run from the timeline, a timeline that can't be read, overlapping calls serialized, the forge conclusion by enforcement, and the judge's `pass_when`.
- `test/review/`: the P1-R1a review's proofs (VER-01 to VER-05, VER-07, GATE-01, CARD-01, CARD-02, EVD-01). VER-06 (packages/verifier) and LED-02 (packages/ledger) stay skipped until those lanes fix them.
- `docker.test.ts`: the same pipeline in Docker (`sf-p1-12-verifier-*` containers), a passing and a failing PR, no container left. It skips visibly without Docker and fails without it when `CI=true`.
- `intake-resolve.test.ts`, `git-tree.test.ts`: matching, admission, resolution, and reading the base tree (never the head, local or fetched, symlinks skipped).
- `packages/cli/test/gate.test.ts`: `factory gate run` with validate's real loader: exit codes 0, 1, 2, 3, the ledger file with Action provenance, the job summary, a state directory (`already_verified` keeps the earlier code, `--rerun` re-verifies), the repo from the origin remote, App credentials, and the `factory ledger import` round trip (twice is once, a bad line is reported).
