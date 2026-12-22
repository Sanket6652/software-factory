import { createHash } from "node:crypto";
import type { HarnessCapabilities } from "./capabilities.ts";
import { MODEL_PROXY_PLACEHOLDER_KEY, type SessionSpec } from "./driver.ts";
import { createGooseMapper } from "./mappers/goose.ts";
import { isRecord, type Rec } from "./mappers/util.ts";
import { type PermissionPolicy, ruleMatches } from "./permission.ts";
import { type ExecProtocol, isOpenAiProxy, OPENCODE_EXEC_CAPABILITIES } from "./protocols.ts";

export const GOOSE_EXEC_CAPABILITIES: HarnessCapabilities = {
  ...OPENCODE_EXEC_CAPABILITIES,
  harness: "goose",
  driver: "goose-exec",
  verified: "recorded",
  sessions: {
    supportsResume: true,
    exposesNativeSessionId: false,
    resumeAcrossSandboxes: "none",
    supportsFork: false,
  },
  streaming: { assistantText: "delta", reasoning: "delta", toolOutput: "final" },
  approvals: {
    enforcement: "whole-tool",
    liveCallback: false,
    reportsDenials: false,
    toolAllowlist: true,
  },
  usage: { tokens: "per-turn", costUsd: "reported", cacheTokens: true, reasoningTokens: false },
  planning: { emitsPlan: false, questions: "mcp-tool" },
};

/**
 * Goose's developer tools, and the rule names that stand for each. `read_image` is left out:
 * it also fetches URLs, which no rule here grants.
 */
const DEVELOPER_TOOLS: Record<string, readonly string[]> = {
  shell: ["Bash"],
  write: ["Write"],
  edit: ["Edit", "MultiEdit"],
  tree: ["Read", "Glob", "Grep", "LS"],
};

const nameOf = (rule: string) => rule.split("(")[0] ?? rule;
const hasArgs = (rule: string) => rule.includes("(");
const matches = (rule: string, tool: string) => ruleMatches(nameOf(rule), { tool, input: {} });

function developerTools(policy: PermissionPolicy): string[] {
  return Object.entries(DEVELOPER_TOOLS)
    .filter(([, names]) => {
      const hit = (rule: string) => names.some((n) => matches(rule, n));
      if (policy.denyTools.some(hit)) return false;
      // An allow with an argument pattern would widen to the whole tool: drop it.
      return (
        policy.mode === "sandbox-boundary" || policy.allowTools.some((r) => !hasArgs(r) && hit(r))
      );
    })
    .map(([tool]) => tool);
}

/** Whether goose can write a file under this policy. It can't limit `write` or `shell` to a path. */
export function gooseCanWrite(policy: PermissionPolicy): boolean {
  return developerTools(policy).some((tool) => tool === "write" || tool === "shell");
}

/** The EXTENSIONS config goose reads: policy-filtered developer tools plus the run's MCP servers. */
function extensions(spec: SessionSpec): string {
  const policy = spec.permissions;
  const out: Record<string, unknown> = {};
  // A caller's own developer list still applies: the policy can only narrow it.
  let configured: Rec = {};
  try {
    const parsed: unknown = JSON.parse(spec.env.EXTENSIONS ?? "{}");
    if (isRecord(parsed)) configured = parsed;
  } catch {}
  const dev = configured.developer;
  const ownTools = isRecord(dev) && Array.isArray(dev.available_tools) ? dev.available_tools : [];
  const off = isRecord(dev) && dev.enabled === false;
  const tools = off
    ? []
    : developerTools(policy).filter((t) => ownTools.length === 0 || ownTools.includes(t));
  // Empty available_tools means every tool to goose, so no tools (or a caller's disable) means no extension.
  if (tools.length > 0)
    out.developer = { enabled: true, type: "platform", name: "developer", available_tools: tools };
  for (const [name, entry] of Object.entries(configured)) {
    if (name === "developer" || !isRecord(entry)) continue;
    const server = `mcp__${name}`;
    const whole = (rule: string) => matches(rule, server) || matches(rule, `${server}__`);
    if (policy.denyTools.some(whole)) continue;
    const allowAll =
      policy.mode === "sandbox-boundary" || policy.allowTools.some((r) => !hasArgs(r) && whole(r));
    // Only exact names can be listed; a pattern can't be expanded without the server's tool list.
    const exact = policy.allowTools.filter(
      (r) => !hasArgs(r) && r.startsWith(`${server}__`) && !r.includes("*"),
    );
    // A deny that could name one of this server's tools: compare up to its first wildcard.
    const denied = policy.denyTools.some((r) => {
      const [head = "", ...rest] = nameOf(r).split("*");
      return head.startsWith(`${server}__`) || (rest.length > 0 && `${server}__`.startsWith(head));
    });
    if (allowAll) {
      // A single denied tool can't be expressed against "all tools".
      if (!denied) out[name] = entry;
      continue;
    }
    // The extension's own list still applies: the policy can only narrow it.
    const own = Array.isArray(entry.available_tools) ? entry.available_tools : [];
    const listed = exact
      .map((r) => r.slice(server.length + 2))
      .filter((t) => own.length === 0 || own.includes(t))
      .filter((t) => !policy.denyTools.some((d) => matches(d, `${server}__${t}`)));
    if (listed.length > 0) out[name] = { ...entry, available_tools: listed };
  }
  return JSON.stringify(out);
}

