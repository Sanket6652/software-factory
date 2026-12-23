# CI

CI lives in [`.github/workflows/ci.yml`](../.github/workflows/ci.yml). `bun run ci` runs the regular test suites unsharded and runs the local hooks whose tools and inputs are available.

## Pull request scope

Every PR starts CI and reports `CI passed`. Detection compares the checked-out
merge tree against its base after verifying both parents. A depth-two checkout
provides the trees. Rename detection is disabled so both the removed and added
paths count. Missing history, an empty diff, unknown paths and changes spanning
multiple scopes default to full CI. Pushes to main always use full CI.

All scopes run Biome, workspace import checks, actionlint, the full history
secret scan and the PR sign-off check. [The allowlist](../scripts/ci/pr-scope.ts)
selects the remaining jobs.

| Scope | Changes | Additional checks |
| --- | --- | --- |
| `docs` | Listed prose files only | None |
| `web` | Web source, tests, public assets or affectUI notice inputs | Typecheck, shard coverage, notices, licenses, both app test runners and Vite |
| `mobile` | Mobile app, source or tests | Typecheck, shard coverage, notices, licenses and both app test runners |
| `deploy` | Static site Vercel configuration | JSON validation, Linux and Windows release archives and smoke tests |
| `full` | Everything else, including CI, shared packages, lockfiles and executable docs | All regular shards, integrations and Linux and Windows release builds, including the web app |

Listed prose can accompany a scoped change. Keep test inputs such as
`docs/quickstart.md`, the credentials matrix and decision records out of the
prose allowlist. A missing root README requires full CI because the archive
includes it.

[Mobile CI](../.github/workflows/mobile-ci.yml) exports iOS and Android bundles
on matching PRs and pushes to main. Automatic runs use the regular CI checks
for lint, typechecking and tests. A manual mobile run includes those checks
itself. Mobile CI is separate from the required aggregate.

## Jobs

