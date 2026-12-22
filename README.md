<div align="center">

# Software Factory

### Verify AI-generated pull requests offline.

**Whether Claude Code, Codex, Copilot, Cursor, Gemini CLI, OpenCode, Pi, or an ACP agent wrote it, Software Factory re-checks every pull request in a fresh network-isolated (`--network=none`) container against the gate policy from the trusted base commit, so a change cannot weaken its own checks. Then grow into full agent orchestration and team governance: sandboxed agent runs, exact-commit human approvals, and shared policy.**

[![Try the demo](docs/ui/try-demo.svg)](https://factory.agentrail.co/runs/r_v913?data=fixtures&tab=gates)

Zero install: the button opens a live demo run in your browser. [Download for macOS](#desktop-macos--mobile-ios), [run the demo locally](#try-the-demo), or [install the CLI](#install).

[**Download for macOS (.dmg)**](https://github.com/agentrail-co/software-factory/releases/download/v0.2.1/Agentrail-Factory-0.2.1-arm64.dmg) · [All releases](https://github.com/agentrail-co/software-factory/releases) · [**Join Discord**](https://discord.gg/8jQhK2pZE) · [**Good first issues**](https://github.com/agentrail-co/software-factory/issues?q=is%3Aissue%20is%3Aopen%20label%3A%22good%20first%20issue%22) · [Contributor roadmap](docs/roadmap.md)

Built by [AgentRail](https://agentrail.co/?utm_source=github&utm_medium=readme&utm_campaign=software-factory) (macOS app, iOS app, `factory` CLI, web app, and self-hosted server). One open-source codebase runs locally with SQLite, across a team over Tailscale/Headscale, or self-hosted with Postgres RLS.

[![CI](https://github.com/agentrail-co/software-factory/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/agentrail-co/software-factory/actions/workflows/ci.yml)
[![License: Apache 2.0](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](LICENSE)
[![Status: pre-1.0](https://img.shields.io/badge/status-pre--1.0-orange.svg)](CHANGELOG.md)
[![Runtime: Bun + Node 24](https://img.shields.io/badge/runtime-Bun%201.4.5%2B%20%7C%20Node%2024-black.svg)](#quickstart)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](#contributing)

[Why Software Factory](#why-software-factory) · [Install](#install) · [Quickstart](#quickstart) · [Example Workflows](#example-workflows) · [Security Model](#security-model-the-rule-of-two) · [How It Compares](#how-it-compares) · [Docs](docs/README.md)

<img src="docs/ui/screens/decision.png" alt="The Software Factory decision view: a reviewer approves one exact commit, with test, diff-limit, protected-path and secret-scan gate evidence from a fresh sandbox listed beside the agent's summary" width="880">

</div>

---

## Why Software Factory?

Running one coding agent in a terminal is easy; running agents across a team is not. Software Factory brings five pieces together in one open-source control plane:

1. **Rule-of-Two security & offline verification** — Agent sandboxes hold no upstream model keys, forge write tokens, or SSH keys; they get only a scoped, per-run `sfrun_` token for the factory's model proxy. Every proposed commit is re-checked out in a fresh **offline (`--network=none`) verifier container** before a human approves the exact plan or commit SHA. See [Security Model](docs/security-model.md).
2. **Team governance & multi-channel approvals** — Shared approval Inbox (*"What needs me?"*), versioned Team Policies, CODEOWNERS & separation-of-duties rules (`exclude: [agent, last_pusher]`), and approvals across the **Web UI**, **GitHub Reviews**, and **Slack cards** (with native mobile approvals in `apps/hosted`).
3. **Versioned team context** — Team-mode context records (`packages/context`) stored on the team coordinator, replicated read-only to peers, scoped to team, repository, or file paths, and packed into agent prompts.
4. **Factory as code + Config Studio** — Workflows, gates, approval policies, CEL risk rules, and Markdown agent instructions live in `.factory/` with offline JSON Schema completion, `factory plan` PR diffs, and **Config Studio** (a browser YAML editor with schema validation, a form for model routers, a filter simulator, and atomic apply).
5. **Local first, then team, then self-hosted** — Start with one process and SQLite on a laptop, add peer workers and read-only replicas over Tailscale/Headscale, or run `apps/hosted` with Postgres RLS. Per-run token/dollar caps (for models listed in `--prices`) and daily admission budgets keep spend bounded.

> **The core loop:** Agents propose → Offline deterministic gates verify → People approve the exact plan or commit → Isolated effectors apply → The ledger records outcomes and cost.

---

## Example Workflows

All examples under [`examples/workflows/`](examples/workflows/) are validated in CI (`factory validate examples`) across code and operations domains:

| Workflow | What it does | Primitives |
| --- | --- | --- |
| [**Verify-only PR gates**](examples/workflows/verify.pull-request.yaml) | Verify-only: run offline gates and check runs on PRs opened by *any* agent (Claude Code, Codex, Copilot, Cursor) or person via [GitHub Action](action/README.md) or `factory gate run` | Standalone `gate` stage |
| [**Issue to merged PR**](examples/workflows/dev.issue-to-pr.yaml) | Triage → risk-gated plan review → sandboxed implementation → offline gates → exact-SHA approval → merge & post-merge watch | `agent`, `gate`, `approval`, `effect`, `verify_live`, CEL risk rules |
| [**Parallel split-feature fan-out**](examples/workflows/dev.split-feature.yaml) | Partition a feature across parallel agent runs, integrate the branches, and verify the combined diff | `fanout` + `partitions` + `integrate` |
| [**Performance optimization loop**](examples/workflows/perf.optimize.yaml) | Run multiple agent generations in parallel against deterministic benchmarks with Pareto selection until target or budget is met | `loop` + `fanout` + measurement runner |
| [**SRE incident investigation**](examples/workflows/sre.investigate.yaml) | Read-only investigation from alerts, producing cited hypotheses and spawning follow-up runs | Non-code domain, read-only profile, `spawn` |
| [**DevOps / IaC plan & apply**](examples/workflows/devops.plan-apply.yaml) | Generate infrastructure plans, enforce OPA/Checkov policy gates, require quorum approval, then apply via isolated effector | Policy gates, quorum approval, `wait` |
| [**Ledger-driven self-improvement**](examples/workflows/meta.improve.yaml) | Analyze run ledger outcomes (`builtin.ledger_mine`) to propose factory and workflow improvements | Earned-autonomy ledger |

---

## Security Model: The Rule of Two

No single component handles untrusted input, holds write credentials, **and** mutates external state. Read the full breakdown in [docs/security-model.md](docs/security-model.md).

| Boundary | Inside the Agent Sandbox | Outside the Sandbox (Coordinator & Effector) |
| --- | --- | --- |
| **Credentials** | No upstream model keys, forge write tokens, deploy keys, or SSH keys; only a scoped per-run `sfrun_` model-proxy token | Holds GitHub App credentials (macOS Keychain, `0600` file on Linux, or KMS in `apps/hosted`), upstream model keys, and OAuth tokens |
| **Network Egress** | Deny-by-default; reaches only scoped model, git, and MCP proxies | Enforces per-run token/dollar limits (for priced models), daily admission budgets, branch-scoped git pushes, and filtered MCP tool lists |
| **Host Isolation** | Run-owned config dir & throwaway `HOME` — never mounts `~/.claude` or `~/.codex` | Re-checks out the agent's commit in a **fresh offline (`--network=none`) verifier container** |
| **Mutations** | Can only propose code on `factory/<run>/…` branches | Opens/merges PRs **only** after mandatory gates pass and a human approves the exact plan or commit SHA |

Covered by a dedicated Docker red-team suite (`packages/redteam/`) that pits a simulated compromised agent against the real sandbox, egress gateway, git proxy, model proxy, and gates (with GitHub and upstream models faked).

---

## Try the demo

**In your browser, nothing to install:** open the [live demo run](https://factory.agentrail.co/runs/r_v913?data=fixtures&tab=gates). It shows a verify-only run of a pull request with its gate evidence, using sample data.

**Locally**, with the same sample data. No API key, Docker, or GitHub account is required.

```sh
npx agentrail-factory@0.3.0 up --demo     # Node 18+; or, after installing below: factory up --demo
```

Or from a release archive:

1. Download the archive for your platform and `SHA256SUMS` from [GitHub Releases](https://github.com/agentrail-co/software-factory/releases). [Verify the archive](docs/release.md#verify-downloaded-archives), then extract it. Keep the directory intact. You can also [build from source](#quickstart).
2. From the extracted directory run `./bin/factory up --demo` on macOS or Linux, or `.\bin\factory.exe up --demo` in Windows PowerShell.
3. Open [127.0.0.1:7347](http://127.0.0.1:7347). Pick a run in the Inbox, inspect its gate results and compare the commit under review with the evidence. Press `Ctrl+C` to discard the in-memory demo.

## Install

| Channel | Command / Download |
| --- | --- |
| macOS Desktop App (Apple Silicon, macOS 14+) | [**Agentrail-Factory-0.2.1-arm64.dmg**](https://github.com/agentrail-co/software-factory/releases/download/v0.2.1/Agentrail-Factory-0.2.1-arm64.dmg) ([SHA-256](https://github.com/agentrail-co/software-factory/releases/download/v0.2.1/Agentrail-Factory-0.2.1-arm64.dmg.sha256)) |
| iOS App (TestFlight) | Ping us in the [**AgentRail Discord**](https://discord.gg/8jQhK2pZE) for a TestFlight invite |
| CLI — macOS and Linux | `curl -fsSL https://get.agentrail.co \| sh` |
| CLI — Windows (PowerShell) | `irm https://get.agentrail.co/install.ps1 \| iex` |
| CLI — npm (Node 18+) | `npm i -g agentrail-factory`, or run once with `npx agentrail-factory@0.3.0 up --demo` |
| Release archives | [GitHub Releases](https://github.com/agentrail-co/software-factory/releases) with `SHA256SUMS` ([verify](docs/release.md#verify-downloaded-archives)) |

The CLI installers verify the archive against `SHA256SUMS` before installing. Read [Release & install channels](docs/release.md) for options such as `--version`, enrollment and running as a service. Then run `factory doctor` in your repository to check its prerequisites.

### Desktop (macOS) & Mobile (iOS)

#### macOS (Apple Silicon, macOS 14+)

1. Download the signed, Apple-notarized installer: [**Agentrail-Factory-0.2.1-arm64.dmg**](https://github.com/agentrail-co/software-factory/releases/download/v0.2.1/Agentrail-Factory-0.2.1-arm64.dmg) (optional checksum file: [Agentrail-Factory-0.2.1-arm64.dmg.sha256](https://github.com/agentrail-co/software-factory/releases/download/v0.2.1/Agentrail-Factory-0.2.1-arm64.dmg.sha256)).
2. *(Optional)* Verify the download checksum:
   ```sh
   shasum -a 256 -c Agentrail-Factory-0.2.1-arm64.dmg.sha256
   ```
3. Open `Agentrail-Factory-0.2.1-arm64.dmg`, drag **Agentrail Factory** into `/Applications`, and launch it from Applications or Spotlight.

The desktop app bundles the `factory` engine, the `factoryd` workspace daemon (persistent terminals, worktrees, and Session Vault), and the full web workspace UI. It runs locally out of the box and can also connect to a team coordinator or hosted server from the menu-bar popover (`Option+Space`). See [apps/mac](apps/mac/README.md) for building from source.

#### iOS (TestFlight)

The native iOS app (`apps/mobile`) brings the Approval Inbox, inline diff comments, runs and insights, Home Screen and Lock Screen widgets, and opt-in Dynamic Island Live Activities to iPhone and iPad (with QR desktop pairing and live terminal streaming in preview).

Want early access? Join the [**AgentRail Discord**](https://discord.gg/8jQhK2pZE) and ping us there for a **TestFlight invite**.

## Quickstart

**Source prerequisites:** `git`, **[Bun](https://bun.sh) ≥ 1.4.5**, and **Node.js 24** (`.nvmrc` pins it; with nvm, run `nvm use`).

### Option A: Explore the CLI simulator and web UI demo (2 minutes, no API key or Docker)

```sh
git clone https://github.com/agentrail-co/software-factory.git
cd software-factory
bun install --frozen-lockfile
bun run web:build
factory_root="$PWD"
factory() { bun "$factory_root/packages/cli/src/bin.ts" "$@"; }

# Validate .factory/ and simulate a workflow offline
factory validate
factory simulate --title "Fix typo in README"

# Launch the web UI with in-memory demo runs
factory up --demo
```

Open **http://127.0.0.1:7347** to inspect the Approval Inbox, Gate Evidence Cards, Runs, and Insights. The demo also includes sample Context records, Team Policy, and Budgets, plus a read-only Config Studio. Press `Ctrl+C` to stop and discard the in-memory demo data. Pass `--port <n>` if `7347` is busy.

### Option B: Run gates locally on your own repo (no GitHub App needed)

> `--isolation local` runs gate commands directly on your machine with no sandbox — use it for trusted code only. It isn't available on Windows: use Docker isolation there, or run inside WSL. For untrusted PRs, use `--isolation docker`.

```sh
# In the same shell as Option A, from the Software Factory checkout
export GITLEAKS_INSTALL_DIR="$HOME/.local/share/factory/tools"
bash scripts/ci/install-gitleaks.sh
export FACTORY_GITLEAKS_PATH="$GITLEAKS_INSTALL_DIR/gitleaks"

# Use a trusted project with a clean main branch and at least one commit.
# Install Python 3.12+ and your project toolchain first.
cd /path/to/your-repo
git switch main
factory init --verify-only
factory baseline --isolation local
# Review the generated policy and land it on main (via PR if required)
git add .factory
git diff --cached
git commit -m "Configure Factory verification"

git switch -c try-factory
# Make a change, stage the files you edited, and commit before running the gate.
factory gate run --base main --head HEAD --isolation local
```

`factory gate run` reads `.factory/` from the trusted **base commit**, not the working tree or the head, so a change cannot weaken its own gates. Commit the policy on the base branch first (as above). Only committed changes are checked. The pinned scanner installer supports Linux x64 and Apple Silicon macOS. Keep `FACTORY_GITLEAKS_PATH` set for local runs.

For offline Docker verification (`--isolation docker`), start from one of the verifier (gates-only) Dockerfiles and layer your project's dependencies:
- [Node/TypeScript](action/runner/Dockerfile.node) · [Python](action/runner/Dockerfile.python) · [Go](action/runner/Dockerfile.go) · [Rust](action/runner/Dockerfile.rust)
- For live agent runs (requires the agent CLI too), see [action/runner/Dockerfile.agent](action/runner/Dockerfile.agent) and [Solo Quickstart](docs/quickstart.md).

---

### Check the product you ship with AgentRail Cloud

Software Factory checks the code your agents produce. [AgentRail](https://agentrail.co/?utm_source=github&utm_medium=readme&utm_campaign=software-factory) checks whether agents can successfully use the product you ship.

[Add an Agentrail simulation](docs/agentrail-simulations.md) to run a user journey and
see the execution verdict in **Gates**. Try the sample in the demo’s **Trim whitespace
from invite emails** run, or use `factory init --verify-only --agentrail-job "Find the trial signup form"`
in a new project. Live runs require a workspace key and use execution quota.

## How It Works

```mermaid
flowchart LR
    A["Issue, PR, Slack,<br/>Linear or Alert"] --> B["Triage & Plan<br/>(sandboxed agent)"]
    B --> C{"Plan review<br/>(medium / high risk)"}
    C --> D["Implement / Fan-out<br/>isolated sandbox,<br/>deny-by-default egress"]
    D --> E["Deterministic gates<br/>fresh offline container"]
    E -- "gate fails (retry)" --> D
    E --> F{"Human approves<br/>exact commit SHA"}
    F --> G["Effector opens/merges PR<br/>& watches post-merge CI"]
```

Every transition is recorded in an **append-only event log**, so any run can be replayed deterministically (`factory replay`) and audited. Risk tiers are governed by strict **CEL expressions** in `.factory/`.

---

## How It Compares

| Capability | Software Factory | Warp Factories | OpenAI Symphony | OpenHands | GitHub `gh-aw` |
| --- | :---: | :---: | :---: | :---: | :---: |
| **Open-source control plane** | Yes (Apache-2.0) | No: Warp hosts the control plane; [self-hosted workers](https://docs.warp.dev/factories/self-hosting/) run the workloads (Enterprise plan) | Spec + reference implementation ([SPEC](https://github.com/openai/symphony/blob/main/SPEC.md)) | Yes | Yes |
| **Multi-harness** (Claude Code, Codex, Gemini, Goose, OpenCode, Pi) | Yes | Yes | Codex app-server | Own agent, plus Claude Code and Codex via [ACP](https://docs.openhands.dev/) | Yes |
| **No upstream model keys, forge write tokens, or SSH keys in the agent sandbox** | Yes (only a scoped per-run `sfrun_` proxy token) | Partial: on self-hosted workers, Claude Code and Codex call their providers from the execution environment | Left to implementations (the spec keeps tracker secrets out of the agent process) | Partial | Yes ([safe-outputs](https://github.github.com/gh-aw/reference/safe-outputs/)) |
| **Offline (`--network=none`) verifier sandbox** | Yes (fail-closed) | Advisory / CI | Left to implementations | Own sandbox | Actions runner |
| **Exact-commit-SHA human approval binding** | Yes | No | Left to implementations | No | PR review |
| **Team directory, policies & scoped context** | Yes (team mode) | Hosted | No | No | Repo-level |
| **Local SQLite → Tailnet team → Self-hosted** | Yes | Hosted control plane, self-hosted workers | Local daemon | Docker / Cloud | GitHub Actions only |
| **Verify-only mode for PRs from *any* agent** | Yes | No | No | No | Partial |

Comparison checked against each project's public docs in December 2026; corrections welcome.

Coming from Symphony, Attractor, or custom agent loops? Read [Moving from Symphony, Attractor, or Custom Loops](docs/from-symphony.md).

---

## Supported Ecosystem

- **Agent harnesses:** Claude Code, OpenAI Codex, Gemini CLI, Goose, OpenCode, Pi, and ACP-compatible agents.
- **Forges:** GitHub in `factory up`. Opt-in adapters for GitLab, Bitbucket, Azure DevOps, and Forgejo exist as libraries (`@agentrail/forges`) and in `apps/hosted` ingress.
- **Intake & approval channels:** Web UI and GitHub Reviews in solo mode; plus Slack cards/commands, Linear, Sentry, PagerDuty, web push, and signed webhooks in team mode. Jira and Microsoft Teams adapters exist in `apps/hosted`.
- **Sandboxes & compute:** Docker (local & remote) and SSH in `factory up`.
- **Clients & deployment:** CLI (`factory`), Web UI (`apps/web`), self-hosted server (`apps/hosted` with SQLite or Postgres RLS), macOS desktop/menu-bar app (`apps/mac`), and mobile approval app (`apps/mobile`, targeting `apps/hosted`).
- **Library-only modules in this repo (not yet wired into `factory up` or `apps/hosted`):** multi-repo change-group coordination (`packages/change-groups`), Kubernetes sandbox provider (`packages/sandbox-kubernetes`), Temporal orchestrator (`packages/orchestrator-temporal`), and NATS transport (`packages/transport-nats`).

---

## Use It on Your Own Repository

- **Verify-only gates (zero orchestrator lock-in):** run `factory gate run --base main` locally or drop in the [GitHub Action](action/README.md).
- **Solo, issue to merged PR:** follow the [Solo Quickstart](docs/quickstart.md) (`factory init`, Docker runner & egress gateway, `factory github-app create --preset 1b`, and `factory up --agents`).
- **Team mode:** coordinator + peer workers over Tailscale/Headscale, team directory, CODEOWNERS & separation-of-duties approvals, Slack/Linear/Sentry/PagerDuty intake, team context records, and read-only replicas. See [Team Quickstart](docs/team-quickstart.md).
- **Self-hosted:** run `apps/hosted` locally or deploy with the Render Blueprint (note: boots with the simulated executor unless you wire a pool driver). See [Deploy on Render](docs/deploy-render.md).
- **Mac app:** multi-window desktop workspace + menu-bar presence for a local engine, team coordinator, or hosted server. [Download the signed macOS `.dmg`](https://github.com/agentrail-co/software-factory/releases/download/v0.2.1/Agentrail-Factory-0.2.1-arm64.dmg) or see [apps/mac](apps/mac/README.md).
- **iOS app:** native approvals, inline diff comments, runs, insights, and widgets — ping us in the [AgentRail Discord](https://discord.gg/8jQhK2pZE) for a TestFlight invite.

---

## Project Status

Software Factory is **pre-1.0** (version `0.3.0`). The `factory/v1beta1` configuration schemas may still evolve before freeze.

**Live verification status:** The full issue → agent → offline verifier → GitHub App Check Runs → human approval → merged PR loop has **not** yet been verified end-to-end with a real GitHub App (live agent execution through Draft PR creation has been exercised with a personal token, where separation of duties blocks self-approval). Slack, Linear, Sentry, PagerDuty, web push, MCP OAuth, OpenCode/Pi live runs, multi-attempt fanout, and multi-machine tailnet sync are covered by automated tests on recorded fixtures and fakes, not yet live services. See [`CHANGELOG.md`](CHANGELOG.md) for the complete status table.

---

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `bun run web:build` fails with `SyntaxError: ... 'node:util' does not provide an export named 'styleText'` | Node is older than 24. Run `nvm use` in the repo, or install Node 24, then rebuild. |
| `bun install --frozen-lockfile` fails | Check `bun --version`. This repo requires Bun 1.4.5 or later (`bun upgrade`). |
| `factory: command not found` | [Install the CLI](#install), or define the shell function from Option A in your Factory checkout. |
| `factory up` can't bind port 7347 | Another process is using it. Pass `--port <n>`. |
| Live agent runs fail at startup with a Docker or gateway error | Live agent runs require Docker, the egress gateway image, and an agent runner image containing the agent CLI (see [`action/runner/Dockerfile.agent`](action/runner/Dockerfile.agent) and [Solo Quickstart](docs/quickstart.md)). |

---

## Documentation

Full index: [docs/README.md](docs/README.md)

| Guide | What it covers |
| --- | --- |
| [Solo Quickstart](docs/quickstart.md) | `factory init`, Docker runner & egress gateway, GitHub App, and your first live agent PR |
| [Team Quickstart](docs/team-quickstart.md) | Coordinator + workers over Tailscale/Headscale, Slack/Linear/Sentry/PagerDuty intake, directory & policies |
| [Choose Your Agent and Model](docs/agents-and-models.md) | Harness and model configuration, environment variables, local OpenAI-compatible servers, prices and token caps, and live-verification status |
| [Security Model (Rule of Two)](docs/security-model.md) | Trust boundaries, credential isolation, offline verifier, and Docker red-team suite |
| [From Symphony / Attractor / DIY Loops](docs/from-symphony.md) | Concept mapping, example workflow catalog, and local gate setup |
| [GitHub Action & verify-only mode](action/README.md) | Deterministic gates and `.factory/` config diffs on pull requests in GitHub Actions |
| [Verify-only mode](docs/verify-only.md) | `factory gate run --pr` and local `--base/--head`, exit codes, verifier images, and the web app's verify-only views |
| [Approvals](docs/approvals.md) | Exact-artifact binding, invalidation on a new version, CODEOWNERS, separation of duties, and approval channels |
| [Team context](docs/team-context.md) | Versioned decisions, conventions and runbooks packed into agent prompts; coordinator and read-only replicas |
| [Config Studio](docs/config-studio.md) | Browser editor for `.factory/` with schema validation, router form, filter simulator, and atomic apply |
| [CLI reference](packages/cli/README.md) | `init`, `baseline`, `schemas`, `plan`, `explain`, `validate`, `doctor`, `simulate`, `run`, `change-group`, `replay`, `findings`, `up`, `github-app`, and CEL scopes. Run `factory --help` for every command, including `worker`, `runner`, `replica`, `relay`, `team`, `pack`, and `autonomy` |
| [Config examples](examples/README.md) | Validated `factory/v1beta1` configs for code, fanout, SRE, DevOps, performance, and self-improvement workflows |
| [Mac app](apps/mac/README.md) | Building and running the macOS app against a local engine, team coordinator, or hosted server |
| [Deploy on Render](docs/deploy-render.md) | Running `apps/hosted` locally or on Render with SQLite or Postgres RLS |
| [Release & install channels](docs/release.md) | `get.agentrail.co` installers, npm, release archives and verification, Mac DMG, and runner images |
| [Operator runbooks](docs/runbooks/) | Coordinator restarts, offline workers, backups, upgrades, and hosted operations |
| [Architecture plan](docs/architecture-plan.md) | System design, trust boundaries, event log, sandboxes, and roadmap |
| [Decisions (ADRs)](docs/decisions/) | Architecture decision records |

---

## Contributing

Start with the [contributor roadmap](docs/roadmap.md) or browse [open requests for help](https://github.com/agentrail-co/software-factory/issues?q=is%3Aissue%20is%3Aopen%20label%3A%22help%20wanted%22).

Contributions are welcome — especially **sandbox adapters**, **harness drivers** for more agent CLIs, **built-in verification gates**, and **domain packs** (workflow templates, gates, and artifact renderers).

```sh
source ~/.nvm/nvm.sh && nvm use   # Node 24
bun install
bun run check                     # lint, typecheck, tests on Node and on Bun
```

- Read [CONTRIBUTING.md](CONTRIBUTING.md). Commits require a DCO sign-off (`git commit -s`).
- [AGENTS.md](AGENTS.md) documents workspace rules for both humans and coding agents.
- Report security vulnerabilities privately via [SECURITY.md](SECURITY.md) — never in a public issue.
- Everyone participating follows the [Code of Conduct](CODE_OF_CONDUCT.md).

Star the repository to save it. To get release notifications, choose **Watch → Custom → Releases**.

---

## License

[Apache License 2.0](LICENSE). Code copied from other projects keeps its own license, listed in [THIRD_PARTY.md](THIRD_PARTY.md).
