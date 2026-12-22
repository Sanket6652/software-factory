import type { HarnessEvent, TurnResult } from "@agentrail/harness";
import type { AgentStageOutcome } from "@agentrail/workflow";
import { runCommand } from "./commands.ts";
import { fail, ok, type Step } from "./errors.ts";
import type { Attempt } from "./executor-attempt.ts";
import { minDefined } from "./executor-harness.ts";
import { wallMs } from "./executor-lease.ts";
import { REPO_DIR } from "./git.ts";
import { questionIdFor } from "./hash.ts";
import { QUESTION_FILE } from "./outputs.ts";
import { followUpPrompt, questionFollowUpPrompt } from "./prompt.ts";
import { redactDeep } from "./secrets.ts";

const MAX_TRANSCRIPT_BYTES = 16 * 1024 * 1024;

const INFRA_ERRORS = new Set([
  "harness_crashed",
  "harness_stalled",
  "spawn_failed",
  "no_terminal_event",
  "rate_limited",
  "api_error",
  "turn_timeout",
  "malformed_output",
]);

export function forward(this: Attempt, event: HarnessEvent): void {
  if (this.halt.signal.aborted || this.transcriptFull) return;
  // Every event's decoded keys and values are redacted, always: a credential JSON escapes (a
  // quote, a backslash) isn't in the event's serialized text as written, so a check of that
  // text alone would pass it through (P2-R1c 5). redactDeep then checks the serialized result,
  // for each secret raw and JSON-escaped, and withholds the payload if one survives.
  const clean = redactDeep(event, (t) => this.guard.redact(t));
  this.transcriptBytes += Buffer.byteLength(JSON.stringify(clean)) + 1;
  if (this.transcriptBytes > MAX_TRANSCRIPT_BYTES) {
    this.transcriptFull = true;
    this.interrupt();
    return;
  }
  this.events.push(clean);
  if (event.type === "session.started") this.guiding?.sessionStarted();
  try {
    this.hooks.onEvent?.(clean);
  } catch {
    // A slow or broken listener must not stop the attempt.
  }
}

export async function runTurn(
  this: Attempt,
  prompt: string,
  started: () => void,
): Promise<Step<TurnResult>> {
  const session = this.session;
  if (!session) return fail("internal_error", "no harness session", false);
  if (this.guard.leaks(prompt)) {
    return fail("secret_in_prompt", "the prompt would carry a credential into the sandbox", false);
  }
  // Goose runs plugins from the checkout, its config root and HOME, hooks included, outside the
  // tool policy. An earlier turn can add one, so look before each turn.
  if (this.request.harness === "goose" && this.sandbox) {
    const dirs = [REPO_DIR, "run/goose", "run/home"].map((d) => `${d}/.agents/plugins`);
    const found = await runCommand(
      this.sandbox,
      ["/bin/sh", "-c", `test ! -e ${dirs.join(" -a ! -e ")}`],
      { env: {}, signal: this.halt.signal },
    );
    if (found.code === null)
      return fail(
        "sandbox_failed",
        `can't check the checkout for goose plugins: ${found.error ?? found.reason}`,
        true,
      );
    if (found.code !== 0)
      return fail(
        "invalid_request",
        `goose would run plugins found in ${dirs.join(", ")} outside the tool policy`,
        false,
      );
  }
  const sent = session.sendTurn({ prompt });
  if (!sent.ok) return fail(sent.error.code, sent.error.message, sent.error.retryable);
  started();
  const pump = (async () => {
    for await (const event of sent.value.events) this.forward(event);
  })();
  // A stop that came while the turn was being sent still interrupts it.
  if (this.reason) this.interrupt();
  const [result] = await Promise.all([sent.value.result, pump]);
  return ok(result);
}

