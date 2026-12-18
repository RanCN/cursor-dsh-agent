---
description: "The Cursor-first base overlay: replaces the default agent loop with the Cursor SDK driver and disables rows that need a DeepSeek key or account."
kind: "package-bundle"
---

# @deepseek-ai/dsh-cursor-base

English | [中文](README.zh.md)

## Summary

`dsh-cursor-base` is a patch layer over `@deepseek-ai/dsh-base`. It disables the default agent loop and every base row that needs a DeepSeek API key, a DeepSeek account, or a raw `ctx.llm.stream()` call, points the default model at the virtual `cursor-sdk` route, and inserts the Cursor loop and its model catalog. Mount it in both Cursor profiles; the `cursor-headless` and `cursor-web` templates layer it after base and the mode bundle.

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

The shipped templates declare the order:

| Profile | Bundles |
|---|---|
| `cursor-headless` | `dsh-base`, `dsh-headless`, `dsh-cursor-base` |
| `cursor-web` | `dsh-base`, `dsh-web-app`, `dsh-cursor-base`, `dsh-cursor-web` |

A custom profile may list the same layers. `dsh --profile cursor-headless --dump-config` shows the assembled rows; the Cursor loop row is `agent-loop-cursor` and the catalog row is `llm-cursor-catalog`. The patch replaces whole `config` objects, so a user patch that retunes the loop restates every field it changes.

The layer disables `agent-loop`, `cli-account`, `deepseek-account`, `deepseek-auth`, `deepseek-llm-api-extensions`, `llm-deepseek`, `llm-deepseek-account`, `llm-pi-ai`, `llm-retry`, `plugin-package-inventory-deepseek`, `session-log-deepseek`, `session-title-llm`, `compaction-basic`, `command-compact`, `web-search-deepseek`, and `web-deepseek-api`. Session titles fall back to the truncating `session-title` row, and Cursor owns context compaction. `llm-pi-ai` stays disabled until a later composition actually drives an OpenAI route.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

The bundle has no runtime module; its substance is `cordis.patch.yml`. Inserted rows:

| Row | Purpose |
|---|---|
| `llm-cursor-catalog` | Registers the `cursor-sdk` provider route and its selector models through `@deepseek-ai/dsh-agent-loop-cursor/model-catalog`. |
| `cursor-auth` | Registers the Cursor login flow and `cursor` Remote through `@deepseek-ai/dsh-agent-loop-cursor/auth`. The row stays pending when `credentials` or `authorization` is disabled. |
| `agent-loop-cursor` | Registers `ctx.cursorAgentLoop` and the single `ctx.agents` factory; resolves a stored key, login grant, or `CURSOR_API_KEY` per run. |

Model ids in the catalog are selector metadata. A model id outside the list still resolves, so a new Cursor model can be selected before this bundle lists it. The Cursor SDK validates the id at run time.

-----

<a id="further-exploration"></a>
## Further Exploration

- [cursor-web bundle](../cursor-web/README.md) — the Web overlay that hides DeepSeek surfaces.
- [agent-loop-cursor package](../../core/agent-loop-cursor/README.md) — the driver this layer mounts.
- [base bundle](../base/README.md) — the rows this layer overrides.
- [official bundles](../../util/official-bundles/README.md) — the shipped profile templates.

-----

<a id="model-experience"></a>
## Model Experience

### Agent driver replacement

#### What the model sees

The profile sends each step to Cursor with a prompt built from the admitted user messages. The default loop's system prompt, DSH tool schemas, and compaction prompts are absent, and Cursor's own harness prompt and tools apply instead; the row that runs them is `agent-loop-cursor`.

#### Token effect

Zero DSH prompt tokens; Cursor owns the request content and its context window.

#### KV Cache effect

Each Cursor run is an independent Cursor request. The layer reuses no DSH request prefix and changes no Cursor cache beyond starting fresh agents when the binding is recreated.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Base rows stay mounted** — only the listed rows are disabled; the remaining base plugins stay mounted and inactive for a Cursor run. A future base row that calls `ctx.llm.stream()` must be disabled here too.
- **Catalog is advisory** — selector entries do not restrict the model id sent to Cursor.
- **No DSH system prompt** — persona, instruction files, and skill rows registered by later layers do not reach Cursor's prompt.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

`verify-cordis-config` requires every inserted bare package name to appear in this package's `dependencies`. Keep `@deepseek-ai/dsh-agent-loop-cursor` there when adding subpath rows.

</details>
