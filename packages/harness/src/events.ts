/**
 * Normalized harness events: what every driver emits, whatever agent CLI or
 * server sits underneath. Shaped after T3 Code's `ProviderAdapterV2Event`
 * (provider-core, commit f9b19a7), cut down to what a factory stage needs.
 *
 * Ordering rules every driver must keep (the conformance suite checks them):
 * - Within a session, `seq` starts at 1 and increases by exactly 1.
 * - Each turn starts with `turn.started` and ends with exactly one
 *   `turn.completed`. Nothing for that turn comes after it.
 * - `tool.completed` follows a `tool.started` with the same `callId`, and no
 *   tool call is left open at `turn.completed`: on interrupt or failure the
 *   driver closes it with status `cancelled`.
 * - `command.executed` and `file.changed` are derived facts. They follow the
 *   `tool.completed` of the call that caused them.
 */

/** Which agent CLI or server runs inside the sandbox. */
export type HarnessKind =
  | "claude-code"
  | "codex"
  | "opencode"
  | "pi"
  | "gemini"
  | "goose"
  | "acp"
  | "fake";

export type MessageChannel = "text" | "reasoning";

export type ToolKind =
  | "command"
  | "file_read"
  | "file_change"
  | "search"
  | "web"
  | "mcp"
  | "subagent"
  | "question"
  | "plan"
  | "other";

export type ToolStatus = "ok" | "error" | "denied" | "cancelled";

export type FileChangeKind = "add" | "update" | "delete";

/**
 * Token counts, normalized across vendors.
 *
 * - `inputTokens` counts every prompt token, cached or not. Anthropic reports
 *   cache reads and writes outside `input_tokens`; we add them back in.
 *   OpenAI already includes cached tokens in `input_tokens`.
 * - `cacheReadTokens` and `cacheWriteTokens` are subsets of `inputTokens`.
 * - `reasoningTokens` is a subset of `outputTokens` where the vendor reports it.
 */
export interface Usage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly reasoningTokens: number;
}

/**
 * Cost in USD. `reported` comes from the harness itself (Claude Code's
 * `total_cost_usd`); `estimated` is computed from a caller-supplied price
 * table; `unknown` means neither was available. Never a silent zero.
 */
export interface Cost {
  readonly usd: number | null;
  readonly source: "reported" | "estimated" | "unknown";
}

export type HarnessErrorCode =
  /** A stdout line was not JSON, or not an object with a string `type`. Non-fatal. */
  | "malformed_output"
  /** The process exited before a terminal event, other than through our interrupt. */
  | "harness_crashed"
  /** No output for longer than the idle timeout. The driver killed the process. */
  | "harness_stalled"
  /** The turn ran past its wall-clock limit. The driver killed the process. */
  | "turn_timeout"
  /** The process exited cleanly but never sent a terminal event. */
  | "no_terminal_event"
  | "spawn_failed"
  | "auth_failed"
  | "rate_limited"
  | "max_turns"
  | "budget_exceeded"
  /** The model API failed and the harness gave up. */
  | "api_error"
  /** The harness reported a failure we have no finer code for. */
  | "harness_error"
  /** A tool call was denied and the policy says a denial fails the turn. */
  | "permission_denied"
  /** A resume bundle from another harness or driver, or with no session id. */
  | "resume_mismatch"
  | "turn_in_progress"
  | "session_closed"
  /** The session env carried a raw credential. See §5.6: keys stay outside the box. */
  | "secret_in_env"
  | "invalid_spec";

export interface HarnessError {
  readonly code: HarnessErrorCode;
  readonly message: string;
  /** True when this error ends the turn. */
  readonly fatal: boolean;
  /** True when trying the same turn again later may succeed. */
  readonly retryable: boolean;
  /** HTTP status from the model API, when the harness reported one. */
  readonly status?: number;
}

export type TurnStatus = "completed" | "failed" | "interrupted";

/** A permission decision taken without a human. Factory runs never wait on one. */
export interface PermissionDecisionRecord {
  readonly decision: "allow" | "deny";
  /** Who decided: our policy function, or the harness applying the flags we set. */
  readonly decidedBy: "policy" | "harness";
  readonly reason: string;
}

