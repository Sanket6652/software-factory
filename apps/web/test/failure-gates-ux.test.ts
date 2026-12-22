import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BlockedActions } from "../src/components/agent/BlockedActions.tsx";
import { ALL_ACTIONS } from "../src/data/client.ts";
import { toGateEvidence, toRunDetail } from "../src/data/contract-map.ts";
import { createDemoBackend } from "../src/data/demo/backend.ts";
import { createDemoConnections } from "../src/data/demo/connections.ts";
import { OWNER } from "../src/data/demo/scenarios.ts";
import { createFixtureClient } from "../src/data/fixture-client.ts";
import { FactoryProvider } from "../src/data/react.tsx";
import { selfResolveRefusal, soloViewer } from "../src/model/access.ts";
import { blockedActions, noRetryReason } from "../src/model/phase.ts";
import type { GateEvidence } from "../src/model/types.ts";
import { ConnectionsScreen } from "../src/screens/ConnectionsScreen.tsx";
import { DecisionTab } from "../src/screens/run/DecisionTab.tsx";
import { GatesTab, sortGatesForTriage } from "../src/screens/run/GatesTab.tsx";
import { manualScheduler, NOW } from "./helpers.ts";

const detail = () => {
  const run = createDemoBackend({ now: () => NOW }).detail("r_a14", OWNER);
  if (!run) throw new Error("Expected a blocked demo run");
  return toRunDetail(run);
};

const gate = (name: string, result: GateEvidence["result"]): GateEvidence => ({
  gate: name,
  result,
  artifactHash: "test-artifact",
  enforcement: "soft_mandatory",
  kind: "command",
  summary: name,
});

const client = () => createFixtureClient({ scheduler: manualScheduler() });
const within = (el: ReactNode, factory = client()) =>
  // biome-ignore lint/correctness/noChildrenProp: FactoryProvider requires children in its props type.
  renderToStaticMarkup(createElement(FactoryProvider, { client: factory, children: el }));

describe("gate triage", () => {
  it("prioritizes evidence without mutating the input or reordering peers", () => {
    const advisory: GateEvidence = {
      ...gate("advisory-findings", "pass"),
      enforcement: "advisory",
      findings: [{ severity: "low", message: "Review this change" }],
    };
    const evidence = Object.freeze([
      gate("passing", "pass"),
      gate("pending", "pending"),
      gate("error", "error"),
      advisory,
      gate("inconclusive", "inconclusive"),
      gate("waived", "waived"),
      gate("failure", "fail"),
      gate("running", "running"),
      gate("skipped", "not_run"),
      { ...gate("clean-advisory", "pass"), enforcement: "advisory" as const },
    ]);
    expect(sortGatesForTriage(evidence).map((g) => g.gate)).toEqual([
      "error",
      "failure",
      "inconclusive",
      "advisory-findings",
      "pending",
      "running",
      "passing",
      "waived",
      "skipped",
      "clean-advisory",
    ]);
  });

  it("highlights a failing gate above a pass and shows its evidence and actions", () => {
    const run = detail();
    const hash = run.artifact?.hash;
    if (!hash) throw new Error("Expected an artifact");
    const html = within(
      createElement(GatesTab, {
        run: {
          ...run,
          evidence: [
            { ...gate("passing", "pass"), artifactHash: hash },
            { ...gate("failing", "fail"), artifactHash: hash, reproduce: "make test" },
            gate("old-failure", "fail"),
          ],
        },
      }),
    );
    expect(html).toContain("1 failing</strong> · 1 passed");
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain("Needs attention");
    expect(html).toContain('data-gate="failing" data-gate-attention="true"');
    expect(html).toContain('data-gate="passing"');
    expect(html.indexOf('data-gate="failing"')).toBeLessThan(html.indexOf('data-gate="passing"'));
    expect(html).toContain("Re-run gate");
    expect(html).toContain("Waive gate…");
    expect(html).toContain("Reproduce");
    expect(html).toContain("earlier versions");
  });
});

describe("settling an inconclusive gate (#376)", () => {
  const docsRun = () => {
    const run = createDemoBackend({ now: () => NOW }).detail("r_a30", OWNER);
    if (!run) throw new Error("Expected the inconclusive demo run");
    return toRunDetail(run);
  };

  it("offers Resolve gate on an inconclusive gate, enabled for the solo owner on their own run", () => {
    const run = docsRun();
    expect(run.requesterId).toBe(OWNER.id);
    const html = within(createElement(GatesTab, { run }));
    const card = html.slice(html.indexOf('data-gate="fail_to_pass"'));
    const button = card.slice(card.lastIndexOf("<button", card.indexOf("Resolve gate…")));
    expect(button).toContain("Resolve gate…");
    expect(button.slice(0, button.indexOf(">"))).not.toContain("disabled");
    // Only the inconclusive gate offers it
    expect(html.match(/>Resolve gate…</g)).toHaveLength(1);
  });

  it("hides it once the run has ended", () => {
    const html = within(createElement(GatesTab, { run: { ...docsRun(), state: "canceled" } }));
    expect(html).not.toContain("Resolve gate…");
  });

  it("keeps separation of duties in team mode and for hard gates", () => {
    const solo = soloViewer("u_avery");
    const team = { ...solo, mode: "team" as const };
    expect(selfResolveRefusal(solo, "soft_mandatory", "u_avery")).toBeUndefined();
    expect(selfResolveRefusal(solo, "hard_mandatory", "u_avery")).toMatch(/requester/);
    expect(selfResolveRefusal(team, "soft_mandatory", "u_avery")).toMatch(/requester/);
    expect(selfResolveRefusal(team, "soft_mandatory", "u_marco")).toBeUndefined();
  });
});

