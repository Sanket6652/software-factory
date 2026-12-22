# apps/web: the factory UI

The web app `factory up` serves on localhost, composed from the UI items in `src/components/ui/`:
vendored free [affectUI](https://www.affectui.com) items (MIT) and our own components. It follows
[docs/ui/mockups-v0.html](../../docs/ui/mockups-v0.html) and §5.10 of the
[architecture plan](../../docs/architecture-plan.md). Screens talk to one interface, `FactoryClient`
(`src/data/client.ts`), with two implementations:

- **HTTP API v0** (`src/data/http-client.ts`, P1-06 and P1-25): every route and action kind of
  `packages/contracts/src/api.ts`. A verify-only server (Milestone 1a) serves runs, run detail, the
  Inbox's gate asks, the ledger, the two SSE streams and `rerun_gate`; a server that runs agents
  (Milestone 1b) adds decisions, answers, guidance, retry, cancel, waivers, revert, work items with
  the cost estimate, workflows and blobs. The client asks the server which it is (below).
- **Demo fixtures** (`src/data/fixture-client.ts`, P0-16b): a seeded in-memory factory with a live
  script. Its agent runs (`src/data/demo/`) are kept in the API's own shapes and go through the
  same mapping as a server's answers.

## Run it

```sh
bun install                      # at the repo root
source ~/.nvm/nvm.sh && nvm use  # Vite 8 needs Node ≥ 20.19; the repo pins Node 24
bun run --cwd apps/web dev       # http://127.0.0.1:5173
bun run web:build                # production build into apps/web/dist/
```

Which data the app shows:

| How it's opened | Data |
|---|---|
| Served by `factory up` | Same-origin API v0 |
| `bun run --cwd apps/web dev` with `factory up` running | API v0 through the dev proxy: `/api` goes to `127.0.0.1:$FACTORY_PORT` (default 7347, the `factory up` default; or set `FACTORY_API` to an origin). The proxy rewrites Host, and Origin only for requests from the dev page itself, so the server's DNS-rebinding and CSRF checks still hold |
| Nothing answers `/api/v0/health` within 1.5 s | Demo fixtures, with a **demo data** badge in the nav (hover it for the reason) |
| `?data=fixtures` in the URL | Demo fixtures, always |
| `?data=fixtures&team=1` | The demo as a team (Phase 2): roles, the directory, nodes, and runs blocked as `outcome_unknown` and `needs_connection`, and one queued while its connection check can't run |
| `?data=fixtures&node=replica` or `&node=copying` | The team demo answered by a read replica: 12 commits behind, or still copying history |
| A server that answers but refuses who we are (401 without a `factory login` session, 503 `replica_syncing`) | A page that says so and what to do, never the demo data in its place; a replica still copying reloads once it holds the history |

Over the API, the nav shows `local · v<version> · live` (or `reconnecting…`, `offline, retrying`;
a verify-only server adds `· verify-only`). `client.capabilities` is the switch for everything a
server may not have, and `connectHttpClient` sets it from `/health`'s `capabilities` (Wave 8):
`agents` turns on decisions, every action kind the API has, work items, the estimate, workflows,
blobs and the plan review screen; `verify` alone is a verify-only server, which shows no agent
screen or action (Work items and Workflows leave the nav, plan review says it doesn't apply); an
empty list only reads. A server that sends no list (from before Wave 8) is probed as before:
`GET work-items` and `GET workflows`, where a list means agents and a 404 or 501 means
verify-only. `client.ownerId` is the factory's owner: over the API that is `GET me` (solo mode),
in the demo Avery Lin. Bulk approve has no route (every decision carries its own bindings), take over, re-route,
connect and pause have no action yet, and the Review queue, Runners and Connections have no read
model, on any server. Insights reads `GET ledger`.

Tests live in `test/` and run under both runners from the repo root: `bun run test` (Vitest on
Node) and `bun run test:bun`. `bun run check` runs lint, typecheck, the affectUI license check and
both test runs.

A browser check of the agent-run screens (plan review, approvals, a refusal, a question, revert,
the New work item form, every run tab; it fails on any console error) drives headless Chrome on
the demo data. It needs Chrome and a running dev server, so it isn't part of `bun run check`:

```sh
bun run --cwd apps/web dev -- --port 5391 &
BASE=http://127.0.0.1:5391 bun apps/web/scripts/browser-check.ts   # CHROME=<binary> elsewhere than macOS
```

### Things to try

Agent runs (Milestone 1b), all in the demo data (`?data=fixtures`):

- **Plan review** (`/runs/r_a02/plan`): the plan's Markdown from the blob store, one source line
  per row. It is a second version, so the screen shows what was asked for on the first and marks
  the lines that changed; "Changes since version 1" is the line diff. Hover a line and press `+` to
  comment on it. Approve, or Request changes (your line comments go with the comment). The
  decision is bound to the plan's hash.
- **Readiness headline and review** (`/runs/r_a05`): "Ready for review: 7 of 7 required checks
  passed, 1 advisory warning" at the top of the Decision and Gates tabs. Approve it there or from
  its Inbox row (low risk: one click); the bot then applies and merges it. Its Trace tab has the
  agent's transcript by turn, its Sandbox tab the runner, isolation, pool, lease and spend.
- **Refusals**: switch "Acting as" to Marco Rossi, who requested those runs. The Inbox row and
  the run say "Separation of duties: the requester, the agent and the last pusher can't decide
  this", in the server's words, and the buttons are disabled.
- **A question** (`/runs/r_a06`): answer it from the run or the Inbox; the suggested answers fill
  the box.
- **Gates failed and sent back** (`/runs/r_a04`), **blocked on budget** (`/runs/r_a07`: try again,
  guide, cancel; the Sandbox tab shows spend over the estimate and over the $6.00 cost limit),
  **merged** (`/runs/r_a08`: Revert), **reverted** (`/runs/r_a09`), **triage running**
  (`/runs/r_a01`), **implementing** (`/runs/r_a03`).

The states Wave 8's engine added (the Inbox lists them under "Moving on its own"):

- **Stalled** (`/runs/r_a10`): the worker running `implement` stopped renewing its lease. The run
  header says the attempt runs again when a worker is free; the Sandbox tab marks the attempt, and
  the Trace tab says why it has no transcript.
- **Merge queued** (`/runs/r_a11`): approved, and the merge effect answered `queued`. The run stays
  `applying` (it can't be canceled) until the queue merges PR #1077.
- **Verifying live** (`/runs/r_a12`): merged; `post_merge_ci` is watched on the merge commit until
  the window closes.
- **Rolling back** (`/runs/r_a13`): `post_merge_ci` failed after the merge; a revert pull request
  is open for review on the forge (the factory never merges its own revert).
- **Blocked on a failed gate** (`/runs/r_a14`): `fail_to_pass` failed three times, the retries are
  used up. No "Try again" (the engine refuses it): guide the agent, waive the soft-mandatory gate
  (not as the requester), or cancel. The Sandbox tab shows 2 of 2 gate retries used.
- **An inconclusive gate** (`/runs/r_a30`): a docs-only change Avery Lin, the factory's owner,
  labelled, so `fail_to_pass` had no test to compare. In the Gates tab, **Resolve gate…** settles it
  as pass or fail with a written reason. In solo mode the owner may settle a soft-mandatory gate on
  their own run; the team demo keeps separation of duties.
- **A question for the requester** (`/runs/r_a15`): asked of Marco Rossi, who filed the issue. As
  Avery Lin, the factory's owner, you may answer it too, from the run or the Inbox.
- **Transcripts** (Trace tab of any agent run): one per stage attempt, opened and fetched one at a
  time; an attempt still running or stalled says why it has none.
- **Limits** (Sandbox tab, and the run header's `limits:` line): cost, wall-clock time and gate
  retries against the run's budgets.
- **New work item** (Work items → New work item): the estimate, with its range and where the
  numbers come from, comes before "Start the run"; change the request and it must be asked again.
- **Workflows**: the effective workflows, read-only: intake, stages in order, and what each runs.

The older demo runs:

- **Keyboard triage** in Needs you: `J`/`K` move, `A` approves a low-risk row in one keystroke
  (medium and high open the decision view instead), `O` opens, `X` selects. Select a few rows to see
  the guarded bulk approve explain itself.
- **Friction by risk**: approve `#482` (low, one click), `Add a fail_to_pass pre-check` (medium:
  Approve stays disabled until you press `D` and open the diff), and `Bump RDS instance class` (high:
  diff, a typed reason, and a second approver; switch "Acting as" to Jun Kato for the second one).
- **Separation of duties**: switch "Acting as" (bottom of the nav, fixtures only) to Marco Rossi and
  open `#482`: he requested it, so he can't approve it. The Inbox drops it from his Mine view.
- **Stale approvals**: `#471` sits in "Changed since you approved" with its interdiff. Or approve
  `#482`, then ⌘K → "Simulate: agent pushes a new version of #482": the approval is struck out, the
  gates re-run, and the item comes back with an interdiff.
- **Live fanout**: `Speed up CSV parser` opens on its Fanout tab; candidate b5 finishes, a blackboard
  note arrives and the cost ticks.
- **Theme**: the sun/moon button in the top bar, or ⌘K → "Toggle light / dark".
- **Verify-only run**: `PR #934 Evict LRU entries by byte size` (`/runs/r_v913`) opens on Gates:
  the evidence card, then each gate with findings, flaky and cached flags, reproduce commands and
  evidence links. Artifact shows the PR and its diff stat; Decision, Approvals, Sandbox and Trace
  say why they don't apply. Screenshots: `docs/ui/screens/verify-only-*.png`.
- **Rebases and approvals** (§5.5): approve `#482`, then ⌘K → "Simulate: #482 rebased onto main,
  applied cleanly" (the approval carries over; gates re-run) or "… with conflicts" (struck out,
  even though the patch-id is the same).

### Team mode, nodes and replicas (Phase 2, P2-22)

Solo mode is Phase 1 exactly: `GET me` sends no `mode`, every capability stays as the server
offers it, and none of what follows shows. In team mode (`MeResponse.mode: "team"`):

- **Buttons by role.** `model/access.ts` narrows the client's capabilities by `MeResponse.can`
  (or the roles, expanded with ADR-0015's table, when a server sends no `can`): a requester
  steers only their own runs (compared exactly with the run's recorded requester), approvers
  decide and revert, maintainers operate gates and act on anyone's run. A button the role lacks
  isn't shown; where a reason is shown it names the role, not "this server only verifies". The
  server checks every request again; a 401/403/503 `AccessError` reads as a sentence.
- **Team** (`/team`): people, their roles and what they amount to, groups with their repositories
  and budgets. Identities only in the `full` view (`read_restricted`: maintainers and admins).
  Admins are pointed to `factory team`.
- **Nodes** (`/nodes`, maintainers): workers and replicas, connected first, with pools, free agent
  slots and the leases they hold; read again every 10 s.
- **The replica banner**: on a read replica, when it last synced and how many commits behind,
  "still copying history" while `baseline` is `copying`, and a link to the coordinator. A replica
  offers no action at all (every POST answers 403 `read_only_replica`). `GET health` is asked again
  every 15 s on a coordinator or replica, once on a solo server.
- **`outcome_unknown`** (ADR-0018): the run is blocked with the effect's idempotency key, which only
  the block's `run.status_changed` carries (`blocked.effect`). "Check, then retry", from the Inbox
  or the run, sends `retry` with that key: the factory looks it up first and can't do it twice.

- **`needs_connection`** (P2-24): the run names the MCP server (`blocked.connection`). The Inbox's
  "Connect, then check" starts the web Connect flow for that server (below), says the engine checks
  again every 60 s and as soon as a connection changes, and offers "Check again", which sends
  `retry`; `factory connect <server>` stays as the alternative. The run links to the flow too. No
  `connect` run action is sent: it isn't a `RunActionRequest`.
- **`checking_connections`**: a `queued` run whose attempt waits for its connection check reads
  "checking connections" wherever the state is shown, with the server's `detail` (for instance a
  check that can't run yet), and lists under "Moving on its own" in the Inbox.

To try it: `?data=fixtures&team=1`, then switch "Acting as" between Avery (admin), Jun
(maintainer), Priya (approver and requester), Marco (requester) and Sam (viewer); "Show the build
number in the footer" is the `outcome_unknown` run, "Find why checkout p99 latency doubled" the
`needs_connection` one, and "Summarize last week's checkout errors" is checking connections. Add `&node=replica` or `&node=copying` for
the banner. The web client reads its routes from the shared `API_ROUTES` contract.

### Connections, notifications and context (Phase 2 Wave 3, P2-33)

Team mode only; solo mode shows none of it (the solo `/connections` is Phase 1's screen, and
every call answers `NO_TEAM` without a request). The server side is P2-38's; the app follows
`TEAM_API_ROUTES.connect` … `contextRecord` and was built against the fake server and fixtures.

- **Connections** (`/connections`, `?connect=<server>` opens the flow): each configured MCP server
  with your grant and the team's. **The Connect flow** (`components/team/ConnectFlow.tsx`):
  connect for yourself (`work_items.create`) or the team (`connections.manage`), by signing in in
  this browser or with a device code. It reads `connect`'s NDJSON stream (`model/connections.ts`):
  the link it shows must be `https:` (or loopback `http:`), and opens in a new tab with
  `noopener`; a stream that ends before `connected` or `error` failed; closing the dialog aborts
  the request. Wave 3b (P2-F52): "in this browser" is offered only where `ConnectionsResponse.flows`
  lists `browser` (its callback is on the coordinator's own loopback, so only the factory's
  machine); elsewhere the device code, and a refused browser sign-in (403) goes on with the code,
  saying why. Whose grant a run needs is the block's `blocked.connectionScope` (absent: the
  team's), never its sentence; the Inbox and the run's link (`&scope=own|team`) carry it, and the
  flow starts there and says when only an admin can give it. Each server shows whose grant runs use
  (`servers[].grant`), and the copy says plainly when a connection won't unblock the run (an own
  grant on a team-grant server). With no run to go by, someone who may connect both picks one.
  `?data=fixtures&team=1` serves both flows; the fixture client's `connectFlows: ["device"]` is a
  teammate's browser.
- **Notifications** (`/notifications`): web push in this browser. "Turn on" asks for permission
  first (while the click counts), then subscribes with `pushKey`'s VAPID key through the service
  worker (`public/sw.js`) and registers the subscription; the registration id is kept in
  `localStorage` to unregister on "Turn off". "Off" is said only once the browser's subscription
  is gone (read back after unsubscribing) and the factory's registration removed, found again by
  re-registering the endpoint when no id is kept; a failure stays "on" and can be retried. On
  load the screen reconciles with the factory (`reconcilePush`): a registration it removed is
  registered again, and a subscription made with an older key shows as off. The page declares
  Home Screen installation (`public/manifest.webmanifest`, standalone, and the Apple web-app meta
  tags), which iPhone and iPad need for push. Where push can't work the screen says why instead of
  offering the switch: plain HTTP (it needs HTTPS or localhost), no push support, iPhone or iPad
  outside the home screen, notifications blocked, push off on the factory (404 on `pushKey`), a
  replica. The service worker shows only the item's kind and run (the push carries
  `{ runId, itemId, kind }`) and opens the run on a click, after checking the parsed URL is this
  origin and exactly `/` or `/runs/<run id>` (anything else opens the Inbox); it caches nothing.
- **Context** (`/context`, `/context/$recordId`): search with words, kinds, tags, repository,
  path, level, run, and retired or superseded records; a record with its scope, relations, what
  replaced it, its body (Markdown as React elements; only `https:` and `mailto:` links) and every
  revision. Records and revisions an agent wrote (`agent:` or a run) are marked as such.
  Create, revise and retire follow the context permission mapping (`kindAccess`, held equal to
  P2-28's by a test): a note takes requester, a run summary or anything else maintainer. A
  revision names the digest the person read; on `stale_revision` nothing is saved, the form keeps
  the text, shows the revision that is current now, and saves over it only when pressed again.
  That second save waits until the reload has landed and the new revision shows, with every field
  it replaces (title, body, where it applies, tags), and names exactly that revision's digest
  (`writeGate`); a reload in flight or failed holds it, with "Load it again" (P2-F52).

To try it: `?data=fixtures&team=1`, then Connections, Notifications and Context in the nav. In
⌘K, "Simulate: Jun revises the merge-queue decision" makes an open revision stale.

### Milestone 2d: several agents and context (Phase 2 Wave 4, P2-43)

The server side is P2-47's (`TEAM_API_ROUTES.teamPolicy`, `budgets`, `runPreviews`, `runSession`,
`findingsReports`, the ledger's `group`), with the engine's halves from P2-40a/b, P2-41 and P2-44;
the app follows the Wave 4-0 contracts and was built against the fake server (`test/fake-server.ts`)
and the team demo. Every action the viewer's role doesn't allow is hidden, and the reason shown.

- **Fanout** (Wave 3's carried item): a branch's artifacts, attempts and transcripts
  (`stage.branch`) are the branch's. They are never the run's current artifacts, plan, sandbox or
  "what the run produced" (`splitBranchArtifacts`, `branchArtifacts`), and three branches of one
  stage no longer overwrite each other's state and spend. The Fanout tab shows any fanout that
  isn't a scored search branch by branch, with what each produced, as candidates.
- **The Sandbox tab** (ADR-0020): the live session of the attempt running now (`runSession`, SSE,
  through the event streams' reconnect and backoff; no resume, so repeats are dropped by lease and
  `seq` and a jump in `seq` is said), "ended" as soon as the run shows no running attempt; live
  guidance (`guide` with `live`: after the turn, or interrupting it; at most 4,000 characters) for
  the run's steerers only (its requester, a maintainer, an admin; the solo owner); the preview
  opened in a new tab with `rel="noopener noreferrer"`, never in a frame, and only `http(s)` URLs
  as links. The Decision tab's guidance on a running attempt points there.
- **Spawn**: a parent lists the children its spawn stage planned (`spawn.planned`, `childRunIds`)
  with where each stands and what it waits for; a child names its parent and, while
  `waiting_on_dependency`, says nobody needs to act, links the run it waits for, and offers only
  cancel. Such a run isn't an Inbox row.
- **Budgets** (ADR-0019 §6): a run refused at admission shows `blocked.budget` (whose window, the
  limit, spent and held, what the run needs, when the window ends). "Start over budget" (`retry`
  with `overBudget` and a reason of at least 10 characters) is shown only to the window's owner: an
  admin for a group's or the team's window, a maintainer for a workflow's or the repository's.
  No guidance is offered there: no agent has started. `/budgets` lists every window in admission's
  order, and the runs waiting for room.
- **The findings report** (P2-44): the newest is a row of its own at the top of the Inbox (not an
  `InboxItem`); `/findings/$reportId` reads its Markdown blob and renders it as elements.
- **Team policy** (`/policy`): read by everyone in plain sentences; admins edit it as JSON, and a
  save names the version read. `stale_policy` saves nothing, keeps the admin's text, shows the
  version current now, and replaces it only when pressed again; `invalid_policy` lists each problem.
- **Insights by group**: Everyone or one directory group; a group's numbers ask the ledger with
  `group`, so a run of two groups counts in each.

To try it: `?data=fixtures&team=1`. Runs `r_a21` (a partitioned fanout), `r_a22` (a live session
and a preview: act as Marco to guide it, as Sam to only watch), `r_a23` (refused at admission: only
Avery can start it over budget), `r_a24` to `r_a27` (a spawn parent and its children); Team policy,
Budgets and Insights in the nav; the findings report at the top of Needs you. In ⌘K, "Simulate:
another admin sets a new team policy version" makes an open policy edit stale.

### Insights and verify-only runs on real data (P1-14)

- **Insights** is computed from `GET /api/v0/ledger` with `@agentrail/ledger`'s pure functions, in
  the ledger's names and units (P1-04's mapping): `accepted_untouched` (the prototype's
  `merged_untouched`), `accepted_after_edits`, `rejected` (was `closed`), `abandoned` (was
  `no_op`), `reverted`, the new `pending`; milliseconds (were minutes). `model/insights.ts` imports
  the ledger's `insights.ts` file directly, not the package index: the index also exports JSONL
  import, which pulls Ajv and every schema (~300 kB) into the bundle. The fixture client serves
  eight weeks of valid `LedgerEntry` documents, so both sources render the same screen.
- **Gates the pass did not run** (it stopped after a tier with a mandatory failure, §5.5) show as
  "not run" with the engine's reason, found from the run's `gate.pass_started`/`gate.pass_completed`
  events (`notRunGates` in `data/contract-map.ts`): the contract's `GateRow` has no such state.
- **Verify-only runs** say where the PR stands on GitHub: a passing run in `awaiting_approval` is
  "waiting for someone to merge it on GitHub" (that merge is the approval); a resolved one says
  it was merged or closed, by whom and when, and whether it was reverted later (`change.resolved`,
  `change.reverted`). Re-run is hidden once the run has ended.
- Checked in headless Chrome against `factory up --demo` (no console errors):
  `docs/ui/screens/factory-up-insights-{light,dark}.png`, `factory-up-verify-merged.png`,
  `factory-up-verify-not-run.png`, `factory-up-verify-awaiting-merge.png`.

## Screen map

| Route | Screen | UI items (`components/ui/`) | Our pieces |
|---|---|---|---|
| (shell) | Nav, Team/Mine, running-now pill, ⌘K, theme toggle, toasts | segmented-control, running-now, command-menu, icon-button, kbd, tooltip, toaster | `shell/Shell.tsx`, `shell/RunningPill.tsx`, `shell/CommandPalette.tsx` (CommandMenu in a native modal `<dialog>`) |
| `/` | Needs you (Inbox): Approvals, Changed since you approved, Questions, Blocked; then "Moving on its own" (stalled, merge queued, verifying live, rolling back) | button, checkbox, kbd, dialog, text-area, empty-state, skeleton, toaster | `screens/InboxScreen.tsx`: rows, keyboard triage, bulk bar, answer/guide dialogs; `components/agent/RunPhase.tsx` |
| `/runs` | Runs board grouped by state | card, segmented-control, skeleton | `screens/RunsScreen.tsx`, `components/bits.tsx` (StageRail, RunStateBadge, GateSummary) |
| `/runs?view=table` | Runs table with guarded bulk approve, retry, cancel | data-table (read only), button | bulk bar over `model/bulk.ts` |
| `/runs/$runId?tab=decision` | Decision view: binding (PR, commit, artifact hash, base), evidence above unverified claims, files, attempts, approvals, risk-tier friction | button, kbd, dialog, text-area, toaster | `screens/run/DecisionTab.tsx`, `DiffView` |
| `…?tab=fanout` | Live perf.optimize fanout: candidates, race, all generations, blackboard | parallel-attempts, fan-out-grid, segmented-control | `screens/run/FanoutTab.tsx` (candidate table) |
| `…?tab=artifact` | Artifact by type: diff, IaC plan, hypothesis board, yardstick, question (thin) | diff-timeline, badge | `screens/run/ArtifactTab.tsx` |
| `…?tab=gates` | Evidence blocks, re-run, waive (soft gates only, with a reason) | card, code-block, dialog, text-area | `screens/run/GatesTab.tsx` |
| `…?tab=decision` (agent runs) | Readiness headline, the open approval with the viewer's rights, the question, a block's actions, revert on a merged run, the request, artifacts, estimate against spend | button, dialog, text-area, toaster | `screens/run/AgentDecisionTab.tsx`, `components/agent/DecisionControls.tsx` |
| `/runs/$runId/plan` | Plan review: Markdown by line, line comments, approve or request changes bound to the plan's hash, the diff against the version it replaced, the review history (every version's decisions and line comments) | button, text-area, segmented-control, skeleton | `screens/PlanReviewScreen.tsx`, `components/agent/PlanDocument.tsx`, `PlanDiff.tsx`, `PlanHistory.tsx` |
| `…?tab=approvals` | Quorum per group, who is excluded and why, every decision with its comment and line comments (with the quoted line), whether the viewer may decide (agent runs); policy, timeout ladder and audit trail (older demo runs) | — | `screens/run/ApprovalsTab.tsx`, `components/agent/LineComments.tsx` |
| `…?tab=timeline` | Narrative / compact / raw | agent-trail, code-block, segmented-control | `screens/run/TimelineTab.tsx` |
| `…?tab=trace` | Agent stage attempts (harness, model, tokens, cost) and one transcript per stage attempt by turn (`RunDetailResponse.transcripts`, fetched from the blob store when opened; agent runs); time and cost per step (older demo runs) | trace-waterfall, cost-waterfall, skeleton | `screens/run/TraceTab.tsx`, `components/agent/StageTranscripts.tsx`, `TranscriptView.tsx` |
| `…?tab=sandbox` | Runner, isolation, pool, lease and worker (a stalled attempt marked); spend against the run's limits (cost, time, gate retries), the estimate and the wall-clock deadline; every attempt (agent runs). Take control and release (older demo runs, thin) | button | `screens/run/SandboxTab.tsx`, `components/agent/LimitsView.tsx` |
| `/insights` | Cost per accepted outcome, autonomy %, approval latency, acceptance per week; per kind of task; failures that keep coming back; flaky tests; recent merges | stat-card, trend-chart, change-summary, agent-ledger | `screens/InsightsScreen.tsx` over `model/insights.ts` (`@agentrail/ledger`'s functions) |
| `/workflows` | The effective workflows, read-only: where each is defined, intake, stages in order with agent, gates, approval, effector and `when` | empty-state, skeleton | `screens/WorkflowsScreen.tsx`, `components/agent/WorkflowView.tsx` |
| `/review` | Spot audits of auto-approved runs, judge calibration (thin) | review-center | `screens/ReviewQueueScreen.tsx` |
| `/work-items` | Work items with their runs, newest first | empty-state, skeleton | `screens/WorkItemsScreen.tsx` |
| `/work-items/new` | New work item: the request, the cost estimate (range and basis) before anything starts | button, text-field, text-area, toaster | `screens/NewWorkItemScreen.tsx`, `components/agent/WorkItemForm.tsx`, `EstimateView.tsx` |
| `/runners`, `/connections` (solo) | Pools; integrations, with Connect for the blocked SRE run (thin) | card, badge, button | `screens/SettingsScreens.tsx` |
| `/connections` (team) | MCP servers with your grant and the team's; the Connect flow | card, badge, button, dialog, segmented-control, spinner | `screens/ConnectionsScreen.tsx`, `components/team/ConnectFlow.tsx` |
| `/notifications` (team) | Web push in this browser, or why it can't work here | card, badge, button, toaster | `screens/NotificationsScreen.tsx`, `model/push.ts`, `public/sw.js` |
| `/context`, `/context/$recordId` (team) | Context search; a record with its revisions; create, revise, retire | text-field, text-area, select, tag-input, toggle-group, checkbox, dialog | `screens/ContextScreen.tsx`, `screens/ContextRecordScreen.tsx`, `components/context/*` |
| `…?tab=sandbox` (Wave 4) | The live session and live guidance; the preview, in a new tab | badge, segmented-control, text-area, button | `components/agent/LiveSession.tsx`, `Previews.tsx`, `model/session.ts` |
| `/policy` (team) | The team policy in words; the admins' editor, with `stale_policy` and `invalid_policy` | text-area, text-field, button | `screens/TeamPolicyScreen.tsx`, `components/team/TeamPolicyView.tsx`, `model/team-policy.ts` |
| `/budgets` (team) | Spend windows in admission's order; runs refused at admission | empty-state, skeleton | `screens/BudgetsScreen.tsx`, `components/agent/OverBudget.tsx`, `model/budgets.ts` |
| `/findings/$reportId` | The weekly findings report, from its Markdown blob | empty-state, skeleton, badge | `screens/FindingsReportScreen.tsx`, `components/agent/FindingsReport.tsx`, `model/findings.ts` |

Routing is TanStack Router with code-based routes (`src/router.tsx`); the run tab and the runs layout
live in the URL.

## Layout of the code

```
src/
  model/        pure, tested logic; no React, no DOM
    types.ts      view-model types; the contract's own types where they mean the same thing
    approval.ts   binding to artifact hash, clean-rebase carry-over, separation of duties, friction, quorum
    bulk.ts       guarded bulk approve
    inbox.ts      Inbox derivation from runs (fixtures), Team/Mine, sections, J/K/A/O/X triage helpers
    events.ts     RunEvent union and the reducer that folds events into a RunDetail
    states.ts     run/gate/stage states → semantic states; blocked reasons with owner and action
    insights.ts   weekly windows over @agentrail/ledger's insights(): the server's numbers, exactly
    decisions.ts  agent-run approvals: may the viewer decide (the server's answer), what a decision
                  must carry (the 10-character reason), plan comments, versions and history, the
                  request bound to what was on screen; who may answer a question (the person asked
                  or the factory's owner)
    phase.ts      the run states Wave 8 added in words (stalled, verifying live, rolling back, a
                  queued merge); what a blocked run offers (no retry on a gate failure)
    limits.ts     spend against the run's limits
    markdown.ts   a plan's Markdown, one row per source line; line-diff.ts: two versions compared
    transcript.ts an agent's transcript (harness events as JSON lines) by turn, read defensively;
                  each stage attempt paired with its transcript
    estimate.ts   the cost estimate in words; work-item.ts: the New work item form's state
  data/
    client.ts        the FactoryClient interface (the seam), capabilities, data source, connection state
    actions.ts       the UI's actions and decisions as RunActionRequest; refusal codes as sentences
    http-client.ts   FactoryClient over HTTP API v0; connectHttpClient() asks /health and /me, then
                     which Milestone 1b routes the server has
    demo/            agent runs in the API's shapes: scenarios.ts (one run per state), blobs.ts
                     (plans, triage results, transcripts under their real SHA-256), backend.ts (the
                     read models with the viewer's rights, every action kind and its refusals)
    sse.ts           SSE with backoff, Last-Event-ID resume and per-node de-duplication
    contract-map.ts  contract read models (RunSummary, EvidenceCard, InboxItem, FactoryEvent) → view types
    select.ts        which client: ?data=fixtures, API v0, or fixtures as a fallback
    fixtures.ts      seeded generator: named scenarios + seeded filler runs + 8 weeks of LedgerEntry
    fixture-client.ts  in-memory client; re-checks every decision with model/; plays a live script
    react.tsx        provider and hooks (load a snapshot, reload on events, coalesced)
  styles/tokens.css  semantic states → affectUI colors, light and dark
  theme/            badge tones per state, theme and scope preferences
  components/bits.tsx  small pieces of ours (badges, stage rail, gate row, hash, diff view)
  components/agent/    agent-run pieces, free of router and data hooks so tests render them:
                       decision controls, plan document and diff, estimate, readiness headline,
                       work item form, workflow view, transcript
  screens/, shell/  the screens above; screens/Gated.tsx says "not available yet"
  components/ui/    UI items: vendored free affectUI items (never edited here) and our own
```

The fixture client calls the same `checkApproval` and `checkBulkApprove` the UI uses to explain a
disabled button, so a decision the UI allows is exactly a decision the "server" accepts. The Phase 1
server should run the same functions (or their twins) on every decision.

## Semantic states and tokens

`src/styles/tokens.css` is the one place states get colors. Each value points at an affectUI token
(`--aui-success`, `--aui-danger`, …) with affectUI's own default as the fallback, in both themes, so
the app and the vendored components always agree.

| State | affectUI color / Badge tone | Glyph | Used for |
|---|---|---|---|
| pass | success | ✓ | gate passed or waived, run succeeded |
| fail | danger | ✕ | mandatory gate failed, run failed/rejected/expired |
| waiting | warning | ● | a person is needed: approval, question, advisory finding, inconclusive |
| blocked | danger, dashed edge | ⊘ | run blocked or stalled |
| stale | purple | ↻ | an approval no longer matches the artifact |
| running | info, live dot | ◌ | queued, running, verifying, applying |
| neutral | neutral | – | skipped, canceled, no-op |

Color is never the only signal: every state has a glyph or a word. Theme follows `data-theme` on
`<html>` (what the affectUI items read too), defaults to the system preference, and is remembered in
localStorage when available. Focus rings are visible on everything we draw; affectUI items bring
their own. Our own motion (the pulse, row transitions) stops under `prefers-reduced-motion`; affectUI
items handle it themselves.

## Over API v0: types and mapping

`src/data/contract-map.ts` maps the API v0 responses onto the view types; `test/contract-map.test.ts`
checks it against the v1beta1 examples in `examples/` and a verify-only run written in the same
shapes (each document validated against its schema first).

**Switched to the generated types** (Phase 0 follow-up): `RiskTier`, `RunState` (= `RunStatus`),
`BlockedReason`, `StageKind`, `StageSummary` (= `StageRailItem`), `GateKind` (now
`builtin.<name>` instead of `builtin`), `Enforcement`, `GateResult` (plus the UI's live `pending`
and `running`), `GateFinding` (findings are structured now, not strings), `EvidenceLink`,
`FileChange` (plus an optional `diff` excerpt), `DiffStat`, `AutonomyMode`.

**UI types kept, and why**

| UI type | Contract type | Why it stays |
|---|---|---|
| `RunSummary` / `RunDetail` | `RunSummary`, `RunDetailResponse` | Screens key on person ids (separation of duties compares ids), epoch ms (countdowns, sorting), flat gate counts (`failing` = failed + error) and one run object that carries what the decision view needs. The detail adds view-only parts no read model has yet: trace, sandbox, plan, hypotheses, interdiff |
| `GateEvidence` (was `EvidenceCard`) | `GateRow` inside `EvidenceCard` | The contract's EvidenceCard is the whole card; the UI's was one gate row. Renamed to say so. It flattens `state`+`result` into one `result`, keeps rows of every artifact version in one list (older ones are shown as not counting), and a waiver names an id |
| `ArtifactRef` | `BoundArtifact` + `GitRefs` | Flattens the git block (`pr.headSha`, `base`) and adds `rebase` and `carriedFrom`, which approval binding needs |
| `ApprovalRecord` | `ApprovalRecord` | Needs an id, an approver id and the UI's three decisions and four channels; the contract's `stale` flag becomes `carriedFrom` on the artifact |
| `ApprovalPolicy` | `QuorumProgress` (partly) | API v0 has no policy read model; the eligible list and quorum come from `QuorumProgress` |
| `InboxItem` | `InboxItem` | One flat row type with a `section`; the contract's seven kinds map onto six sections (`returned` joins Approvals) |
| `Principal` | `Principal` | Needs a name and a handle; `kind` is only "user" or "agent" (bots and the system map to agent, so they can never approve) |
| `TimelineEntry` | `FactoryEvent` | One sentence per event (`narrate()`, exhaustive over the catalog) |
| `FanoutState`, `Candidate` | `FanoutView`, `FanoutBranchRow` | The Fanout tab and the ParallelAttempts component read these; mapped, not yet used over v0 |
| `RunEvent` | `FactoryEvent` | The reducer and subscribers take UI events; status changes and gate results keep their meaning, everything else arrives as a timeline line (subscribers refetch anyway) |

**Mismatches found** (listed in the P1-06 report too): decisions `edit` and `respond` have no UI
equivalent (mapped to request changes); channel `teams` maps to slack and `github_review` to
github; attempt outcomes `changes_requested` and `error` were added to the UI's union; FileChange
carries no diff body, so the Artifact tab shows file stats and links to the PR; `riskTier` is
optional, so the UI's `risk` is optional too and an unclassified run gets high-risk friction;
there is no approval-policy read model (no group label, exclusions or ladder over v0); a run's
rebase cleanliness is only visible through `approval.carried_over` events and `stale` flags.

## Agent runs over the API (P1-25)

- **A decision carries what the person saw.** `decide` sends the approval's id and the `bindsTo`
  that were on screen (`model/decisions.ts`, `decisionInput`), never whatever is current when the
  button is pressed; a waiver sends the artifact hash of the gate row; an answer the question's id.
  When any of these isn't known, nothing is sent. The server answers a decision on a replaced
  version with `stale_binding`, and the screen reloads.
- **Who may decide is the server's call.** The run detail's `ApprovalView.viewer` and an Inbox
  action's `disabledReason` are shown as they are; `model/approval.ts` (friction, separation of
  duties) is used only by the older demo runs. Each `ActionRefusal` code has one sentence
  (`data/actions.ts`); the server's own text is added when it says more.
- **Idempotency.** Every action has a fresh `Idempotency-Key`. A dropped connection is retried
  once with the same key, so the action lands once whether or not the first request arrived.
- **Plans are rendered line by line**, by our own small Markdown reader (headings, lists, code
  fences, quotes, inline code, emphasis, http(s) and mailto links), as React elements: no HTML is
  built from an agent's text, and no Markdown library is bundled. A comment is
  `{ line, quote, text }`; the quote keeps it readable after the plan changes.
- **A comment is required to request changes**, as the contract and the `approval.decided` event
  say; line comments go with it, they don't replace it. A rejection's reason has 10 characters.
- **Transcripts** are read as JSON lines of the harness's normalized events (`turn`, `seq`,
  `type`), defensively: anything else is counted and skipped. The contract doesn't fix the
  transcript's format, so this is an assumption (see "Gaps").
- **The Workflows screen lost its autonomy dial and gate pass rates**: they were static demo
  numbers, and the screen now shows the server's read model, which has neither.
- **Component tests render to markup** (`react-dom/server`), because the tests run under both
  Vitest on Node and `bun test` with no DOM. Clicks are covered one level down (the pure functions
  in `model/`) and one level up (`test/agent-flows.test.ts`, through the client the screens use).

### Gaps in the contract, worked around here

| What a screen needs | What the contract has | What the app does |
|---|---|---|
| The run's limits (cost, minutes, gate retries) for the Sandbox tab | Nothing in `RunDetailResponse`; a `budget_wall_clock` timer and the block's sentence | Shows spend, spend against the estimate, the wall-clock timer, and the server's sentence when blocked on budget |
| A transcript for a run with no evidence card yet (triage, plan, a block before the first submit), and one per stage | `EvidenceCard.transcript` only | Shows the card's transcript; says when none is linked |
| The transcript's format | Not stated | Reads JSON lines of harness events; says "holds no harness events" otherwise |
| Which server this is | No capability list on `/health` | Probes `GET work-items` and `GET workflows` at connect |
| Deciding from a "Returned to you" Inbox row | `Returned` has an approval id and a hash, no artifact name | The row opens the run |
| A diff's body, and comments on a code diff | `FileChange` has counts only | Files and stats, with a link to the pull request |
| Who is asked to answer a question, as a right | `QuestionView.owner`; no `viewer` | Says who is asked; the server decides |

## Decisions taken here

- **SSE resume** (P1-06): while the browser's EventSource retries by itself it sends
  `Last-Event-ID` (the contract's way). When it gives up (readyState CLOSED), a new EventSource
  can't set that header, so the client reconnects with exponential backoff (0.5 s to 30 s, ±20%
  jitter) and puts the last id in the URL as `?lastEventId=`. Events are de-duplicated by each
  node's sequence number, so a server that replays from the start still delivers nothing twice.
  After any reconnect, subscribers refetch their snapshot in case events were missed.
- **Approval carry-over** (P1-06, Phase 0 follow-up): an approval carries over only when the new
  version is a rebase of the approved one that applied cleanly **and** kept the patch-id, as
  Phase 0's run machine originally checked (formerly `packages/runs`, retired and replaced by
  `packages/workflow`, where a rebase is treated as a new artifact version). A matching patch-id
  alone no longer carries it. Over the API the server's `approval.carried_over` events and `stale`
  flags decide; the UI doesn't re-derive them.
- **No JSON Schema validation in the browser**: Ajv and the schemas would add hundreds of kB to
  the bundle. The client checks response shapes at the edge; the tests validate every fixture
  payload against the schemas.

- **Diff view**: a plain unified-diff view of our own plus the DiffTimeline component, rather than
  porting T3 Code's diff panel (Tailwind + Base UI). Enough for the prototype; revisit in Phase 1 for
  inline comments sent back to the agent.
- **Approval friction lives in the model**, not in a component. ApprovalCard isn't used: its Approve
  can't be disabled or gated on "diff opened" or a typed reason, and it binds ⌘Enter to approve. Our
  action bar is closer to the mockup and explains every blocker.
- **"Opened the diff"** is recorded per person and per artifact hash (`artifact.viewed`), from the
  diff dialog or the Artifact tab. Opening an older version's diff doesn't count.
- **High risk** also requires the diff to be opened (friction is cumulative: low < medium < high).
- **Bulk approve** also refuses rows with advisory findings, since an advisory finding is what moves
  an auto-approval to a person (§2.2); and rows the person couldn't approve alone.
- **Blocked** uses the danger color with a dashed edge and its own glyph, so it reads differently
  from fail without a seventh color. **Stale** uses purple (the mockup used amber), so it doesn't
  look like "waiting on you".
- **Autonomy dial mapping** (Workflows): level 0 = approve, 1 = auto for safe actions, 2 = auto for
  everything not locked. Protected paths are always locked, and the kill switch forces level 0.
- **JudgeBracket** isn't used: perf.optimize selects by a Pareto front, not a pairwise judge. It fits
  a design-variant pack later.

## Open questions

1. ~~Should the Inbox read model be computed on the server?~~ Over API v0 it is (`GET inbox`); the
   fixtures still derive it from runs.
2. Does opening the Artifact tab count as "opened the diff" for medium risk, or must every changed
   file be scrolled through? The prototype counts opening the tab or the diff dialog.
3. Who may approve a run its requester started on someone else's behalf (`requester` vs
   `run_starter`)? Both are excluded by default here, as §2.3 says.