| Job | What it checks | Runs | Script or command |
| --- | --- | --- | --- |
| `detect` | PR scope and available hooks | always | `scripts/ci/pr-scope.ts`, `scripts/ci/detect-hooks.sh` |
| `workflows-lint` | Syntax and expressions in the workflow files (actionlint) | always | `scripts/ci/workflows-lint.sh` |
| `secret-scan` | Secrets in the full git history (gitleaks, pinned) | always | `scripts/ci/secret-scan.sh` |
| `lint` | Biome over the whole repo | always | `bun run lint` |
| `typecheck` | TypeScript for the workspaces and for `scripts/ci`, plus test file coverage | full, web, mobile | `bun run typecheck`, `bun run typecheck:ci`, `node scripts/ci/test-shards-check.ts` |
| `ui-check` | No affectUI Pro code: the lock records only free (MIT) items and no file under `apps/web/src` carries the Pro notice | full, web, mobile | `bun run ui:check` |
| `test-node` | Vitest on Node 24, four shards | full | `node scripts/ci/test-shard.ts node N/4` |
| `test-bun` | Bun's own runner, three shards | full | `node scripts/ci/test-shard.ts bun N/3` |
| `app-check` | Focused app tests on Node and Bun, plus Vite for web | web, mobile | `bun run test "apps/$APP/"`, `bun test "./apps/$APP/"`, `bun run web:build` |
| `release-build` | Run packaging and installer tests on Linux and Windows, build Linux x64 and both Windows ZIPs, and smoke-test the extracted x64 archive on each host | full, deploy | `bun test scripts/release/packaging.test.ts scripts/release/installer.test.ts`, `bun scripts/release/build.ts` and `FACTORY_SMOKE_SKIP_DOCKER=1 bun scripts/release/smoke.ts` |
| `license-check` | Every installed dependency has an allowed license | full, web, mobile | `bun run license:check` |
| `store-postgres` | Store tests against a Postgres service container | full, hook | `scripts/ci/store-postgres.sh` |
| `factory-binary` | The compiled `factory` binary runs | full, hook | `scripts/ci/factory-binary-smoke.sh` |
| `factory-net` | `gofmt`, `go vet` and `go test` for `go/factory-net` | full, hook | `scripts/ci/factory-net-test.sh` |
| `cel-wasm` | `gofmt`, `go vet` and `go test` for `go/cel-wasm` (the CEL engine's Go side, including the cost estimator for `dyn` operands) | full, hook | `scripts/ci/cel-wasm-test.sh` |
| `sandbox-suite` | Docker and SSH sandbox conformance on Node and Bun, plus Linux cross-UID preview | full, hook | `scripts/ci/sandbox-suite.sh` (wraps `packages/sandbox/fixtures/check.sh`) |
| `gateway-stack` | The gateway stack (P0-08) on Docker, its tests on Node and Bun, and the mutation check | full, hook | `scripts/ci/gateway-stack.sh` (wraps `spikes/gateway/run.sh --mutations`) |
| `redteam` | Docker red-team suites on Vitest and Bun, in parallel matrix jobs | full | `REDTEAM_SUITE=1 bun run test packages/redteam` and `REDTEAM_SUITE=1 bun test packages/redteam`, after building `factory-net` |
| `dco` | Every commit in a pull request has a DCO sign-off from its author | pull requests | `scripts/ci/dco-check.sh` |
| `ci-passed` | Fails if any job above failed or was cancelled | always | inline `jq` check |

Branch protection on `main` requires the GitHub Actions check `CI passed`. It depends on all matrix jobs, so a failure in any shard or runtime fails the aggregate check. The gate requires successful detection, common checks and the selected test jobs. It permits intentional skips, including `dco` on a push, and rejects failures and cancellations in any job.

Setup shared by the jobs lives in [`.github/actions/setup-workspace`](../.github/actions/setup-workspace/action.yml): Node 24 from `.nvmrc`, Bun 1.4.5, a cache of Bun's install cache keyed on `bun.lock`, and `bun install --frozen-lockfile`.

The workflow runs on pushes to `main` and on every pull request. Its `permissions` are `contents: read`. A new run cancels the run it supersedes for the same PR or branch. No job uses a secret.

## Test discovery

Add a regular `*.test.ts` file under an existing workspace test directory. Vitest
discovers files through [`vitest.config.ts`](../vitest.config.ts). Bun scans
`packages`, `apps`, `spikes/harness-isolation` and `spikes/harness-driver`.
[`scripts/ci/test-shard.ts`](../scripts/ci/test-shard.ts) applies the sandbox
manifest as exclusions and uses each runner's native `--shard` option.
For four-way Vitest runs, the sequencer in `vitest.config.ts` then moves the
GitHub and adjunct recovery files to shard 1 and serve-workers to shard 3.
Their measured run times made shards 2 and 4 the slowest in 27 of 30 runs
on Dec 10–12, 2026. Recheck timings after large suite changes or shard count
changes. Other shard counts use native assignments. The coverage check compares both runners' full file
sets and verifies that every file belongs to its intended job.
[`scripts/ci/test-shards.json`](../scripts/ci/test-shards.json) supplies the
indices to both the workflow and the coverage check. To resize a matrix, update
its shard count and list every index from 1 through that count.

Each shard and the sandbox job install Go from `go/factory-net/go.mod` and
restore the cache keyed on `go/factory-net/go.sum`. The warm-up builds
`./cmd/factory-net` with output directed to `/dev/null`, so dependency
compilation happens before timed hooks in `serve-workers`, the red-team policy
tests, and the sandbox job's Docker worker route tests. Keep
`go/factory-net/bin/factory-net` absent and `FACTORY_NET_BIN` unset in these jobs.
The hooks must exercise building their own binary in a temporary directory.

For tests that need the Docker daemon or SSH fixture, also add the repo-relative
path to [`scripts/ci/sandbox-test-files.txt`](../scripts/ci/sandbox-test-files.txt).
The two sandbox jobs run concurrently on separate hosts. Each sets
`SF_SANDBOX_RUNNER` to `node` or `bun`, starts its own SSH fixture, exports
`SANDBOX_REFERENCE_TESTS=1` and the `SANDBOX_SSH_*` settings, and runs that
file list serially. Locally the default is `both` with one shared fixture. The shard jobs retain
access to Docker. The checker runs the sandbox launcher in report-only mode and
compares the reported paths from both runner invocations with the manifest. It
scans each test and follows relative imports up to three levels for fixture
gates and Docker or SSH calls. The Linux cross-UID preview runs separately
after the sandbox runner image has been built.

The sandbox job pulls the pinned MCP gateway image before launching the fixture.
The fixture sets `MCP_UP_SUITE=1` for both CLI MCP test files. For a local run,
cache the image identified by `PINNED_GATEWAY_IMAGE` in
[`packages/mcp-gateway/src/supervisor.ts`](../packages/mcp-gateway/src/supervisor.ts)
before running the sandbox suite.

When a test imports an unrelated utility from a helper that also contains
Docker or SSH setup, record the reviewed exception in
[`scripts/ci/sandbox-exempt.txt`](../scripts/ci/sandbox-exempt.txt) as
`path/to/test.ts # reason`. The gateway credentials test uses a private
Docker stub and imports the red-team tree scanner. Its exemption applies
only to commands inferred from imported helpers. The checker still looks
for fixture gates and direct Docker or SSH calls, and verifies the test's
assignment to one shard on each runner. To exempt one-argument calls that
construct fixture data, insert the helper name between the path and `# reason`.
Re-review an exemption whenever the exempt file's imports change.

Postgres, the gateway stack and the `REDTEAM_SUITE=1` Docker cases use their
dedicated jobs. Vitest and Bun have separate red-team matrix jobs so each gets
its own Docker daemon and 25-minute limit.

The sandbox job runs SSH preview conformance on both Vitest and Bun. Run it
locally with `bash scripts/ci/sandbox-suite.sh`, which enables
`SF_P2_41_SSH_PREVIEW=1` through the SSH fixture launcher.

The lead runs these opt-in suites separately:

- `MCP_GATEWAY_SUITE=1 bun packages/mcp-gateway/test/docker-suite.ts` runs the
  standalone MCP gateway stack with its cached fixture images.
- `REDTEAM_FINDINGS=1` is reserved for reproducing recorded findings when a
  review supplies a case.

When adding a test-suite gate, register it in
[`scripts/ci/sandbox-coverage.ts`](../scripts/ci/sandbox-coverage.ts) and record
which job or lead-run command enables it.

## Hooks

A hook is a check for code that other tasks are still building. It switches on when its code exists, which `scripts/ci/detect-hooks.sh` decides.

| Hook | Switches on when | Needs | Status |
| --- | --- | --- | --- |
| `store_postgres` | `packages/store/package.json` exists (P0-02) | `SF_TEST_POSTGRES_URL`, set by the job's Postgres service | on |
| `factory_binary` | `packages/cli/package.json` exists (P0-11) | entry at `packages/cli/src/index.ts` (override with `FACTORY_ENTRY`) | on |
| `factory_net` | `go/factory-net/go.mod` exists (P0-07) | Go from `go/factory-net/go.mod` | on |
| `sandbox_suite` | `packages/sandbox/fixtures/check.sh` exists (P0-06, P0-17) | Docker with Compose v2, OpenSSH client (`ssh`, `ssh-keygen`), Node 24 | on |
| `gateway_stack` | `spikes/gateway/run.sh` exists (P0-08) | Docker with Compose v2, `curl`, Bun, Node 24 | on |

Locally, a hook whose code exists but whose input is missing (no `SF_TEST_POSTGRES_URL`, no `gitleaks`, no Docker) is skipped with a message. In CI the same gap fails the job, because CI sets `CI=true`. The Docker hooks check their tools in their own script before they hand over to the suite, because the suite's own script exits 0 when Docker is missing.

### When the Docker suites run

`sandbox-suite` and `gateway-stack` run in full CI, including every push to
`main`. Both depend on shared packages and the lockfile. The gateway stack
mounts `packages/broker` and runs the unit tests of `packages/broker` and
`packages/model-proxy`. A path filter would need to cover those dependencies.

The sandbox suite publishes its sshd fixture on an ephemeral `127.0.0.1` port (P1-29; it passes the port to the tests as `SANDBOX_SSH_PORT`). The gateway suite binds fixed ports `59000`–`59041`. Containers are named `sf-p0-17-*` and `sf-p0-08-*`, all on `127.0.0.1`. Each job runs on its own runner, so there is no clash in CI. `bun run ci` runs them one after the other, and it must: the gateway's mutation check edits broker source while the sandbox suite reads it.

### Adding a hook

1. Pick the marker: a file or directory that exists only once the feature exists. Add a line to `scripts/ci/detect-hooks.sh`.
2. Write `scripts/ci/<name>.sh`. Start with `cd` to the repo root, then exit 0 with a `skipped` message when the marker is missing. Then run the real checks. Run them under `bun` or `bunx`, which are available in every job.
3. Add a job to `ci.yml`: `needs: detect`, `if: needs.detect.outputs.scope == 'full' && needs.detect.outputs.<key> == 'true'`, the setup action, and the script. Add the job to the `needs:` list of `ci-passed`.
4. Add the step to `STEPS` in `scripts/ci/run-ci.ts` with `hook: "<key>"`, so `bun run ci` runs it too.
5. Update the table above.

Keep the hook's inputs (service URLs, tokens) in the job's `env:`. Never put a real credential there.

## Running locally

Prerequisites:

```sh
source ~/.nvm/nvm.sh && nvm use   # Node 24, as CI uses
bun install
```

Then:

```sh
bun run ci                      # every step, in CI order; exit 1 if any step failed
```

`bun run ci` runs every step even after a failure, so you get the full list. A summary prints at the end.

To run one piece:

| Command | Does |
| --- | --- |
| `bun run lint` | Biome check (`bun run format` writes the fixes) |
| `bun run typecheck` / `bun run typecheck:ci` | TypeScript for the workspaces / for `scripts/ci` |
| `bun run ui:check` | No affectUI Pro code in `apps/web` |
| `bun run test` / `bun run test:bun` | Vitest on Node / `bun test` |
| `bun run web:build` | Vite build of `apps/web` |
| `bun run license:check` | Licenses of installed packages (after `bun install`) |
| `bun run secrets:scan` | gitleaks over the git history (needs gitleaks, see below) |
| `bun run workflows:lint` | actionlint over the workflows (needs actionlint, see below) |
| `bash scripts/ci/store-postgres.sh` | Store tests, with `SF_TEST_POSTGRES_URL` set |
| `bash scripts/ci/factory-binary-smoke.sh` | Compile and smoke-test `factory` |
| `bash scripts/ci/factory-net-test.sh` | Go checks for `go/factory-net` |
| `bash scripts/ci/cel-wasm-test.sh` | Go checks for `go/cel-wasm` |
| `node scripts/ci/test-shards-check.ts` | Compare native shard discovery with the unsharded suites and check the sandbox file list |
| `bash scripts/ci/sandbox-suite.sh` | Targeted Docker and SSH sandbox conformance on both runners (needs Docker running) |
| `bash scripts/ci/gateway-stack.sh` | Gateway stack and mutation check (about 160 s; needs Docker running) |

Before running the TypeScript suites locally, build the helper used in the
binary tests with `(cd go/factory-net && go build -o bin/factory-net ./cmd/factory-net)`.
To reproduce a CI shard, run `node scripts/ci/test-shard.ts node 1/4` or
`node scripts/ci/test-shard.ts bun 1/3`. The unsharded commands use the full
test selection. To skip daemon-detected Docker tests during an unsharded
local run, set `DOCKER_HOST=unix:///tmp/sf-no-docker.sock` with `CI` unset.

### Tools that aren't in the repo

`secrets:scan` and `workflows:lint` need pinned binaries. Install them without root:

```sh
bash scripts/ci/install-gitleaks.sh      # into ~/.local/bin (GITLEAKS_INSTALL_DIR to change)
bash scripts/ci/install-actionlint.sh    # into ~/.local/bin (ACTIONLINT_INSTALL_DIR to change)
```

Both check the release archive against a SHA-256 pinned in the script. They cover Linux x64 and macOS arm64. Homebrew's `gitleaks` and `actionlint` also work.

### Postgres for the store hook

Once `packages/store` exists, point the hook at a database you own:

```sh
SF_TEST_POSTGRES_URL=postgres://factory:<your-local-password>@127.0.0.1:55432/factory_test bun run ci
```

Use the port range for your task from `docs/phase-0/plan.md`. Never put a real password in a committed file.

## Pinned versions

- Actions are pinned by commit SHA, with the tag in a trailing comment. Current pins: `actions/checkout` v7.0.1, `actions/setup-node` v7.1.0, `actions/setup-go` v7.1.0, `actions/cache` v6.1.0, `oven-sh/setup-bun` v2.2.0. They were resolved from the tags on 2026-11-24.
- Bun is pinned to 1.4.5, the same as `packageManager` in `package.json`. Node comes from `.nvmrc`.
- gitleaks 8.30.1, actionlint 1.7.12 and OSV-Scanner 2.7.1, each checked against a SHA-256 in its install script. govulncheck v1.11.0 is pinned in `scripts/ci/vuln-scan.sh` and verified through the Go checksum database.
- The Postgres service is `postgres:17-alpine`, pinned by digest.

To bump an action, resolve the new tag to its commit, update the SHA and the comment, and run `bun run workflows:lint`. To bump gitleaks, actionlint or OSV-Scanner, update the version and both checksums in the install script (take them from the release's checksums file).

## Dependency updates and vulnerability scan

[Dependabot](../.github/dependabot.yml) opens one grouped PR a week per ecosystem: GitHub Actions (workflows, the composite setup action and `action/`), Docker base images in every directory with a Dockerfile, the Go modules in `go/factory-net` and `go/cel-wasm`, and `bun.lock`. Updates keep the SHA and digest pins.

The [vulnerability scan](../.github/workflows/vuln-scan.yml) runs every Monday and on demand. It runs govulncheck over both Go modules, each with the Go its CI job uses, and OSV-Scanner over `bun.lock` and the Go modules. Findings open an issue labeled `security`, or add a comment to the one already open. To run it locally (needs Go and `osv-scanner` on PATH):

```sh
bash scripts/ci/vuln-scan.sh go go/factory-net linux amd64
bash scripts/ci/vuln-scan.sh go go/cel-wasm js wasm
bash scripts/ci/vuln-scan.sh osv     # findings are written to ./vuln-report.md
```

## Open PR limit

The [PR limit workflow](../.github/workflows/pr-limit.yml) enforces rule 5 of [CONTRIBUTING.md](../CONTRIBUTING.md): an outside contributor keeps at most two pull requests open. A PR over the limit is closed, labeled `pr-limit-queued` and gets a comment. When one of the author's PRs is merged or closed, their oldest queued PR is reopened. Owners, members, collaborators and bots are not limited. To exempt a PR (an approved stacked series), add the `keep-open` label and reopen it. To drop a PR from the queue, remove `pr-limit-queued`. The workflow runs on `pull_request_target` and never checks out or runs PR code.

## Licenses

`license:check` reads the `license` field of every package under `node_modules`, including nested copies. It allows MIT, Apache-2.0, BSD-2/3-Clause, ISC, 0BSD, MIT-0, CC0-1.0, Unlicense, BlueOak-1.0.0, Python-2.0 and MPL-2.0. An `OR` expression passes if any side is allowed, and an `AND` only if both are. Three kinds of result fail:

- **incompatible**: GPL, LGPL, AGPL, SSPL, BUSL, non-commercial Creative Commons, and similar.
- **review**: any other license not on the allow list.
- **unknown**: no license field at all.

To accept a package after a review, add it to `EXCEPTIONS` in `scripts/ci/license-check.ts` with the reason. The list is empty today.

Vendored code is not in `node_modules`. The affectUI components in `apps/web/src/components/ui/` are covered by [`THIRD_PARTY.md`](../THIRD_PARTY.md). The check fails only if that directory exists and `THIRD_PARTY.md` doesn't list it.

## Secrets

Nothing in CI needs a secret. No affectUI key exists or is needed: the repository vendors only free (MIT) affectUI items, and `ui:check` fails if Pro code comes back. The Postgres password in the workflow belongs to a throwaway service container that is destroyed after the job.

Secret scanning runs in its own job with full history (`fetch-depth: 0`), because a key committed and later removed still leaks.

## What was verified and what wasn't

Verified locally on macOS arm64, Node 24.22.3, Bun 1.2.15:

- `bun run ci` ends with every step passing, and the hooks skipped because their code doesn't exist.
- `actionlint` (pinned 1.7.12) reports no problems in `ci.yml` or in the composite action.
- The store, factory-binary and factory-net hooks run their real checks against throwaway fixtures, then the fixtures were removed. The factory-binary fixture showed a macOS signature issue, now handled.
- `gitleaks` 8.30.1 scans the full history with no findings.
- The Postgres service image starts and passes the `pg_isready` health check used in the job.

Phase 1 (P1-10), verified locally on macOS arm64 with Node 24.22.3, Bun 1.4.5, Docker Desktop 29.9.3 and actionlint 1.7.12:

- `bash scripts/ci/sandbox-suite.sh` passes in about 100 s. With the Docker and SSH suites on, Vitest reports 755 passing (698 without them), and the containers and network are removed afterwards.
- `bash scripts/ci/gateway-stack.sh` passes in about 155 s. The mutation check kills 35 of 35 mutations, and no containers or `.run` directory are left.
- The store and core tests pass on Node and on Bun, with and without `SF_TEST_POSTGRES_URL`. Postgres (`postgres:17-alpine`, the digest the job uses) gives 44 passing on each runner for `packages/core`, and the store package's migrate test passes on both runners against Postgres.
- `actionlint` reports no problems in `ci.yml`.

Not verified:

- ~~The workflow has not run on GitHub Actions.~~ It has run on every push to `main` since 2026-11-24, including the Postgres service and the `ci-passed` check.
- Phase 2 Wave 5 shard and targeted sandbox timings on the two-CPU GitHub runners still need measurement. Anonymous Docker Hub pulls on shared runners can be rate-limited.
- The Linux install paths of gitleaks and actionlint have only been checked against their published checksums, not run on a Linux machine.
- The license check has not been run against a package set with a real GPL dependency. Its logic was checked with probes only.

## Open questions

1. **Postgres env var name.** The hook reads `SF_TEST_POSTGRES_URL`. P0-02 may prefer another name. If it changes, update `store-postgres.sh` and the job's `env:` together.
2. **Postgres port in CI.** The job binds the service to `127.0.0.1:5432`. Locally the plan's range is 55432. The two don't need to match, because the URL comes from the job.
3. **`factory` entry point and smoke check.** The default entry is `packages/cli/src/index.ts`, and the smoke test only runs `--help`. P0-11 should replace that with real commands such as `validate examples/`, and say whether `--help` should exit 0.
4. **Go integration tests.** The `factory-net` hook runs unit tests only. Tests that need Docker or Headscale should get their own job with their own switch.
5. ~~**MPL-2.0 is allowed.**~~ Confirmed by the owner on 2026-11-24. `lightningcss`, pulled in by Vite, is MPL-2.0, file-level copyleft that we use unmodified.
6. **License check reads `node_modules`, not `bun.lock`.** It depends on `bun install` having placed every package. A lockfile-based check would be stricter; it would need a tool that reads `bun.lock`.
7. **macOS binary re-sign.** `factory-binary-smoke.sh` ad-hoc re-signs the compiled binary on Darwin, because Bun 1.2.15's output was SIGKILLed on this machine. ADR-0007 found Bun 1.4.5 fixes it, and the repo now requires 1.4.5; the re-sign stays as a harmless fallback. CI runs on Linux, so this is local-only.
8. **Dependency updates.** No Dependabot or Renovate config is in place. Action SHA pins will go stale until one exists. That config is outside this task's lane.
9. ~~**Branch protection.**~~ Done on 2026-11-24: `main` requires `CI passed`. Admins can still push directly in an emergency.
