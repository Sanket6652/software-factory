# Software Factory Documentation

Software Factory is an open-source, local-first orchestration and verification platform for AI coding agents (**Claude Code**, **OpenAI Codex**, **Gemini CLI**, **OpenCode**, **Pi**, and ACP agents), built by [AgentRail](https://agentrail.co/?utm_source=github&utm_medium=docs&utm_campaign=software-factory).

## User & Operator Guides

### Getting Started

| Guide | What it covers |
| --- | --- |
| [README](../README.md) | Overview, [live browser demo](https://factory.agentrail.co/runs/r_v913?data=fixtures&tab=gates), install, local gate run, security model, and comparison |
| [Contributor roadmap](roadmap.md) | Find a first issue, explore upcoming work, and prepare a pull request |
| [Community recipes](../examples/community/README.md) | Community-contributed gate and workflow recipes, and how to share your own in [GitHub Discussions](https://github.com/agentrail-co/software-factory/discussions) |
| [Solo Quickstart](quickstart.md) | `factory init`, Docker verifier/agent runner images, egress gateway, GitHub App, and your first live agent PR |
| [Choose Your Agent and Model](agents-and-models.md) | Setting `harness:` and `model:`, proxy and harness environment variables, OpenAI-compatible local/hosted servers, prices and token caps, and live-verification status |
| [Team Quickstart](team-quickstart.md) | Team coordinator + peer workers over Tailscale/Headscale, directory, policies, Slack/Linear/Sentry/PagerDuty intake, and read-only replicas |
| [GitHub Action & Verify-Only Mode](../action/README.md) | Run offline deterministic gates and `.factory/` config diffs on pull requests from any agent or developer |
| [Moving from Symphony, Attractor, or Custom Loops](from-symphony.md) | Concept mapping (`WORKFLOW.md` → `.factory/`), example workflows, and local gate setup |
| [Verify-Only Mode](verify-only.md) | Offline PR gates with `factory gate run --pr` or local `--base/--head`, the GitHub Action, exit codes, and verifier images |
| [Team Pilot Guide](design-partners.md) | A four-week plan for a team of 3–15 engineers to try the factory on their own machines |

### Features

| Guide | What it covers |
| --- | --- |
| [Approvals](approvals.md) | Exact-artifact binding (plan hash, commit SHA), invalidation on a new version, CODEOWNERS, separation of duties, and the approval channels with their verification status |
| [Team Context](team-context.md) | Context record kinds and scopes, the revision digest guard, prompt context packs and intent briefings, and read-only replicas |
| [Config Studio](config-studio.md) | Browser editor for `.factory/`: schema validation, model router form, filter and router simulator, atomic apply, and when it is read-only |
| [AgentRail Simulations as Gates](agentrail-simulations.md) | Use an AgentRail simulation scenario as a Factory gate |
| [Goose](goose.md) | Run goose as the agent: configuration, model proxy, tool permissions, and limits |
| [Config Examples](../examples/README.md) | Validated `factory/v1beta1` examples: issue-to-PR, split-feature fanout, Pareto performance optimization, SRE investigation, DevOps plan/apply, and verify-only |
| [CLI Reference](../packages/cli/README.md) | `init`, `baseline`, `schemas`, `plan`, `explain`, `validate`, `doctor`, `simulate`, `run`, `change-group`, `replay`, `findings`, `up` and `github-app`, plus CEL scopes. `factory --help` lists every command, including `worker`, `runner`, `replica`, `relay`, `team`, `pack` and the `autonomy` operator commands |

### Deployment & Clients

| Guide | What it covers |
| --- | --- |
| [Mac App](../apps/mac/README.md) | Native macOS desktop and menu-bar shell for a local engine, team coordinator, or hosted server |
| [Deploy on Render](deploy-render.md) | Running `apps/hosted` locally or on Render with SQLite or Postgres RLS |
| [Release & Install Channels](release.md) | `get.agentrail.co` installers (`curl -fsSL https://get.agentrail.co \| sh`, `irm https://get.agentrail.co/install.ps1 \| iex`), `npm i -g agentrail-factory`, verified release archives, Mac DMG, and runner images |
| [Operator Runbooks](runbooks/) | Coordinator restarts, offline workers, backups, upgrades, and hosted operations |
| [CI](ci.md) | How continuous integration runs the test suites and local hooks |
| [Changelog](../CHANGELOG.md) | Release history and verification status |
| [Security Policy](../SECURITY.md) | How to report a vulnerability privately |

## Architecture & Historical Phase Plans

These documents record the design and the internal build history. They are kept for reference and are not user guides; where they disagree with the guides above, the guides win.

| Document | What it covers |
| --- | --- |
| [Security Model (Rule of Two)](security-model.md) | Trust boundaries, no upstream model keys or forge write tokens in agent sandboxes (only a scoped per-run proxy token), offline `--network=none` verifier, exact-commit approvals, and the Docker red-team suite |
| [Architecture Plan](architecture-plan.md) | Full system design, event log, coordinator/worker model, and phase history |
| [Architecture Decision Records (ADRs)](decisions/) | Individual design decisions and trade-offs |
| [Phase 0 Plan](phase-0/plan.md) | Historical task board: contracts and spikes |
| [Phase 1 Plan](phase-1/plan.md) | Historical task board: solo factory, release 0.1 |
| [Phase 2 Plan](phase-2/plan.md) | Historical task board: team on peer machines, release 0.2 |
| [Phase 3 Plan](phase-3/plan.md) | Internal task board: stabilization, peer resilience, and hosted beta |
| [Phase 4 Plan](phase-4/plan.md) | Internal task board: beyond code, and earned autonomy |
| [Phase 5 Plan](phase-5/plan.md) | Internal task board: scale and enterprise |
| [Dogfooding Runbook](dogfooding.md) | Internal owner runbook for the factory building this repository (written for release 0.1) |
| [Mobile Store Metadata](mobile/store-metadata.md) | Internal listing draft with placeholder values; not published store copy |
