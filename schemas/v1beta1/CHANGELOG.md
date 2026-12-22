# factory/v1beta1 changelog

Changes to the v1beta1 schemas, as ADR-0009 §3 asks. All of these came before the freeze.

## Domain workflows, earned autonomy and enterprise intake

Workflow declarations can pin child input schemas, require capabilities, name a change calendar and tighten iteration or total loop budgets. Compilers require a positive iteration bound after resolving overlays. Older loop and approval records remain readable. A legacy approval with no authority snapshot requires human authorization before automatic submission.

Team policy can require a calendar by effect class and set the minimum evidence, audit sampling, demotion and backlog rules for auto approval. Versioned wait evidence and single-use grants bind the exact stage, plan and effect. Approval events can record both switch generations and a blinded shadow prediction. Approver projections remove the prediction and its vetoes from cards, timelines and streams. The domain schema defines the operator, benchmark and scope-key wire formats.

The event catalog adds iteration selection, durable waits, calendar evidence, autonomy transitions, audit, incident, calibration and fenced-effect facts. Readers must support the required capabilities before writers emit these events.

Intake accepts Azure DevOps and Forgejo sources with origin-scoped identities. SCIM synchronization, tombstone and revocation facts are tenant- and connection-scoped. Deactivation and the revocation generation advance must commit atomically. The legacy directory reader refuses these facts until SCIM replay is available.

## Unreleased (community issue intake)

Additive, so every document that validated before still does. `common.schema.json`'s
`Admission.requester_roles` accepts `none`, which admits anyone on GitHub. Only the admission of a
`github.issue_opened` source may list it: the new `RoleAdmission` (`Admission` without `none`) covers
every other source type, and the defaults in `factory.schema.json`'s `intake.admission` and
`workflow-template.schema.json`'s `WorkflowIntake.admission`. New invalid fixtures:
`factory-intake-none-on-labeled`, `factory-intake-none-by-default`.

## Unreleased (namespaced upstream model ids)

Additive, so every selector that validated before still does. `common.schema.json`'s `ModelSelector`
and `ConcreteModel` accept further `/`-separated segments after the vendor, because OpenRouter,
Together, Fireworks and Hugging Face-backed vLLM servers name a model with its own owner:
`openai/Qwen/Qwen2.5-Coder-7B-Instruct`, `openai/meta-llama/llama-3.3-70b-instruct:free`. Each
segment still starts with a letter or digit, so an empty segment, a `.` or a `..` is not a model,
and whitespace and control characters remain refused. Everything after the first `/` is the id the
upstream is asked for.

## Phase 3 Wave 1c

Run limits accept an optional nonnegative integer `max_tokens`. Workflow approval overrides
can add or remove static approvers with a `ListPatch`. Plan comments on API decisions and in `approval.decided` events may include
a file `path` alongside the line and quote.

## Unreleased (Wave 4, P2-49: where a run's conflict is)

Additive. `run-summary.schema.json`'s `BlockedInfo` gains `paths` (strings, at least one), as `run.status_changed`'s `blocked.paths` already has it: Git's conflicting files for a fanout's merge (P2-37), or a branch's partition paths that overlap another holder's path reservation (P2-40b). The server's projection copies it into `RunSummary.blocked` and the blocked Inbox item.

## Unreleased (Wave 4-0, P2-00d: team policy, budgets, previews, guidance, spawn, findings)

All additive. ADR-0019 and ADR-0020 say why.