export async function turns(this: Attempt, firstPrompt: string): Promise<AgentStageOutcome> {
  const { request } = this;
  const maxFollowUps = this.deps.maxFollowUps ?? 2;
  const maxTurns = minDefined(request.limits.maxTurns, request.agent.meta.max_turns);
  let prompt = firstPrompt;
  let guide: ReturnType<NonNullable<typeof this.guiding>["next"]>;
  let followUps = 0;
  let questionFollowUps = 0;
  let sent = 0;
  const canFollow = (turns: number) =>
    (maxTurns === undefined || turns < maxTurns) &&
    (request.limits.maxCostUsd === undefined || this.usage().costUsd < request.limits.maxCostUsd);
  for (;;) {
    this.setStep(`turn ${sent + 1}`);
    const turn = await this.wait(
      "turn_timeout",
      this.progress.step,
      () =>
        this.runTurn(guide?.prompt ?? prompt, () => {
          if (guide) this.guiding?.delivered(guide.delivery);
          this.guiding?.begin(canFollow(sent + 1));
        }),
      this.deps.timeouts?.turnMs ?? wallMs(request) + 30_000,
    );
    const requested = this.guiding?.end();
    guide = undefined;
    sent += 1;
    if (this.reason) return this.stopped();
    if (this.transcriptFull)
      return this.failedWithEvidence({
        code: "transcript_too_large",
        message: `the transcript is larger than ${MAX_TRANSCRIPT_BYTES} bytes`,
        retryable: false,
      });
    if (!turn.ok) return this.failedWithEvidence(turn.error);
    const result = turn.value;
    if (result.status === "interrupted" && requested) {
      if (!canFollow(sent)) return this.budgetExceeded();
      guide = this.guiding?.next(requested);
      if (guide) continue;
    }
    if (result.status === "interrupted") {
      return this.failedWithEvidence(
        { code: "harness_interrupted", message: "the harness stopped the turn", retryable: true },
        true,
      );
    }
    if (result.status === "failed") {
      const error = result.error;
      if (error?.code === "budget_exceeded" || error?.code === "max_turns")
        return this.budgetExceeded();
      const code = error?.code ?? "harness_error";
      return this.failedWithEvidence(
        {
          code,
          message: error?.message ?? "the turn failed",
          retryable: (error?.retryable ?? false) || INFRA_ERRORS.has(code),
        },
        true,
      );
    }
    if (result.result !== undefined)
      this.summary = this.guard.redact(result.result.trim()).slice(0, 4000);
    guide = canFollow(sent) ? this.guiding?.next() : undefined;
    if (guide) continue;
    if (result.question) {
      const options = questionOptions(this.events, result.question.questionId);
      return this.question({ ...result.question, ...(options ? { options } : {}) });
    }

    this.setStep("collect outputs");
    const collected = await this.wait("sandbox_timeout", "collect outputs", () => this.collect());
    if (!collected.ok) return this.failedWithEvidence(collected.error, true);
    guide = canFollow(sent) ? this.guiding?.next() : undefined;
    if (guide) continue;
    if (collected.value.question) {
      const asked = collected.value.question;
      return this.question({
        questionId: questionIdFor({
          runId: request.runId,
          stage: request.stage,
          question: asked.question,
        }),
        text: asked.question,
        ...(asked.options ? { options: asked.options } : {}),
      });
    }
    if (collected.value.questionProblems && collected.value.questionProblems.length > 0) {
      const overBudget =
        request.limits.maxCostUsd !== undefined &&
        this.usage().costUsd >= request.limits.maxCostUsd;
      if (overBudget) return this.budgetExceeded();
      if (
        questionFollowUps >= Math.min(1, maxFollowUps) ||
        followUps >= maxFollowUps ||
        (maxTurns !== undefined && sent >= maxTurns)
      ) {
        return this.failedWithEvidence(
          {
            code: "question_invalid",
            message: `the agent wrote an invalid question in ${QUESTION_FILE}: ${collected.value.questionProblems.join("; ")}`,
            retryable: false,
          },
          true,
        );
      }
      questionFollowUps += 1;
      followUps += 1;
      prompt = questionFollowUpPrompt(collected.value.questionProblems);
      continue;
    }
    if (collected.value.problems.length === 0) return this.finish(collected.value);

    const overBudget =
      request.limits.maxCostUsd !== undefined && this.usage().costUsd >= request.limits.maxCostUsd;
    if (overBudget) return this.budgetExceeded();
    if (followUps >= maxFollowUps || (maxTurns !== undefined && sent >= maxTurns)) {
      return this.failedWithEvidence(
        {
          code: "output_invalid",
          message: `the agent did not produce its outputs: ${collected.value.problems.join("; ")}`,
          retryable: false,
        },
        true,
      );
    }
    followUps += 1;
    prompt = followUpPrompt(collected.value.problems, this.outputs);
  }
}

/** The ask tool's `options`, when the agent gave a list of strings. */
function questionOptions(
  events: readonly HarnessEvent[],
  questionId: string,
): string[] | undefined {
  const call = events.find((e) => e.type === "tool.started" && e.callId === questionId);
  if (call?.type !== "tool.started") return undefined;
  const input = call.input as { options?: unknown } | null;
  const options = input?.options;
  if (!Array.isArray(options) || options.length === 0) return undefined;
  if (!options.every((o) => typeof o === "string")) return undefined;
  return options as string[];
}
