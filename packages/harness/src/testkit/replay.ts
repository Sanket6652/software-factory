/**
 * Replaying a recorded stream through a mapper and the turn tracker, with no
 * process. This is the fast path for mapper tests and golden files.
 */

import type { PriceTable } from "../driver.ts";
import type { HarnessError, HarnessEvent, HarnessKind } from "../events.ts";
import { createGeminiMapper } from "../gemini.ts";
import { createClaudeStreamJsonMapper } from "../mappers/claude.ts";
import { createCodexExecJsonMapper } from "../mappers/codex.ts";
import { createGooseMapper, type GooseMapperOptions } from "../mappers/goose.ts";
import { createOpenCodeJsonMapper } from "../mappers/opencode.ts";
import { createPiJsonMapper } from "../mappers/pi.ts";
import { DEFAULT_PERMISSION_POLICY, type PermissionPolicy } from "../permission.ts";
import {
  createTurnTracker,
  type ProtocolMapper,
  type TurnOutcome,
  type TurnTrackerState,
} from "../turn.ts";

export function mapperFor(
  harness: HarnessKind,
  askTool?: string,
  goose?: GooseMapperOptions,
): ProtocolMapper {
  const options = askTool ? { askTool } : {};
  switch (harness) {
    case "claude-code":
      return createClaudeStreamJsonMapper(options);
    case "codex":
      return createCodexExecJsonMapper(options);
    case "opencode":
      return createOpenCodeJsonMapper(options);
    case "gemini":
      return createGeminiMapper();
    case "goose":
      return createGooseMapper({ ...options, ...goose });
    case "pi":
      return createPiJsonMapper(options);
    default:
      throw new Error(`no mapper for ${harness}`);
  }
}

export interface ReplayOptions {
  readonly harness: HarnessKind;
  readonly lines: readonly string[];
  readonly turn?: number;
  readonly firstSeq?: number;
  readonly resumeSessionId?: string;
  readonly permissions?: PermissionPolicy;
  /** How the process ended. Default: exited with code 0. */
  readonly outcome?: TurnOutcome;
  /** Interrupt after this many lines (the rest are still fed, as a real stream would). */
  readonly interruptAfter?: number;
  readonly model?: string;
  /** Goose only: its stream has no session id, and it reports running totals (`prior`). */
  readonly goose?: GooseMapperOptions;
  readonly priceTable?: PriceTable;
}

export interface ReplayResult {
  readonly events: readonly HarnessEvent[];
  readonly state: TurnTrackerState;
  /** Set when the tracker asked the driver to stop the process. */
  readonly stoppedAt?: number;
}

export function replayTurn(options: ReplayOptions): ReplayResult {
  const tracker = createTurnTracker({
    turn: options.turn ?? 1,
    firstSeq: options.firstSeq ?? 1,
    mapper: mapperFor(options.harness, undefined, {
      ...(options.resumeSessionId !== undefined ? { sessionId: options.resumeSessionId } : {}),
      ...options.goose,
    }),
    permissions: options.permissions ?? DEFAULT_PERMISSION_POLICY,
    ...(options.resumeSessionId !== undefined ? { resumeSessionId: options.resumeSessionId } : {}),
    ...(options.model ? { model: options.model } : {}),
    ...(options.priceTable ? { priceTable: options.priceTable } : {}),
  });
  const events: HarnessEvent[] = [...tracker.start()];
  let stoppedAt: number | undefined;
  let stop: HarnessError | undefined;
  options.lines.forEach((line, i) => {
    if (options.interruptAfter === i) tracker.markInterrupted();
    if (stop) return;
    const out = tracker.line(line);
    events.push(...out.events);
    if (out.stop) {
      stoppedAt = i;
      stop = out.stop;
    }
  });
  const outcome: TurnOutcome =
    options.outcome ??
    (stop
      ? { kind: "killed", error: stop, exit: { code: null, signal: "SIGTERM" } }
      : options.interruptAfter !== undefined
        ? { kind: "interrupted", exit: { code: 130, signal: null } }
        : { kind: "exited", exit: { code: 0, signal: null } });
  events.push(...tracker.finish(outcome));
  return stoppedAt === undefined
    ? { events, state: tracker.state }
    : { events, state: tracker.state, stoppedAt };
}
