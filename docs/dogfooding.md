# Dogfooding: the factory builds this repository

Release 0.1's exit test is two weeks of the factory working on this repository: at least 50 runs from a labelled issue to a merged pull request. This page is the owner's runbook for it.

## What's prepared, and why it does nothing yet

- **`.factory/`** has the agent workflow next to the verify-only configuration:
  - an issue intake source (an issue labelled `factory`, by someone with write access);
  - `workflows/dev.issue-to-pr.yaml`, version 2 of the built-in workflow, with this repository's gates, runner, models, limits and solo approvals;
  - the three agents in `agents/`, the shipped defaults plus a short section on this repository;
  - `runners/agent.yaml`;
  - a longer `policy/protected-paths.txt`, which both workflows read.
- **`action/runner/Dockerfile.agent`** builds the agent runner image: the toolchain, the installed dependencies, git, Python 3.13 and the `claude` CLI 2.1.332.
- **`packages/cli/test/dogfood-config.test.ts`** keeps the configuration valid. It checks that the configuration validates and compiles, and that it simulates to a merge.

None of it runs on its own. Nothing reads the agent workflow in `.factory/` until the owner runs `factory up --agents` with the GitHub App installed, and an issue carries the `factory` label. Until then:

- the label doesn't exist;
- no GitHub workflow uses `.factory/` (the 1a Action examples aren't in `.github/workflows/`);
- CI only runs the test above.

`.factory/` can sit on `main` safely.

## Switch it on, in order

Items marked **(owner)** need the owner's approval or the owner's account.

1. **(owner) Approve live Claude Code runs.** Each run spends real money on the owner's Anthropic account. These limits are in `.factory/workflows/dev.issue-to-pr.yaml` and `.factory/factory.yaml`; confirm or change them first:

   | Limit | Value |
   |---|---|
   | Dollars per run | $10 |
   | Agent time per run | 45 minutes (time waiting for a person doesn't count) |
   | Gate retries per run | 2 |
   | Dollars per day | $40 (recorded, not enforced in 0.1: watch spend in the web app) |
   | Runs at once | 2 |

   The models are Claude Sonnet 5.5 for triage, and Claude Opus 5.5 for plan and implement.

   **There is no token cap to configure.** `factory up` gives every run a fixed cap of 50,000,000 tokens.
2. **(owner) `ANTHROPIC_API_KEY`** goes only in the environment of the shell that starts `factory up`. Read it at a hidden prompt (step 7), or start `factory up` through a password manager's run wrapper. Never write it into a file, `.env`, `.factory/` or a command line, where it would land in shell history. The model proxy holds it in memory; sandboxes never see it.
3. **(owner) A price table**, so the model proxy enforces the dollar caps. Without one, the proxy enforces only the token cap, though the `claude` CLI still stops at the run's remaining dollars by its own count. Save this as `.factory-local/prices.json` (git ignores it), after you check the numbers against Anthropic's pricing page. They are list prices in USD per million tokens, from November 2026:

   ```json
   {
     "anthropic/claude-opus-5-5": { "inputPerMTok": 4, "outputPerMTok": 20, "cacheReadPerMTok": 0.2, "cacheWritePerMTok": 5 },
     "anthropic/claude-sonnet-5-5": { "inputPerMTok": 2, "outputPerMTok": 10, "cacheReadPerMTok": 0.1, "cacheWritePerMTok": 2.5 },
     "*": { "inputPerMTok": 4, "outputPerMTok": 20, "cacheReadPerMTok": 0.2, "cacheWritePerMTok": 5 }
   }
   ```

   **Why the `"*"` entry.** `factory up` also loads the built-in `dev.issue-to-pr@1`, which this repository's version 2 extends. Its agent stages name no model, so without a fallback price, startup warns `max_cost_usd is set on dev.issue-to-pr@1, which has agent stage(s) without an explicit model and no "*" fallback price`. That warning is about the built-in workflow, not this repository's runs, which name every model. The `"*"` entry, at Opus 5.5's price, silences it and prices any model the table doesn't name.
4. **(owner) The GitHub App.**
   1. Create it: `bun packages/cli/src/bin.ts github-app create --org agentrail-co --preset 1b`.
   2. Install it on `agentrail-co/software-factory` only.
   3. Check that the App has **Issues: Read and write**. The `1b` preset asks for it, because the factory comments on issues: it explains a rejected label, and keeps one status comment per run. An App created before this preset changed asks only for read; raise it in the App's settings and accept the new permission on the installation.
5. **(owner) Branch protection on `main`.** It already requires `CI passed` (docs/ci.md); keep that. The App has to be able to merge:
   - allow squash merges (the factory squashes);
   - if pushes to `main` are restricted, add the App;
   - if you require an approving review, approve on GitHub (the factory reads GitHub reviews as approvals too).
6. **Build what `factory up --agents` needs.** This needs Docker, is local, and needs no approval. Run it from the root of a clean checkout of `main`:

   ```sh
   bun install && bun run web:build                                   # the web app
   (cd go/factory-net && go build -o bin/factory-net ./cmd/factory-net)  # the git proxy
   docker build -f go/factory-net/Dockerfile.gateway -t agentrail-egress-gateway:local go/factory-net
   docker build -f action/runner/Dockerfile.agent -t agentrail-agent-runner:software-factory .
   docker build -f action/runner/Dockerfile -t agentrail-factory-ci:bun1.4.5-node24 .   # verifier
   ```

   - **Which runner image does what.** Agents, and the gates on their changes, run in the agent runner image. The verifier image (`factory-ci`) is for `--verify` and the 1a Action.
   - **Rebuild both runner images** when `bun.lock` changes on `main`.
   - **Docker memory.** Each agent sandbox takes 4 CPUs and 8 GB. Give Docker at least 16 GB for two runs at once, or lower `resources` in `runners/agent.yaml`.
   - **The gate commands are tested.** `bun run lint`, `typecheck`, `test` and `test:bun` pass in the agent image with no network, in about 7 minutes in all.
   - **gitleaks.** The `secret_scan` gate pulls its pinned gitleaks image the first time it runs.
7. **(owner) Start the factory** from that checkout. It reads `.factory/` from the directory it starts in, so pull `main` and restart it after a configuration change.

   ```sh
   read -rs ANTHROPIC_API_KEY && export ANTHROPIC_API_KEY
   bun packages/cli/src/bin.ts up --agents --owner <your GitHub login> --prices .factory-local/prices.json
   ```

   - **The key.** The first line waits for you to paste the key and press Enter. Nothing shows as you paste, and the key stays out of your shell history. It lasts until you close the terminal. A password manager's run wrapper, which puts the key in one process's environment, works too.
   - **A restart applies configuration to new runs only.** A run keeps the workflow, gates and limits it started with. Raising `max_cost_usd` and restarting doesn't help a run that is already over it.

   - **Why `--owner` matters.** It makes your label, your GitHub reviews and your web-app actions one person. Without it you can't approve your own plan: the plan approval goes to whoever labelled the issue.
   - **Read the startup warnings.** There should be none about prices, a missing model key or a pool.
8. **(owner) Create the `factory` label** on the repository. No issue can start a run before it exists.
9. **The first issue.** This is a suggestion: a small bug whose fix comes with a regression test. For example: a function in one package that returns the wrong value for an edge case, where the issue says what the right value is. The agent writes a test that fails before the fix and passes after it. That's what `fail_to_pass` checks, so the run can reach your review.

   **Don't start with a docs-only change.** The workflow always runs `fail_to_pass`, and a change with no new or changed test file makes it **inconclusive**. It is `soft_mandatory`, so the run then waits for a person to settle it: open the run's **Gates** tab, press **Resolve gate…** on `fail_to_pass`, pick pass or fail and write a reason of at least 10 characters. In solo mode the owner may settle a `soft_mandatory` gate even on an issue they labelled; the reason is recorded on the run. **Re-run gate** gives the same result. In team mode, someone other than the requester with gate rights (a maintainer or an admin) settles it.
   1. Label it `factory`.
   2. Follow the run in the web app.
   3. Approve the change in the web app. If `CI passed` is still running, the coordinator waits and retries the merge with the approved head.

**An approval before `CI passed` is green waits for it.** The coordinator retries the direct merge once a minute for up to 60 minutes. Each attempt targets exactly the head you approved. If CI fails, the wait expires, or the head or base moves, the run fails at the merge step. A new head requires a new approval.

## Pause and stop

- **Stop `factory up`** (Ctrl+C):
  - intake and review polling stop;
  - running agent attempts are stopped and handed back;
  - their sandboxes are stopped, and the runs' model tokens are revoked.

  Nothing is lost: the event log stays in `.factory-local/`. The next `factory up --agents` picks each run up where it was. An interrupted attempt starts again from its last saved state, and what it pushed to the run's branch is kept. The money it had spent still counts against the run. Approvals keep waiting.
- **Remove the label** from an issue, or delete it from the repository, so that no new run starts. A run that has already started goes on; removing the label doesn't cancel it.
- **Cancel a run** with the Cancel action on its page in the web app. An open pull request stays open; close it on GitHub.
  - **Not while it is applying.** The factory refuses to cancel a run while it is writing to GitHub. That includes an approved merge that is waiting for required checks (up to 60 minutes) or for a merge queue (up to a day). To stop a pending merge, close the pull request on GitHub (or, in a merge queue, remove it from the queue). The factory sees that at its next poll and blocks the run, and then Cancel works.
  - **Try again** applies only to a blocked run. After a gate failure, it is refused: guide the agent, re-run the gate, waive it, or cancel. A run over its dollar cap can't go on; cancel it, and open a new issue (labelling the same issue again doesn't start a second run).
- **To stop for good:**
  1. stop `factory up`;
  2. delete the label;
  3. suspend or uninstall the App.

  `.factory/` can stay; it's inert again.

## What to record for the exit criteria

The factory keeps a ledger entry per run in `.factory-local/`. The web app's **Insights** screen (`/insights`) summarizes it, and `GET /api/v0/ledger` returns the entries. `factory ledger` only imports entries (such as the Action's); it doesn't report.