export type HarnessEventBody =
  | {
      readonly type: "turn.started";
      /** Set when this turn continues a native session (resume or follow-up). */
      readonly resumeSessionId?: string;
    }
  | {
      readonly type: "session.started";
      /** The harness's own session or thread id. Resume uses it. */
      readonly sessionId: string;
      readonly model?: string;
      readonly cwd?: string;
      /** Tools the harness says it loaded. §5.4: check this against the profile. */
      readonly tools?: readonly string[];
      readonly mcpServers?: readonly { readonly name: string; readonly status: string }[];
      readonly permissionMode?: string;
      readonly harnessVersion?: string;
    }
  | {
      readonly type: "message.delta";
      readonly messageId: string;
      readonly channel: MessageChannel;
      readonly text: string;
    }
  | {
      readonly type: "message.completed";
      readonly messageId: string;
      readonly channel: MessageChannel;
      readonly text: string;
    }
  | {
      readonly type: "tool.started";
      readonly callId: string;
      /** The harness's tool name, e.g. `Bash`, `Edit`, `mcp__github__get_issue`, `shell`. */
      readonly name: string;
      readonly kind: ToolKind;
      readonly input: unknown;
      /** The tool call this one runs under (Claude subagents). */
      readonly parentCallId?: string;
    }
  | {
      readonly type: "tool.completed";
      readonly callId: string;
      readonly name: string;
      readonly status: ToolStatus;
      /** Tool output as text, truncated to the driver's output limit. */
      readonly output?: string;
      readonly truncated?: boolean;
    }
  | {
      readonly type: "command.executed";
      readonly callId: string;
      readonly command: string;
      /** Null when the harness does not report it (Claude Code's Bash tool). */
      readonly exitCode: number | null;
      readonly status: "completed" | "failed" | "declined" | "cancelled";
    }
  | {
      readonly type: "file.changed";
      readonly callId: string;
      readonly path: string;
      readonly kind: FileChangeKind;
    }
  | {
      readonly type: "plan.updated";
      readonly items: readonly { readonly text: string; readonly done: boolean }[];
    }
  | {
      /**
       * The agent asked a question through the factory `ask` tool (§5.4). The
       * run moves to `awaiting_input` once the turn ends; the answer arrives as
       * the next turn, in a resumed session.
       */
      readonly type: "question.asked";
      readonly questionId: string;
      readonly text: string;
    }
  | {
      /**
       * A tool call needed permission. It is always resolved without a human:
       * either by our policy or by the harness applying the flags we set. The
       * event is a record, never a prompt.
       */
      readonly type: "permission.requested";
      readonly requestId: string;
      readonly tool: string;
      readonly input: unknown;
      readonly resolution: PermissionDecisionRecord;
    }
  | {
      readonly type: "usage";
      readonly usage: Usage;
      readonly cost: Cost;
      readonly model?: string;
    }
  | { readonly type: "error"; readonly error: HarnessError }
  | {
      /**
       * A valid JSON record whose `type` (or subtype) the mapper did not recognize.
       * Kept raw so forward-compatible harness events are never lost or crash a turn.
       */
      readonly type: "raw";
      /** The harness record's `type` string. */
      readonly rawType: string;
      /** The parsed JSON object as emitted by the harness. */
      readonly payload: Readonly<Record<string, unknown>>;
    }
  | {
      readonly type: "turn.completed";
      readonly status: TurnStatus;
      /** The final answer text, when the harness gave one. */
      readonly result?: string;
      readonly sessionId?: string;
      readonly usage: Usage;
      readonly cost: Cost;
      /** Set when status is `failed`; the same error was also emitted as an `error` event. */
      readonly error?: HarnessError;
      /** Set when the agent called the `ask` tool this turn. */
      readonly question?: { readonly questionId: string; readonly text: string };
    };

export type HarnessEventType = HarnessEventBody["type"];

/** An event as a session emits it: the body plus its position. */
export type HarnessEvent = HarnessEventBody & {
  readonly seq: number;
  /** 1-based turn ordinal within the session, counting resumed turns. */
  readonly turn: number;
};

export type EventOf<T extends HarnessEventType> = Extract<HarnessEvent, { type: T }>;

export const ZERO_USAGE: Usage = Object.freeze({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
});

export const UNKNOWN_COST: Cost = Object.freeze({ usd: null, source: "unknown" as const });

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    reasoningTokens: a.reasoningTokens + b.reasoningTokens,
  };
}

/** Sums costs. Any unknown part makes the sum unknown; any estimate makes it an estimate. */
export function addCost(a: Cost, b: Cost): Cost {
  if (a.usd === null || b.usd === null) return UNKNOWN_COST;
  const source = a.source === "estimated" || b.source === "estimated" ? "estimated" : "reported";
  return { usd: a.usd + b.usd, source };
}

export function harnessError(
  code: HarnessErrorCode,
  message: string,
  options: { fatal?: boolean; retryable?: boolean; status?: number } = {},
): HarnessError {
  const error: HarnessError = {
    code,
    message,
    fatal: options.fatal ?? true,
    retryable: options.retryable ?? false,
  };
  return options.status === undefined ? error : { ...error, status: options.status };
}
