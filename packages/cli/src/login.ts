/**
 * `factory login`: asks `factory up` on the owner socket for a one-time login code
 * (`TEAM_API_ROUTES.loginCode`) and prints the link that spends it, with when it expires.
 *
 * The code is a bearer secret for an owner session. It appears once, inside the printed link, on
 * stdout: never on stderr, in an error message, or anywhere else, even when the answer is
 * malformed.
 *
 * So every diagnostic here is a fixed sentence, chosen by the HTTP status and by an `AccessError`
 * code this CLI knows (`FIXED`). Nothing else from an answer's body is printed: not the server's
 * `error` text, not a coordinator it names, not an unknown code. A server that put a login link
 * into a refusal (a mismatched version, a failure that echoes its state) can't get it to stderr.
 */
import { type LoginCodeResponse, TEAM_API_ROUTES } from "@agentrail/contracts";
import type { LoginArgs } from "./login-args.ts";
import {
  describeAccessError,
  describeOtherStatus,
  ownerSocketPath,
  postOwner,
} from "./team-client.ts";

export interface LoginRuntime {
  cwd: string;
  out: (text: string) => void;
  err: (text: string) => void;
  /** For "expires in …". Default: Date.now. */
  now?: () => number;
  /** How long to wait for `factory up`. Default: OWNER_SOCKET_TIMEOUT_MS. */
  timeoutMs?: number;
}

const WHAT = "open a login link";
/** Diagnostics that repeat nothing of the answer's body (`Diagnostics` in team-client.ts). */
const FIXED = { fixed: true } as const;

/** The link to print, or undefined when the answer isn't a `LoginCodeResponse` worth trusting. */
function readAnswer(body: unknown): { url: string; expiresAt: number } | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const { code, url, expiresAt } = body as Partial<Record<keyof LoginCodeResponse, unknown>>;
  if (typeof code !== "string" || typeof url !== "string" || typeof expiresAt !== "string")
    return undefined;
  // Printed to a terminal: no control characters, and only a web page to open.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the point is to find them
  if (/[\u0000-\u001f\u007f-\u009f\s]/.test(url)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  const at = Date.parse(expiresAt);
  if (!Number.isFinite(at)) return undefined;
  return { url, expiresAt: at };
}

function until(expiresAt: number, now: number): string {
  const seconds = Math.round((expiresAt - now) / 1000);
  const when = new Date(expiresAt).toISOString().replace(/\.\d{3}Z$/, "Z");
  if (seconds <= 0)
    return `It expired at ${when} by this machine's clock: check the clock, then run factory login again.`;
  return `It works once, until ${when} (in ${seconds} s).`;
}

export async function loginCommand(args: LoginArgs, rt: LoginRuntime): Promise<number> {
  const socketPath = ownerSocketPath(rt.cwd, args.stateDir);
  const result = await postOwner(
    socketPath,
    TEAM_API_ROUTES.loginCode,
    {},
    rt.timeoutMs !== undefined ? { timeoutMs: rt.timeoutMs } : {},
  );
  if (!result.ok) {
    rt.err(`factory login: ${result.error.message}\n`);
    return 1;
  }
  const { status, body } = result.value;
  if (status >= 200 && status < 300) {
    const answer = readAnswer(body);
    if (!answer) {
      // Never echo the body: it may hold the code.
      rt.err(
        "factory login: factory up's answer isn't a login link this CLI can read (is the CLI older or newer than factory up?). Nothing was printed.\n",
      );
      return 1;
    }
    rt.out(
      `Open this link in your browser to sign in as the owner. ${until(answer.expiresAt, (rt.now ?? Date.now)())}\n\n  ${answer.url}\n\nDon't share it: whoever opens it first is signed in as you.\n`,
    );
    return 0;
  }
  let message: string | undefined;
  if (status === 404)
    message =
      "This factory up has no login route: it is in solo mode, where the web UI needs no login (open it directly) unless factory up runs with --workspace-daemon, or it predates factory login.";
  else if (status === 401 || status === 403 || status === 503)
    message = describeAccessError(body, WHAT, FIXED);
  rt.err(`factory login: ${message ?? describeOtherStatus(status, body, WHAT, FIXED)}\n`);
  return 1;
}