4. For high risk, should the second approver see the first approver's reason before deciding? The
   prototype shows it in the Approvals tab's audit trail.
5. Pausing from the running-now pill maps to the `paused` state with the sandbox released; is a human
   pause a real transition in the P0-12 state machine, or only `take_over`?
6. Team/Mine on the Runs screen filters to runs you requested or may approve; is that the right
   definition of "mine" for runs (vs. only the Inbox)?
7. The gate pass rates on Workflows and the review queue items are static fixtures; Phase 1 needs
   read models for them.

## Notes on the vendored components

No vendored file needed a change. Things a Phase 1 author should know:

- `DataTable` treats `rows` as initial state. The Runs table remounts it (by `key`) when a row's state
  or gate count changes.
- `RunningNow` always shows Pause/Resume on running rows; we map them to `pause`/`resume` actions.
- `ParallelAttempts` scores are integers 0–100; the fanout's Race view shows "% faster than
  baseline", with the exact speedup in the note.
- `Button` animates its label when it mounts; headless screenshots with short virtual time can catch
  it mid-fade.
- Many items enter with motion that starts from nothing (a button label at opacity 0, chart bars at
  zero height, a stat's number rolling up from 0). A page rendered while hidden (a background tab,
  an off-screen window, the WebKit check's snapshots) draws no frames, so that motion never runs:
  buttons looked empty and Insights showed no bars and "$0.00". `src/lib/still.ts` treats motion
  as reduced until the page is first shown (`<html data-still>` in `app.css`, and `matchMedia`
  answers the reduced-motion query), which every item already honours.
- `DataTable`'s `title` column draws a logo slot in front of each name, an empty square when a row
  has no `logo`; the Runs table uses a `text` column instead. Its header cells spend ~50px before
  the label, so narrow columns get pixel widths (`src/screens/runs-columns.ts`).
- Headless Chrome on macOS won't lay out narrower than 500px; use device emulation to check phones.