- **Added `team-policy.schema.json`** (`TeamPolicy`, a new `validate` kind; a configuration document, so snake_case): `spec.floors` (`gates[]` with `kind`, `enforcement` and `required`; `approvals` with `exclude`, `min_count` and `before_effectors`; `never_auto` with `tiers`, `classes` and `paths`), `spec.allow` (`harnesses`, `providers`, `models`, `profiles`) and `spec.budgets` (`daily`, `monthly`, the team-wide total). New definitions `TeamPolicySpec`, `PolicyFloors`, `GateFloor`, `ApprovalFloors`, `NeverAuto`, `PolicyAllow`, `TeamBudgets` and `TeamPolicyPin`. A floor on `llm_judge` can't be above `soft_mandatory`. It is kept on the coordinator, never in `.factory/`; its example is `examples/team-policy/team-policy.json`, checked by `packages/contracts/test/team-policy.test.ts`.
- **`user.schema.json`:** `SpendScope` (a union on `kind`: `workflow` with `name`, `group` with `id`, `factory`, `team`, with `WorkflowSpendScope`, `GroupSpendScope`, `FactorySpendScope` and `TeamSpendScope`) and `BudgetBlock` (`scope`, `window`, `limitUsd`, `spentUsd`, `reservedUsd`, `expectedUsd`, `endsAt?`).
- **Nine event types** in `events.schema.json`, each at `typeVersion` 1:
  - `team_policy.set` (`version`, `digest`, `policy`, `previousDigest?`, `reason?`), in the stream `team_policy`, by a `user`;
  - `budget.reserved` (`runId`, `usd`, `basis`, `scopes`, `override?` with `scope`, `window`, a `reason` of at least 10 characters, and `passed?`, the further windows the same retry passed, added by the lead after P2-40a), and `groups?`, every owning group at that admission, limited or not (added by the lead after P2-R1b) and `budget.released` (`runId`, `usd`, `spentUsd`), never by an agent;
  - `preview.opened` (`runId`, `stage`, `leaseId`, `previewId`, `port`, `url`, `node`) and `preview.closed` (`runId`, `stage`, `previewId`, `reason`, `detail?`), never by an agent;
  - `session.guidance_sent` (`runId`, `stage`, `guidanceId`, `message`, `mode`), by a `user` only, and `session.guidance_delivered` (`runId`, `stage`, `guidanceId`, `outcome`, `leaseId?`), never by an agent;
  - `spawn.planned` (`runId`, `stage`, `template`, `tasks?`, `children[]` with `task`, `title`, `workItemId`, `runId` and `dependsOn`), never by an agent;
  - `findings.reported` (`reportId`, `window`, `markdown`, `json`, `findings`), in the stream `findings`, by a `system` actor.
- **Optional fields on existing payloads:** `RunCreatedPayload.teamPolicy` (`TeamPolicyPin`), `riskFloor` and `groups` (the directory groups owning the repository at the start transaction, which budget admission checks; added by the lead after P2-44); `StageStartedPayload.profileBy` (`named` or `match`); `BlockedDetail.budget` (`BudgetBlock`).
- **`run-summary.schema.json`:** `BlockedInfo.budget` and `RunSummary.previews`, with the new `PreviewView`.
- **`inbox-item.schema.json`:** `FindingsReportInboxItem` and `FindingsReportRef`, standalone. The findings report names no run, so it is not a member of `InboxItem` (every member of that union names one, and adding one would break each reader of `item.run`); it is served by its own route.
- **`runner.schema.json`:** `RunnerSpec.preview` (`RunnerPreview`: `port` 1024–65535, `command?`, `ready_path?`).
- **`stage.schema.json`:** `SpawnStage.from` (an earlier `factory/tasks` output) and `max_children` (1–50, default 10).
- **`work-item.schema.json`:** `SpawnTaskList` and `SpawnTask`, the content of a `factory/tasks` artifact (camelCase: an agent writes it).
- **`workflow-template.schema.json`:** `WorkflowSpec.profiles` and `WorkflowOverlaySpec.profiles` (`WorkflowProfiles`), the task profiles a workflow's stages may be given.
- **`ledger-entry.schema.json`:** `LedgerEntry.groups`, the directory groups owning the run's repository when it was created (`run.created.groups`).

Examples: `examples/events/policy-budgets-sessions.yaml`. Their Timeline sentences are in `apps/web/src/data/contract-map.ts`. New invalid fixtures: `team-policy-judge-hard-floor`, `team-policy-empty-allow`, `event-guidance-by-agent`, `event-budget-override-no-reason`, `runner-preview-privileged-port`, `workflow-spawn-too-many-children`.

## Unreleased (Wave 3c-0)

Additive: `FanoutIntegratedPayload.stats` (`events.schema.json`), what a merge changed (`paths`,
`linesChanged`, `filesChanged`) or `"unknown"`, recorded with a `merged` outcome so that later
decisions after a restart read the same statistics the first one did (P2-R3d M1).

## Unreleased (Wave 3b-0, the review fixes' contracts)

Additive, all optional:

