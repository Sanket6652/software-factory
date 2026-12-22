/** Shared by the golden test and the script that regenerates the goldens. */
import { fileURLToPath } from "node:url";
import { addCost, addUsage, type Cost, type Usage, ZERO_USAGE } from "../src/index.ts";
import type { FixtureScenario, ReplayResult } from "../src/testkit/support.ts";
import { fixtureLines, replayTurn } from "../src/testkit/support.ts";

export function goldenPath(scenario: string, turnIndex: number): string {
  const name = `${scenario.replace("/", ".")}.turn${turnIndex + 1}.events.json`;
  return fileURLToPath(new URL(`../fixtures/golden/${name}`, import.meta.url));
}

export function goldenReplay(scenario: FixtureScenario, turnIndex: number): ReplayResult {
  const turn = scenario.turns[turnIndex];
  if (!turn) throw new Error(`${scenario.name} has no turn ${turnIndex + 1}`);
  // Goose reports session totals, so a later turn needs what the earlier turns added up to.
  let usage: Usage = ZERO_USAGE;
  let cost: Cost = { usd: 0, source: "reported" };
  if (scenario.harness === "goose")
    for (let i = 0; i < turnIndex; i++) {
      const { state } = goldenReplay(scenario, i);
      usage = addUsage(usage, state.usage);
      cost = addCost(cost, state.cost);
    }
  return replayTurn({
    harness: scenario.harness,
    lines: fixtureLines(turn.stdout),
    turn: turnIndex + 1,
    ...(turnIndex > 0 ? { resumeSessionId: scenario.sessionId } : {}),
    ...(scenario.harness === "goose"
      ? { goose: { sessionId: scenario.sessionId, prior: { usage, cost } } }
      : {}),
  });
}