/** `factory-<run>-<stage>`: goose's stream has no session id, so the factory names the session. */
function sessionName(spec: SessionSpec): string {
  return `factory-${spec.runId}-${spec.stageId}`.replace(/[^A-Za-z0-9_-]/g, "-");
}

export function gooseProtocol(): ExecProtocol {
  return {
    harness: "goose",
    driverId: "goose-exec",
    binary: "goose",
    capabilities: GOOSE_EXEC_CAPABILITIES,
    invocation({ spec, prompt, resumeSessionId }) {
      // The proxy URL decides the provider, since it is the route the key and host go to.
      const openai = spec.modelProxy
        ? /\/(?:openai|ollama|openai-compatible)(?:\/v1)?\/?$/i.test(spec.modelProxy.baseUrl)
        : isOpenAiProxy(spec);
      const args = ["run", "--quiet", "--output-format", "stream-json", "--instructions", "-"];
      args.push(
        ...(resumeSessionId
          ? ["--resume", "--name", resumeSessionId]
          : ["--name", sessionName(spec)]),
      );
      // With a proxy, spec.model is already the native id (the stage strips the vendor once).
      // Without one, the prefix only chooses the provider, so drop exactly one.
      if (spec.model)
        args.push(
          "--model",
          spec.modelProxy ? spec.model : spec.model.replace(/^(anthropic|openai)\//, ""),
        );
      if (spec.model || spec.modelProxy) args.push("--provider", openai ? "openai" : "anthropic");
      if (spec.limits?.maxTurns !== undefined)
        args.push("--max-turns", String(spec.limits.maxTurns));

      const env: Record<string, string> = {
        GOOSE_MODE: "auto",
        GOOSE_DISABLE_KEYRING: "1",
        GOOSE_TELEMETRY_ENABLED: "false",
        GOOSE_DISABLE_SESSION_NAMING: "true",
        CONTEXT_FILE_NAMES: "[]",
        EXTENSIONS: extensions(spec),
      };
      if (spec.isolation?.configDir) env.GOOSE_PATH_ROOT = spec.isolation.configDir;
      if (spec.modelProxy) {
        if (openai) {
          env.OPENAI_BASE_URL = spec.modelProxy.baseUrl;
          env.OPENAI_API_KEY = MODEL_PROXY_PLACEHOLDER_KEY;
        } else {
          env.ANTHROPIC_HOST = spec.modelProxy.baseUrl;
          env.ANTHROPIC_API_KEY = MODEL_PROXY_PLACEHOLDER_KEY;
        }
      }
      // Goose runs a prompt starting with `!` or `/` as a shell or slash command.
      return { args, env, stdin: /^[\s\u0085]*[!/]/.test(prompt) ? `Task:\n${prompt}` : prompt };
    },
    createMapper(spec, prior) {
      return createGooseMapper({
        sessionId: prior?.sessionId ?? sessionName(spec),
        ...(spec.askTool ? { askTool: spec.askTool } : {}),
        ...(prior ? { prior } : {}),
      });
    },
    // `--resume` restores the extensions saved in the session and ignores EXTENSIONS.
    resumeKey: (spec) => createHash("sha256").update(extensions(spec)).digest("hex"),
    stateFiles: () => [],
  };
}
