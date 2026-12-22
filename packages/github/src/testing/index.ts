import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

export interface FakeFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
  previous_filename?: string;
}
export interface FakePR {
  number: number;
  base: { ref: string; sha: string };
  /** `repo`: the head repository's "owner/name" (default: the base); null for a deleted fork. */
  head: { ref: string; sha: string; repo?: string | null };
  title: string;
  body?: string;
  draft?: boolean;
  user: { login: string; type: string };
  labels?: string[];
  files: FakeFile[];
  changedFiles?: number;
  timeline?: { event: string }[];
  diff?: string;
}
export interface FakeCheck {
  id: number;
  name: string;
  head_sha: string;
  status: string;
  conclusion?: string | null;
  app?: { id: number };
  output?: Record<string, unknown>;
  details_url?: string;
  external_id?: string;
}
export interface FakeRepo {
  slug: string;
  cloneUrl?: string;
  pulls?: FakePR[];
  checks?: FakeCheck[];
  /** Newest first, like GitHub. */
  statuses?: { sha: string; context: string; state: string }[];
  /** SHA -> path -> bytes (or UTF-8 text). */
  contents?: Record<string, Record<string, string | Uint8Array>>;
  /** Base branch -> requirements. */
  protection?: Record<string, { context: string; app_id?: number | null }[]>;
}
export interface RecordedRequest {
  method: string;
  path: string;
  accept?: string | undefined;
  userAgent?: string | undefined;
  ifNoneMatch?: string | undefined;
  authenticated: boolean;
  body: unknown;
}
export interface FakeFailure {
  path: string;
  status: number;
  headers?: Record<string, string>;
  message?: string;
  times?: number;
  method?: string;
}
export async function createFakeGitHub(
  options: { repos?: FakeRepo[]; pageSize?: number; basePath?: string } = {},
) {
  const repos = new Map(options.repos?.map((r) => [r.slug, r]));
  const requests: RecordedRequest[] = [],
    failures: FakeFailure[] = [];
  const prefix = (options.basePath ?? "").replace(/\/$/, "");
  let baseUrl = "",
    minted = 0;
  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", baseUrl);
    const json = (data: unknown, status = 200) => {
      res.statusCode = status;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(data));
    };
    const missing = () => json({ message: "Not Found" }, 404);
    if (!url.pathname.startsWith(`${prefix}/`)) return missing();
    const path = url.pathname.slice(prefix.length),
      method = req.method ?? "GET";
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
    requests.push({
      method,
      path: path + url.search,
      accept: req.headers.accept,
      ifNoneMatch: req.headers["if-none-match"],
      userAgent: req.headers["user-agent"],
      authenticated: !!req.headers.authorization,
      body,
    });
    const injected = failures.find(
      (f) => f.path === path && (!f.method || f.method === method) && (f.times ?? 1) > 0,
    );
    if (injected) {
      injected.times = (injected.times ?? 1) - 1;
      for (const [k, v] of Object.entries(injected.headers ?? {})) res.setHeader(k, v);
      return json({ message: injected.message ?? "Injected GitHub error" }, injected.status);
    }
    if (method === "POST" && /^\/app\/installations\/\d+\/access_tokens$/.test(path))
      return json(
        {
          token: `test-token-installation-${++minted}`,
          expires_at: new Date(Date.now() + 3600000).toISOString(),
        },
        201,
      );
    const [, category, owner, name, ...segments] = path.split("/");
    const slug = `${owner}/${name}`,
      repo = repos.get(slug);
    if (category !== "repos" || !repo) return missing();
    const [route, param, sub] = segments;
    const page = (items: unknown[], wrap?: (part: unknown[]) => unknown) => {
      const size = Math.max(
          1,
          Math.min(options.pageSize ?? 100, Number(url.searchParams.get("per_page") ?? 30)),
        ),
        index = Number(url.searchParams.get("page") ?? 1);
      if (index * size < items.length) {
        url.searchParams.set("page", String(index + 1));
        res.setHeader("link", `<${url.href}>; rel="next"`);
      }
      const part = items.slice((index - 1) * size, index * size);
      const data = wrap ? wrap(part) : part;
      const etag = `"${createHash("sha256")
        .update(JSON.stringify([data, res.getHeader("link")]))
        .digest("hex")}"`;
      res.setHeader("etag", etag);
      if (req.headers["if-none-match"] === etag) {
        res.statusCode = 304;
        res.end();
        return;
      }
      return json(data);
    };
    if (route === "issues" && sub === "timeline" && method === "GET") {
      const pr = repo.pulls?.find((p) => p.number === Number(param));
      return pr ? page(pr.timeline ?? []) : missing();
    }
    if (route === "pulls" && method === "GET") {
      const pr = repo.pulls?.find((p) => p.number === Number(param));
      if (!pr) return missing();
      if (sub === "files") return page(pr.files.slice(0, 3000));
      if (req.headers.accept === "application/vnd.github.diff") {
        res.end(pr.diff ?? "");
        return;
      }
      return json({
        number: pr.number,
        title: pr.title,
        body: pr.body ?? null,
        draft: pr.draft ?? false,
        user: pr.user,
        labels: (pr.labels ?? []).map((name) => ({ name })),
        html_url: `${baseUrl}/${slug}/pull/${pr.number}`,
        changed_files: pr.changedFiles ?? pr.files.length,
        base: {
          ...pr.base,
          repo: { full_name: slug, clone_url: repo.cloneUrl ?? `${baseUrl}/${slug}.git` },
        },
        head: {
          ...pr.head,
          repo: pr.head.repo === null ? null : { full_name: pr.head.repo ?? slug },
        },
      });
    }
    if (route === "compare" && req.headers.accept === "application/vnd.github.diff") {
      const pr = repo.pulls?.find((p) => `${p.base.sha}...${p.head.sha}` === param);
      if (!pr) return missing();
      res.end(pr.diff ?? "");
      return;
    }
    if (route === "contents") {
      const files = repo.contents?.[url.searchParams.get("ref") ?? ""],
        path = segments.slice(1).map(decodeURIComponent).join("/");
      if (!files || !Object.hasOwn(files, path)) return missing();
      const b = Buffer.from(files[path] as Uint8Array);
      if (req.headers.accept === "application/vnd.github.raw+json") {
        res.end(b);
        return;
      }
      return json({
        type: "file",
        size: b.length,
        encoding: b.length > 1024 * 1024 ? "none" : "base64",
        content: b.length > 1024 * 1024 ? "" : b.toString("base64"),
      });
    }
    if (
      route === "branches" &&
      segments.slice(2).join("/") === "protection/required_status_checks"
    ) {
      const checks = repo.protection?.[decodeURIComponent(param ?? "")];
      return checks ? json({ contexts: checks.map((c) => c.context), checks }) : missing();
    }
    if (route === "commits" && sub === "check-runs") {
      const checks = repo.checks?.filter((c) => c.head_sha === param) ?? [];
      return page(checks, (part) => ({ total_count: checks.length, check_runs: part }));
    }
    if (route === "commits" && sub === "statuses")
      return page(repo.statuses?.filter((s) => s.sha === param) ?? []);
    if (route === "check-runs") {
      repo.checks ??= [];
      const checks = repo.checks;
      if (method === "POST") {
        const id = checks.reduce((max, c) => Math.max(max, c.id), 0) + 1;
        const check = { ...body, id };
        checks.push(check);
        return json(check, 201);
      }
      const check = checks.find((c) => c.id === Number(param));
      if (!check) return missing();
      if (method === "GET")
        return json({
          ...check,
          output: {
            ...check.output,
            annotations_count: Array.isArray(check.output?.annotations)
              ? check.output.annotations.length
              : 0,
          },
        });
      if (method !== "PATCH") return missing();
      const previous = check.output?.annotations ?? [],
        annotations = body.output?.annotations ?? [];
      if (annotations.length > 50) return json({ message: "Too many annotations" }, 422);
      Object.assign(check, body);
      if (body.output)
        check.output = {
          ...body.output,
          annotations: [...(Array.isArray(previous) ? previous : []), ...annotations],
        };
      return json(check);
    }
    return missing();
  }
  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      res.statusCode = 500;
      res.end('{"message":"Fake request failed"}');
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw Error("Expected TCP listener");
  baseUrl = `http://127.0.0.1:${addr.port}${prefix}`;
  return {
    baseUrl,
    repos,
    requests,
    inject(failure: FakeFailure) {
      failures.push({ ...failure });
    },
    async close() {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}
