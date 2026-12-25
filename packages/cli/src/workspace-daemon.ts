/**
 * How `factory up --workspace-daemon` finds a running `factory daemon`: a file in the daemon's
 * state directory with its address and token, together so a restart never leaves one of each.
 * Only the user may read it. One left by a crash is harmless: its token died with that daemon.
 */
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const ENDPOINT_FILE = "endpoint.json";
export type DaemonEndpoint = { url: string; token: string };

const MAX_BYTES = 4096;
const TOKEN = /^[!-~]{16,512}$/;

export const defaultDaemonStateDir = () => join(homedir(), ".agentrail", "daemon");

/** Returns what removes the file, unless another daemon has replaced it by then. */
export function writeEndpoint(stateDir: string, endpoint: DaemonEndpoint): () => void {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const path = join(stateDir, ENDPOINT_FILE);
  const text = `${JSON.stringify(endpoint)}\n`;
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, text, { mode: 0o600, flag: "wx" });
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
  return () => {
    try {
      if (readFileSync(path, "utf8") === text) rmSync(path, { force: true });
    } catch {
      // Already removed.
    }
  };
}

/** Text of a small file that is ours alone. The token goes wherever it says, so be strict. */
function privateText(path: string): string | undefined {
  let fd: number | undefined;
  try {
    // Not a link to somewhere else, and never a wait on a pipe.
    fd = openSync(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_BYTES) return undefined;
    // Windows has neither owners nor modes here; the user's profile directory is private there.
    const uid = process.getuid?.();
    if (uid !== undefined && (stat.uid !== uid || (stat.mode & 0o077) !== 0)) return undefined;
    return readFileSync(fd, "utf8");
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Where the daemon is, or undefined when it isn't running or the file can't be trusted. */
export function readEndpoint(stateDir: string): DaemonEndpoint | undefined {
  const text = privateText(join(stateDir, ENDPOINT_FILE));
  if (text === undefined) return undefined;
  let value: Partial<Record<keyof DaemonEndpoint, unknown>> | null;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  const { url, token } = value ?? {};
  const port = typeof url === "string" ? /^http:\/\/127\.0\.0\.1:(\d{1,5})$/.exec(url)?.[1] : "";
  if (!port || Number(port) < 1 || Number(port) > 65_535) return undefined;
  if (typeof token !== "string" || !TOKEN.test(token)) return undefined;
  return { url: url as string, token };
}