describe("legacy run decisions", () => {
  it("shows the shared root cause card for a blocked run", () => {
    const html = within(createElement(DecisionTab, { run: detail(), onTab: () => {} }));
    expect(html).toContain('aria-label="Root cause"');
    expect(html).toContain('data-check-status="confirmed"');
  });

  it("surfaces the diff as the next approval step", () => {
    const run = detail();
    const factory = client();
    const hash = run.artifact?.hash;
    if (!hash) throw new Error("Expected an artifact");
    const html = within(
      createElement(DecisionTab, {
        run: {
          ...run,
          state: "awaiting_approval",
          risk: "medium",
          approvals: [],
          policy: {
            groupLabel: "Reviewers",
            eligible: [factory.me().id],
            required: 1,
            exclude: [],
          },
          evidence: [{ ...gate("passing", "pass"), artifactHash: hash }],
        },
        onTab: () => {},
      }),
      factory,
    );
    expect(html).toContain("Next: View the diff of this version to unlock approval");
  });
});

describe("blocked-run recovery", () => {
  it("keeps guidance, waiving and cancel available for a gate failure", () => {
    const run = detail();
    const block = run.blocked;
    if (!block) throw new Error("Expected a blocked run");
    const html = renderToStaticMarkup(
      createElement(BlockedActions, {
        reason: block.reason,
        label: "gate failed",
        detail: block.detail,
        actions: blockedActions(run, ALL_ACTIONS, run.evidence),
        noRetry: noRetryReason(run),
        onAction: () => {},
      }),
    );
    expect(html).toContain('aria-label="Run recovery"');
    expect(html).toContain('data-blocked-reason="gate_failed"');
    expect(html).toContain('data-action="guide"');
    expect(html).toContain(">Guide the agent<");
    expect(html).toContain(">Waive a gate<");
    expect(html).toContain(">Cancel the run<");
    expect(html).toContain("data-no-retry");
    expect(html).not.toContain('data-action="retry"');
  });

  it("provides a copy control for the connection command", () => {
    const html = renderToStaticMarkup(
      createElement(BlockedActions, {
        reason: "needs_connection",
        label: "needs connection",
        detail: "The run needs Sentry.",
        actions: [{ id: "retry", label: "Check again", hint: "Check the connection now." }],
        connect: { command: "factory connect sentry", text: "The factory checks again." },
        onAction: () => {},
      }),
    );
    expect(html).toContain('data-connect="factory connect sentry"');
    expect(html).toContain("<code>factory connect sentry</code>");
    expect(html).toContain(">Copy command<");
    expect(html).toContain(">Check again<");
  });

  it("explains the blocked run on its deep link and highlights unconnected servers", () => {
    const data = createDemoConnections(() => NOW).list(OWNER.id);
    const live = { data, error: undefined, reload: () => {} };
    const html = within(createElement(ConnectionsScreen, { initial: "sentry", live }));
    expect(html).toContain(
      "A run is waiting on <strong>sentry</strong>. Connect it below — the factory re-checks automatically and resumes the run.",
    );
    expect(html).toContain('data-server="sentry" data-connection-attention="true"');
    expect(html).not.toContain('data-server="github" data-connection-attention="true"');
    expect(within(createElement(ConnectionsScreen, { live }))).not.toContain("A run is waiting");
  });
});

it("shows an Agentrail verdict, cost and rerun in the gates tab", () => {
  const run = detail();
  const url = "https://app.agentrail.co/executions/10000000-0000-4000-8000-000000000001?attempt=2";
  const html = within(
    createElement(GatesTab, {
      run: {
        ...run,
        verifyOnly: true,
        evidence: [
          toGateEvidence({
            name: "signup",
            state: "done",
            kind: "builtin.agentrail_simulation",
            enforcement: "advisory",
            result: "pass",
            summary: "The agent completed the job.",
            artifactHash: run.artifact?.hash ?? "",
            metrics: { attempt: 2, cost_usd: 0.25 },
            evidence: [
              { kind: "report", hash: "a".repeat(64), url, label: "View execution in Agentrail" },
            ],
          }),
        ],
      },
    }),
  );
  for (const text of [
    "Agentrail simulation · deployed product",
    "The agent completed the job.",
    "Attempt 2 · Cost $0.25",
    url,
    "Re-run simulation",
  ])
    expect(html).toContain(text);
});

it("distinguishes simulations waiting for a verdict from gates that never ran", () => {
  const run = detail();
  for (const result of ["pending", "running", "not_run"] as const) {
    const html = within(
      createElement(GatesTab, {
        run: {
          ...run,
          evidence: [
            {
              ...gate("signup", result),
              kind: "builtin.agentrail_simulation",
              artifactHash: run.artifact?.hash ?? "",
              detail: "Stopped at a required check",
            },
          ],
        },
      }),
    );
    expect(html.includes("Waiting for the Agentrail simulation verdict")).toBe(
      result !== "not_run",
    );
    if (result === "not_run") expect(html).toContain("Stopped at a required check");
  }
});