- `BlockedDetail.connectionScope` (`events.schema.json`) and `BlockedInfo.connectionScope`
  (`run-summary.schema.json`): whose grant a `needs_connection` run needs, `own` (the requester's)
  or `team`. Before, the web app read it from the block's sentence.
- `McpServer.grant` (`factory.schema.json`): whose grant a run uses on that server, `team` (the
  default) or `requester` (architecture plan §5.6).
- `Integrations.webhooks` with the new `WebhookDestination`: outbound webhooks for every run state
  change. Each destination's signing secret is in the credential store.
- `Integrations.web.https`: the coordinator's web app over HTTPS on the tailnet, with Tailscale's
  certificates or a certificate and key you provide.

## Unreleased (P2-39, the Wave 3 assembly)

Additive: `FactorySpec.integrations` in `factory.schema.json`, the coordinator's connections to
outside services by name and address only (`Integrations`):

- `slack`: the workspace `team` id;
- `linear`: the app installation behind a Linear intake `source` (`organization`, `app_user`, and
  `poll`);
- `relay`: the relay's `origin` and each source's relay endpoint id (`endpoints`);
- `mcp`: the MCP servers task profiles may name (`servers`, each a `McpServer`: `resource`,
  `endpoint`, `issuer`, `token_endpoint`, `revocation_endpoint`, `client_id`, `scopes`,
  `revocation_cascades`), and the factory's Client ID Metadata Document (`client_id_url`);
- `push`: the VAPID `subject` for web push.

Every secret they need lives in the coordinator's credential store, never in the file. New
definitions beside it: `LinearId` and `McpServer`.

## Unreleased (Wave 3, a fanout's merge conflict)

A blocked run with reason `conflict` names either the run it conflicts with (`blocked.conflictsWith`) or the paths it conflicts in (`blocked.paths`): a fanout's merge of its own branches has the second, not the first (P2-37).

## Unreleased (P2-23, device-key nodes)

The directory stream records `node.joined` with the node id, key fingerprint, role, pools and tags. `node.retired` identifies the binding revoked by the device or forgotten by an administrator. Both events use version 1.

## Unreleased (P2-28, the context service's events)

Additive: seven event types in `events.schema.json`, each at `typeVersion` 1, for the team context
service (architecture plan §5.8, `packages/context`):

- in the stream `context:record:<recordId>`, a record's revisions:
  - `context.record_created` (`recordId`, `kind`, `revision` 1, `digest`, `content`);
  - `context.record_revised` (`recordId`, `kind`, `revision`, `previousDigest`, `digest`,
    `content`);
  - `context.record_retired` (`recordId`, `kind`, `revision`, `digest`, `reason?`);
- in the stream `context:paths:<repository>`, a repository's path reservations:
  - `context.paths_reserved` (`reservationId`, `repository`, `paths`, `holder`, `ttlMs`,
    `expiresAt`, `purpose?`);
  - `context.reservation_renewed` (`reservationId`, `repository`, `previousExpiresAt`,
    `expiresAt`);
  - `context.reservation_released` (`reservationId`, `repository`, `expiresAt`, `reason?`);
  - `context.reservation_expired` (`reservationId`, `repository`, `expiresAt`), by a `system`
    actor: the coordinator's timer.

New definitions beside them: `ContextRecordKind` (`decision`, `spec`, `convention`, `runbook`,
`note`, `run_summary`), `ContextRecordContent` (`scope`, `title`, `body`, `tags?`, `relations?`,
`runId?`), `ContextScope` (a union on `level`: `team`, `repository`, `paths`), `ContextRelation`
(`supersedes`, `depends_on`, `blocks`, `derived_from`, to a `target` record id),
`ContextRepository`, `ContextPaths` and `ContextReservationHolder` (a union on `kind`: `run`, with
an optional fanout `branch`, or `user`).

A revision's `digest` is the SHA-256 of the canonical JSON of `{ recordId, kind, content }`, with
the content's tags, paths and relations sorted.

Their examples are `examples/events/context.yaml`, and their Timeline sentences are in
`apps/web/src/data/contract-map.ts`.

## Unreleased (lead, for P2-02: an effect whose outcome is unknown)

Additive (ADR-0018 rule 5):

- **`BlockedReason`** (`common.schema.json`) gains `outcome_unknown`: after three failed lookups, an effect whose outcome can't be settled blocks its run, instead of failing it, until a person retries or settles it.
- **`BlockedDetail.effect`** (`events.schema.json`, optional): the idempotency key of that effect. `retry` with `effect` set to it re-requests the effect under the same key. A `run.status_changed` to `blocked` with reason `outcome_unknown` must carry it (P2-R1a L2).

## Unreleased (P2-00c, the P2-R0b re-check)

Additive, on definitions P2-00 added, which nothing outside Phase 2 reads yet.

- **`TailnetIdentity.id`** (`user.schema.json`, optional decimal text): the tailnet's stable user
  id from WhoIs (`UserProfile.ID`). A login name can be reassigned by the identity provider; the
  id can't. The directory refuses a privileged user's (admin, maintainer, approver) binding
  without it, as it refuses one without a GitHub numeric `id` (ADR-0015, `unstable_identity`).
  The schema keeps both optional: an incoming identity may lack them, and a viewer or requester
  may keep a login-only binding.
- **`GithubIdentity` description:** a privileged binding must carry the numeric id. No structural
  change.
- **`examples/directory/directory.json`:** the tailnet bindings carry their ids.

## Unreleased (P2-03, the directory's events)

Additive: eleven event types in `events.schema.json`, all in the stream `directory`, by a `user`
actor (the admin who acted, or the owner for `directory.initialized`), each at `typeVersion` 1,
with payloads built from `user.schema.json`'s definitions (ADR-0015):

- `directory.initialized` (`owner`, `user`), `directory.default_role_set` (`role`);
- `user.added` (`user`), `user.updated` (`id`, `displayName`), `user.roles_set` (`id`,
  `roles`), `user.deactivated` (`id`, `reason`), `user.reactivated` (`id`);
- `user.identity_bound` (`id`, `identity`, `provedBy`), `user.identity_unbound` (`id`,
  `identity`, `reason?`);
- `group.put` (`group`), `group.removed` (`id`).

Their examples are `examples/events/directory.yaml`, and their Timeline sentences are in
`apps/web/src/data/contract-map.ts`.

## Unreleased (P2-00, Phase 2 contracts)

All additive. v1beta1 is still unfrozen (the `$id` domain is the owner's open question).

- **Added `user.schema.json`** (`User`, a new `validate` kind): a person in the coordinator's
  directory (team mode, ADR-0015). `User` is `{ id, displayName?, roles, identities, status }`.
  Its `$defs` add `UserId` (a local id that always contains `.` or `_`, so it can never be a
  GitHub login), `Role` (`admin`, `maintainer`, `approver`, `requester`, `viewer`), `Identity` (a
  tagged union of `github`, with an optional numeric `id`, `tailnet`, `slack` and `linear`
  identities), `Group` (members, owned repositories, budgets), `GroupBudgets`, `SpendLimit`,
  `Directory` (the whole directory; `defaultRole` may only be `viewer`), and `PublicUser` and
  `PublicDirectory` (the directory without identities, for callers who may not see them).
  P2-00b narrowed these before anything used them, after the P2-R0 review (ADR-0015). Runtime records, so fields are camelCase. The
  coordinator keeps the directory as events; the event types are added by the task that writes
  them (P2-03), not here. The example is `examples/directory/directory.json`, checked by
  `packages/contracts/test/directory.test.ts`; `factory validate` doesn't read it, since a
  repository never holds one.
- **`Budgets.workflows`** (`factory.schema.json`): spend limits per workflow
  (`{ <workflow>: { daily?, monthly? } }`, each `{ max_cost_usd }`), over this repository's runs
  of it. New def `WorkflowBudget`, which must set at least one window. New invalid fixture
  `factory-workflow-budget-empty`.

## Unreleased (P1, Wave 8 contracts)

All additive, asked for by the Wave 6 and 7 tasks:

- **`run.created.limits`** (`Limits`): the run's budgets as resolved when it started, so readers can
  show spend against them.
- **`approval.decided.comments`**: comments anchored to lines of the bound artifact (plan review),
  each `{ text, line?, quote? }`, at most 200.
- **`stage.completed.resume`** and **`run.input_requested.resume`** (`Sha256`): the stored harness
  resume bundle, so it needn't be recorded as an artifact.
- **`run.risk_classified.rule`** may be `"triage"`: the triage agent's own tier set it.
- **`LedgerEntry.byStage`**: spend (`usd`) and `activeMs` per stage, summed over attempts.
- **`Limits` description:** `max_minutes`/`max_hours` limit the agents' active time; time waiting
  for a person doesn't count (R2b BUD-01). No structural change.

## Unreleased (P1, Wave 5 contracts for Milestone 1b)

- **Added `agent.schema.json`** (`Agent`, a new `validate` kind): the front matter of an agent
  written in Markdown, `.factory/agents/<name>.md`. The Markdown after it is the agent's
  instructions. Fields: `name`, `description`, and optionally `harness`, `model`, `permissions`,
  `profile`, `tools` (`allow`/`deny`, in Claude Code's permission-rule syntax), `skills` (git
  catalog entries pinned to a commit), `limits` and `max_turns`. Additive.
- **`AgentStageBody.agent`** (optional `Name`): the agent a stage runs. Omitted: the agent named
  after the stage id. The stage's own `harness`, `model`, `permissions` and `limits` override the
  agent's. Additive.
- **`StagePatch.agent`** (Wave 7, P1-28): an overlay can point an inherited agent stage at another
  agent without restating the stage. Additive.
- **`EvidenceCard.readiness`** (optional `{ state, headline }`): the one line a reviewer reads
  first, derived from the gates, approvals and artifact versions (architecture plan §8, from the
  LightSprint comparison). `state` is `ready`, `not_ready` or `pending`. Additive.

## Unreleased (P1, Wave 3 review fixes)

- **`RunnerSpec.resources.pids`** (optional integer ≥ 1): the most processes a sandbox may run
  at once. The verifier now limits verifier boxes to 512 processes by default (R1 finding
  VFR-04); this lets a runner raise or lower it. Additive.

## Unreleased (P1, Wave 2 contracts)

- **`gate.pass_started` gains an optional `plan`**: each gate's `kind`, `enforcement` and `tier`, in
  the order the engine considers them. Readers can show a gate with no result yet without
  guessing its kind. Additive.
- **`stage.skipped` gains an optional `kind`** (the skipped stage's `StageKind`). Additive.
- **`LlmJudgeGate.enforcement` excludes `hard_mandatory`.** A judge is advisory until calibrated
  and can be promoted to `soft_mandatory` at most (architecture plan §5.5). The judge already
  refused a hard-mandatory gate at run time; `validate` now rejects it. Breaking for a document
  that declared a hard-mandatory judge, which never ran. New invalid fixture
  `gate-llm-judge-hard-mandatory`.

## Unreleased (P1-04)

- **Added `ledger-entry.schema.json`** (`LedgerEntry`, a new `validate` kind): one finished run or
  verification in the run ledger, the record `factory gate run` exports as JSONL and a laptop
  imports. Additive.
- **Added three event types to the catalog** (`events.schema.json`), each `typeVersion: 1`.
  Additive:
  - `change.resolved`: a change (a pull request) was merged or closed outside the factory's own
    effectors. Verify-only runs have no effector, so without it the ledger could not tell a merged
    PR from a closed one, or see pushes after the passing pass that the merged head carries.
  - `change.reverted`: a landed change was reverted. The catalog had a `revert_watch` timer but no
    event for what it finds; the ledger's `reverted` outcome and earned-autonomy demotion need one.
  - `ledger.entry_imported`: an entry produced elsewhere (a GitHub Action) was imported. Imports go
    through the log, so the ledger stays a projection that `factory replay` can rebuild.
- **Fixtures** `event-change-resolved-by-agent`, `event-change-reverted-no-detector` and
  `event-ledger-import-pending-decided`. LedgerEntry fixtures sit in
  `packages/ledger/test/fixtures/invalid/` until `factory validate` knows the kind.

## Unreleased (P0-19)

- **Added `ArtifactDecl.schema`** (optional) and the `ArtifactSchema` definition in
  `workflow-template.schema.json`: a closed subset of JSON Schema (`type`, `properties`,
  `items`, `enum`, `required`, `description`) for an artifact's fields. `factory validate`
  types CEL expressions that read an artifact (`plan.touches_iam`) from it. Additive.
- **`LoopStage.until` description:** a loop's progress is read through the loop's id
  (`search.generation`), not a `loop` variable, because `loop` is a reserved word in CEL.
  Description only.
- **Fixtures `factory-routing-no-default` and `factory-routing-rule-no-pool`** read
  `work.riskTier` (the WorkItem field) instead of `work.risk`, so CEL checking doesn't add a
  second mistake to a fixture meant to have one.
