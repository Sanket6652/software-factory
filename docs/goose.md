# Goose

Run [goose](https://github.com/aaif-goose/goose) as the coding agent in a factory sandbox. The driver is written against goose v1.63.0. Its test fixtures are recorded from goose v1.63.0 talking to a scripted local model server; it has not been run against a hosted model yet.

## Configure it

Install `goose` on the `PATH` of the image your sandbox runs, then choose the harness in `.factory/factory.yaml`:

```yaml
spec:
  defaults:
    harness: goose
    permissions: workspace_write
```

Or for one agent, in its front matter:

```yaml
harness: goose
model: anthropic/claude-sonnet-5-5 # the default
```

## Model proxy

`factory up` points goose at the model proxy. There is nothing to configure, and the sandbox never holds a real key. The driver sets:

| Provider | Variables |
| --- | --- |
| Anthropic (the default) | `ANTHROPIC_HOST=<proxy>/anthropic`, `ANTHROPIC_API_KEY=factory-proxy-placeholder` |
| OpenAI-compatible (an `openai/…`, `ollama/…` or `openai-compatible/…` model) | `OPENAI_BASE_URL=<proxy>/<route>/v1`, `OPENAI_API_KEY=factory-proxy-placeholder` |

When you use `@agentrail/harness` directly, the base URL selects the provider: one ending in `/openai`, `/ollama` or `/openai-compatible` (with or without `/v1`) is OpenAI-compatible, and any other is Anthropic. With a `modelProxy`, the `model` is sent to goose unchanged, so give the native id (`my-local-model`, not `openai/my-local-model`):

```ts
const driver = harnessDriverFactories.goose({ runner });
const session = await driver.start({
  runId: "r_1",
  stageId: "implement",
  cwd: "/workspace/repo",
  env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
  model: "my-local-model",
  modelProxy: { baseUrl: "http://127.0.0.1:7360/openai/v1" },
  permissions: { mode: "sandbox-boundary", allowTools: [], denyTools: [], onDenied: "continue" },
  isolation: { configDir: "/workspace/run/goose" },
});
```

Warning: direct use skips the factory's plugin check, and plugin hooks run outside the tool policy. Before every turn, not only the first (a turn can create plugins), make sure `.agents/plugins` does not exist in the checkout, the config root (`isolation.configDir`) or the goose `HOME`. The factory checks `<repo>/.agents/plugins`, `run/goose/.agents/plugins` and `run/home/.agents/plugins`.

## Tool permissions

The policy becomes goose's own per-extension tool list, so a tool that isn't allowed is never offered to the model. The exception is goose's own `load_skill`, which it offers under every policy.

| Rule | goose tools |
| --- | --- |
| `Bash` | `shell` |
| `Write` | `write` |
| `Edit` | `edit` |
| `Read`, `Glob`, `Grep` | `tree` |

The driver never enables `read_image`, because it also fetches URLs.

Enforcement is per tool. A rule with an argument, such as `Write(./docs/**)`, is ignored as an allow and blocks the whole tool as a deny.

## Limits

- **Read-only stages:** goose reads text files through `shell`. Without `Bash`, it can list files but not read them, so use goose for `workspace_write` stages. A stage that must write an output file is refused unless goose has `Write` or `Bash` without a pattern.
- **Plugins:** goose runs plugins from `.agents/plugins/` in the checkout, its config root and `HOME`, including their hooks and MCP servers, outside the tool policy. The factory refuses to start a goose turn while any of those directories exists; direct driver use doesn't get that check (see the warning above).
- **Cost limit:** goose has no cost flag, so a stage's cost limit is checked between turns, not during one. The model proxy's run limits still apply to every request, except that it can't enforce a dollar limit for a model with no known price; the token limit still applies.
- **Skills:** the factory writes profile skills to `~/.agents/skills`, where goose looks for them. goose offers its `load_skill` tool in this mode; loading a profile skill with it is not confirmed.
- **Resume:** follow-up turns continue the session. A new attempt in another sandbox starts a fresh one, because goose keeps sessions in a local SQLite database. A resumed goose session keeps the tools it started with, so `driver.resume` returns `resume_mismatch` when the tool policy or MCP servers have changed; start a new session instead.
