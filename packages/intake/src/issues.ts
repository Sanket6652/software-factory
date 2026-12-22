/** GitHub reads for issue intake: the issue list, who labelled or assigned, and permissions. */
import { createHash } from "node:crypto";
import { roleRank } from "./sources.ts";

export type Get = (
  path: string,
  etag?: string | null,
  allow?: readonly number[],
) => Promise<Response>;

export interface Login {
  login: string;
  bot: boolean;
  id?: number;
}
export interface Issue {
  number: number;
  state: "open" | "closed";
  title: string;
  body?: string;
  labels: string[];
  assignees: string[];
  author: Login;
  url: string;
  /** Absent when GitHub's answer has none: the issue then never counts as newly opened. */
  createdAt?: string;
  updatedAt: string;
  /** Identity of the issue fields visible to source predicates and matching. */
  fingerprint: string;
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw Error("Malformed GitHub response");
  return value as Record<string, unknown>;
}
function string(value: unknown): string {
  if (typeof value !== "string" || !value) throw Error("Malformed GitHub response");
  return value;
}
export function login(value: unknown): Login {
  const user = object(value);
  const name = string(user.login);
  const id = user.id;
  return {
    login: name,
    bot: user.type === "Bot" || /\[bot\]$/i.test(name),
    ...(typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? { id } : {}),
  };
}

/** `undefined` for a pull request: GitHub's issues API lists both, and PRs are not issues here. */
export function parseIssue(value: unknown): Issue | undefined {
  const issue = object(value);
  if (issue.pull_request !== undefined) return undefined;
  if (typeof issue.number !== "number" || !Number.isSafeInteger(issue.number) || issue.number < 1)
    throw Error("Invalid issue");
  if (issue.state !== "open" && issue.state !== "closed") throw Error("Invalid issue state");
  if (!Array.isArray(issue.labels) || !Array.isArray(issue.assignees ?? []))
    throw Error("Invalid issue");
  // Labels come as objects, or as bare names from some GitHub versions.
  const labels = issue.labels
    .map((l: unknown) => (typeof l === "string" ? l : string(object(l).name)))
    .sort();
  const assignees = ((issue.assignees ?? []) as unknown[]).map((a) => login(a).login).sort();
  const state = issue.state;
  const title = string(issue.title);
  const author = login(issue.user);
  const url = string(issue.html_url);
  return {
    number: issue.number,
    state,
    title,
    ...(typeof issue.body === "string" && issue.body ? { body: issue.body } : {}),
    labels,
    assignees,
    author,
    url,
    ...(typeof issue.created_at === "string" ? { createdAt: issue.created_at } : {}),
    updatedAt: string(issue.updated_at),
    fingerprint: createHash("sha256")
      .update(
        JSON.stringify([
          state,
          title,
          url,
          author.login,
          labels,
          assignees.map((a) => a.toLowerCase()),
        ]),
      )
      .digest("hex"),
  };
}

const maxEventPages = 10;

/**
 * Who asked: the actor of the latest `labeled` event for one of `labels`, or `assigned` event
 * for `assignee`. That is the person who put the issue in front of the factory, not the issue's
 * author. `undefined` when no such event is found.
 */
export async function findRequester(
  get: Get,
  repo: string,
  issue: Issue,
  want: { labels: readonly string[]; assignee?: string },
): Promise<Login | undefined> {
  const configured = new Set(want.labels.map((l) => l.toLowerCase()));
  const labels = new Set(issue.labels.map((l) => l.toLowerCase()).filter((l) => configured.has(l)));
  const assignee = want.assignee?.toLowerCase();
  const assigned =
    assignee !== undefined && issue.assignees.some((a) => a.toLowerCase() === assignee);
  let path: string | null = `repos/${repo}/issues/${issue.number}/events?per_page=100`;
  // Insertion order gives the latest surviving trigger across pages.
  const active = new Map<string, Login | undefined>();
  for (let page = 0; path && page < maxEventPages; page++) {
    const response = await get(path);
    const data: unknown = await response.json();
    if (!Array.isArray(data)) throw Error("Invalid issue events");
    for (const raw of data) {
      const event = object(raw);
      const label = (event.label as { name?: unknown } | null)?.name;
      const target = (event.assignee as { login?: unknown } | null)?.login;
      let key: string;
      if (
        (event.event === "labeled" || event.event === "unlabeled") &&
        typeof label === "string" &&
        labels.has(label.toLowerCase())
      ) {
        key = `label:${label.toLowerCase()}`;
      } else if (
        (event.event === "assigned" || event.event === "unassigned") &&
        assigned &&
        typeof target === "string" &&
        target.toLowerCase() === assignee
      ) {
        key = "assignment";
      } else continue;
      active.delete(key);
      if (event.event === "labeled" || event.event === "assigned") {
        active.set(key, event.actor == null ? undefined : login(event.actor));
      }
    }
    const next = response.headers.get("link")?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
    path = next ?? null;
  }
  // Partial history or a list/events race cannot establish the current requester.
  if (path || active.size !== labels.size + Number(assigned)) return undefined;
  return [...active.values()].at(-1);
}

/**
 * The requester's role on the repository, as a rank (`roleRank`). A custom role falls back to
 * its base permission. Not a collaborator (404): none. `undefined` when the login now belongs to
 * another account than `expectedId`: that is no role at all, not even none.
 */
export async function permissionRank(
  get: Get,
  repo: string,
  user: string,
  expectedId?: number,
): Promise<number | undefined> {
  const response = await get(
    `repos/${repo}/collaborators/${encodeURIComponent(user)}/permission`,
    null,
    [404],
  );
  if (response.status === 404) return 0;
  const body = object(await response.json());
  if (expectedId !== undefined && object(body.user).id !== expectedId) return undefined;
  const role = roleRank(body.role_name);
  if (role !== undefined) return role;
  const permission = roleRank(body.permission);
  if (permission === undefined) throw Error("Invalid permission response");
  return permission;
}