| Measure | Where it's recorded |
|---|---|
| Run count (50+ merged) | Insights: runs, and how many landed. Each entry's `outcome.value`: `accepted_untouched` and `accepted_after_edits` count, `rejected`, `abandoned`, `reverted` and `pending` don't. |
| Time from init to merge | Each entry's `time.wallClockMs` (from the run's creation to its outcome), `time.agentActiveMs` and `time.approvalLatencyMs`; Insights shows their spread. The issue-to-run delay is one intake poll (30 s). |
| Gate failures | Each entry's `gates[]` (failures, fingerprints, flaky tests) and `attempts.retries`; Insights lists the top failure fingerprints and flaky tests. |
| Human interventions | Partly in the ledger: `outcome.decidedBy`, `outcome.edits` (new versions after the first that passed). The rest is only in each run's timeline in the web app: questions answered (`run.input_requested`), request-changes decisions (`approval.decided`), waivers (`gate.waived`), cancels. No counter adds these up yet, so tally them from the run pages. |
| Cost per run | Each entry's `cost.usd`, by model and by stage; Insights shows the total and the cost per accepted change. |

## The optional 1a GitHub Action checks

Turning these on means copying files into `.github/workflows/`, which needs the owner's go-ahead.

- `action/examples/factory-gates.yml` runs the factory's gates (`verify.pull-request`, in a factory-ci verifier built on the runner) on pull requests that the `verify_prs` source admits: those labelled `factory:verify`, or opened by one of the listed agent bots. It publishes them as the **Factory gates** check.
- `action/examples/factory-config.yml` reviews pull requests that change `.factory/**` and posts the **Factory config** check.

How they interact with the agent workflow:

- **The factory's own pull requests skip the Action.** Their author is the App's bot, which isn't in `verify_prs`, and they carry no `factory:verify` label. Their gates already ran in the sandbox before the pull request opened, and `factory up --agents` publishes them as the App's own Factory gates check. Don't add the App's bot to `verify_prs`: the gates would run twice.
- **Agent changes never get the Factory config check.** `.factory/**` is a protected path, so an agent can't change it.
- **Don't make Factory gates a required check** unless every pull request gets one. A person's pull request outside `verify_prs` never does.
- **The protected paths apply to the Action too.** `verify.pull-request` reads the same `policy/protected-paths.txt`, so it also fails other agents' pull requests that touch those paths.
