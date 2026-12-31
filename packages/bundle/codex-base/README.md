---
description: "The Codex-first base overlay: replaces the default agent loop with the Codex app-server driver and disables rows that need a DeepSeek key or account."
kind: "package-bundle"
---

# @deepseek-ai/dsh-codex-base

English | [中文](README.zh.md)

## Summary

`dsh-codex-base` is a patch layer over `@deepseek-ai/dsh-base`. It disables the default agent loop and every base row that needs a DeepSeek API key, a DeepSeek account, or a raw `ctx.llm.stream()` call, points the default model at the virtual `codex-app-server` route, and inserts the Codex loop and its dynamic model catalog. Mount it in the `codex-web` profile after base and the Web bundle.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

The shipped template declares the order:

| Profile | Bundles |
|---|---|
| `codex-web` | `dsh-base`, `dsh-web-app`, `dsh-codex-base`, `dsh-codex-web` |

A custom profile may list the same layers. `dsh --profile codex-web --dump-config` shows the assembled rows; the Codex loop row is `agent-loop-codex` and the catalog row is `llm-codex-catalog`. The patch replaces whole `config` objects, so a user patch that retunes the loop restates every field it changes.

The layer disables `agent-loop`, `cli-account`, `deepseek-account`, `deepseek-auth`, `deepseek-llm-api-extensions`, `llm-deepseek`, `llm-deepseek-account`, `llm-pi-ai`, `llm-retry`, `plugin-package-inventory-deepseek`, `session-log-deepseek`, `session-telemetry-otel`, `session-title-llm`, `compaction-basic`, `command-compact`, `web-search-deepseek`, and `web-deepseek-api`. Session titles fall back to the truncating `session-title` row, and Codex owns context compaction.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The bundle has no runtime module; its substance is `cordis.patch.yml`. Inserted rows:

| Row | Purpose |
|---|---|
| `llm-codex-catalog` | Registers the `codex-app-server` provider route and its dynamic selector models through `@deepseek-ai/dsh-agent-loop-codex/model-catalog`. |
| `agent-loop-codex` | Registers `ctx.codexAgentLoop` and the single `ctx.agents` factory; manages one long-lived `codex app-server --stdio` process. |

Model ids in the fallback catalog are advisory metadata. Live `model/list` entries supersede them when `codex` is reachable, and unlisted ids still resolve cleanly.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [codex-web bundle](../codex-web/README.md) — the Web overlay that hides DeepSeek surfaces and installs the `codex` preset.
- [agent-loop-codex package](../../core/agent-loop-codex/README.md) — the driver this layer mounts.
- [base bundle](../base/README.md) — the rows this layer overrides.
- [official bundles](../../util/official-bundles/README.md) — the shipped profile templates.

-----

<a id="model-experience"></a>
## Model Experience

### Agent driver replacement

#### What the model sees

The profile sends each step to Codex app-server with ordered `UserInput` items built from admitted user messages. The default loop's system prompt, DSH tool schemas, and compaction prompts are absent, and Codex's own harness prompt and tools apply instead; the row that runs them is `agent-loop-codex`.

#### Token effect

Zero DSH prompt tokens; Codex owns the request content and its context window.

#### KV Cache effect

A persistent Codex thread keeps upstream prompt prefixes warm across turns in the same Session until a rebind or compaction occurs.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Base rows stay mounted** — only the listed rows are disabled; the remaining base plugins stay mounted and inactive for a Codex run. A future base row that calls `ctx.llm.stream()` must be disabled here too.
- **Catalog is advisory** — selector entries do not restrict the model id sent to Codex.
- **No DSH system prompt** — persona and instruction rows registered by later layers do not reach Codex's prompt.
- **Default permission mode** — `permissionMode` defaults to `approve-for-me` (`workspace-write` sandbox with Codex auto-review).

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

`verify-cordis-config` requires every inserted bare package name to appear in this package's `dependencies`. Keep `@deepseek-ai/dsh-agent-loop-codex` there when adding subpath rows.

</details>
