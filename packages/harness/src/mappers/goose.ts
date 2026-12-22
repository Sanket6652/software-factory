/**
 * `goose run --output-format stream-json` → normalized events (goose v1.63.0,
 * crates/goose-cli/src/session/mod.rs and oi-kit-provider-types message.rs).
 * Goose's stream carries no session id, so the driver names the session and passes it in.
 */

import type { Cost, HarnessErrorCode, HarnessEventBody, ToolKind, Usage } from "../events.ts";
import { harnessError } from "../events.ts";
import type { MappedRecord, ProtocolMapper } from "../turn.ts";
import { sessionStream } from "./session-stream.ts";
import { isRecord, num, opt, type Rec, str } from "./util.ts";

export interface GooseMapperOptions {
  readonly sessionId?: string;
  /** The factory `ask` tool name. Default `mcp__factory__ask`. */
  readonly askTool?: string;
  /** Goose reports totals for the whole session; the turn's share is the total minus this. */
  readonly prior?: { readonly usage: Usage; readonly cost: Cost };
}

function kind(name: string): ToolKind {
  switch (name.replace(/^developer__/, "")) {
    case "shell":
      return "command";
    case "write":
    case "edit":
      return "file_change";
    case "tree":
      return "search";
    case "read_image":
      return "file_read";
    default:
      return name.includes("__") ? "mcp" : "other";
  }
}

const KIND_CODES: Record<string, HarnessErrorCode> = {
  authentication: "auth_failed",
  creditsExhausted: "budget_exceeded",
  resourceExhausted: "max_turns",
};

function errorFrom(kindName: string | undefined, text: string) {
  const byKind = kindName ? KIND_CODES[kindName] : undefined;
  if (byKind) return harnessError(byKind, text);
  if (/\b40[13]\b|authentication/i.test(text)) return harnessError("auth_failed", text);
  if (/\b429\b|rate.?limit/i.test(text))
    return harnessError("rate_limited", text, { retryable: true });
  return harnessError("harness_error", text);
}

export function createGooseMapper(options: GooseMapperOptions = {}): ProtocolMapper {
  const askTool = options.askTool ?? "mcp__factory__ask";
  const stream = sessionStream();
  let started = false;
  let messageId: string | null | undefined;
  let errorKind: string | undefined;

  const known = (events: HarnessEventBody[]): MappedRecord => {
    if (!started) {
      started = true;
      events.unshift({ type: "session.started", sessionId: options.sessionId ?? "goose" });
    }
    return { known: true, events };
  };

  function toolText(value: unknown): string {
    if (!isRecord(value) || !Array.isArray(value.content)) return "";
    return value.content
      .filter(isRecord)
      .map((c) => str(c.text) ?? "")
      .join("\n");
  }

  function block(b: Rec, role: unknown, events: HarnessEventBody[]) {
    switch (b.type) {
      case "text":
      case "thinking": {
        if (role !== "assistant") return;
        const thinking = b.type === "thinking";
        const text = str(thinking ? b.thinking : b.text);
        if (text) events.push(...stream.append(thinking ? "reasoning" : "text", text));
        return;
      }
      case "toolRequest": {
        const id = str(b.id);
        if (!id) return;
        const call = isRecord(b.toolCall) ? b.toolCall : {};
        const value = isRecord(call.value) ? call.value : undefined;
        const name = str(value?.name);
        if (call.status !== "success" || !name) {
          events.push(
            ...stream.start(id, "invalid", "other", {}),
            ...stream.finish(id, true, str(call.error) ?? "invalid tool call"),
          );
          return;
        }
        const args = isRecord(value?.arguments) ? value.arguments : {};
        const asks = `mcp__${name}` === askTool;
        events.push(...stream.start(id, name, asks ? "question" : kind(name), args));
        if (asks)
          events.push({
            type: "question.asked",
            questionId: id,
            text: str(args.question) ?? JSON.stringify(args),
          });
        return;
      }
      case "toolResponse": {
        const id = str(b.id);
        if (!id) return;
        const result = isRecord(b.toolResult) ? b.toolResult : {};
        const value = isRecord(result.value) ? result.value : undefined;
        const failed = result.status !== "success" || value?.isError === true;
        const structured = isRecord(value?.structuredContent) ? value.structuredContent : {};
        const exitCode = num(structured.exit_code) ?? null;
        const done = stream.finish(
          id,
          failed || (exitCode !== null && exitCode !== 0),
          result.status === "success" ? toolText(value) : (str(result.error) ?? ""),
        );
        for (const e of done) events.push(e.type === "command.executed" ? { ...e, exitCode } : e);
        return;
      }
      case "error":
        errorKind = str(b.kind);
        return;
    }
  }

  return {
    emitUnknownRecords: true,
    map(rec) {
      switch (rec.type) {
        case "message": {
          const events: HarnessEventBody[] = [];
          const m = isRecord(rec.message) ? rec.message : {};
          const metadata = isRecord(m.metadata) ? m.metadata : {};
          const id = typeof m.id === "string" ? m.id : null;
          if (id === null || id !== messageId) events.push(...stream.flush());
          messageId = id;
          if (metadata.userVisible !== false && Array.isArray(m.content))
            for (const b of m.content) if (isRecord(b)) block(b, m.role, events);
          return known(events);
        }
        case "notification":
          return known([]);
        case "error": {
          const events = stream.flush();
          const text = str(rec.error) ?? "goose failed";
          return {
            ...known(events),
            terminal: { status: "failed", error: errorFrom(errorKind, text) },
          };
        }
        case "complete": {
          const events = stream.flush();
          const prior = options.prior;
          const field = (name: string, before = 0) => {
            const v = num(rec[name]);
            return v === undefined ? undefined : Math.max(0, v - before);
          };
          const input = field("input_tokens", prior?.usage.inputTokens);
          const output = field("output_tokens", prior?.usage.outputTokens);
          const read = field("cache_read_input_tokens", prior?.usage.cacheReadTokens);
          const write = field("cache_write_input_tokens", prior?.usage.cacheWriteTokens);
          const usage =
            input === undefined && output === undefined && read === undefined && write === undefined
              ? undefined
              : {
                  inputTokens: input ?? 0,
                  outputTokens: output ?? 0,
                  cacheReadTokens: read ?? 0,
                  cacheWriteTokens: write ?? 0,
                  reasoningTokens: 0,
                };
          const total = num(rec.cost_usd);
          const before = prior ? prior.cost.usd : 0;
          return {
            ...known(events),
            terminal: {
              status: "completed",
              ...opt("usage", usage),
              ...opt(
                "cost",
                total === undefined || before === null
                  ? undefined
                  : {
                      usd: Math.max(0, total - before),
                      source: "reported" as const,
                    },
              ),
              ...opt("result", stream.result()),
            },
          };
        }
        default:
          return { known: false, events: [] };
      }
    },
  };
}
