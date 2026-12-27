---
description: "The Comagic-first base overlay: replaces the default agent loop with the Comagic CLI driver and disables rows that need a DeepSeek key or account."
kind: "package-bundle"
---

# @deepseek-ai/dsh-comagic-base

English | [中文](README.zh.md)

## Summary

`dsh-comagic-base` is a patch layer over `@deepseek-ai/dsh-base`. It disables the default agent loop and every base row that needs a DeepSeek API key, a DeepSeek account, or a raw `ctx.llm.stream()` call, points the default model at the virtual `comagic-cli` route, and inserts the Comagic loop and its model catalog. Mount it in the `comagic-web` profile after base and the Web bundle.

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
| `comagic-web` | `dsh-base`, `dsh-web-app`, `dsh-comagic-base`, `dsh-comagic-web` |

A custom profile may list the same layers. `dsh --profile comagic-web --dump-config` shows the assembled rows; the Comagic loop row is `agent-loop-comagic` and the catalog row is `llm-comagic-catalog`. The patch replaces whole `config` objects, so a user patch that retunes the loop restates every field it changes.

The layer disables `agent-loop`, `cli-account`, `deepseek-account`, `deepseek-auth`, `deepseek-llm-api-extensions`, `llm-deepseek`, `llm-deepseek-account`, `llm-pi-ai`, `llm-retry`, `plugin-package-inventory-deepseek`, `session-log-deepseek`, `session-title-llm`, `compaction-basic`, `command-compact`, `web-search-deepseek`, and `web-deepseek-api`. Session titles fall back to the truncating `session-title` row, and Comagic owns context compaction. `llm-pi-ai` stays disabled until a later composition actually drives an OpenAI route.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The bundle has no runtime module; its substance is `cordis.patch.yml`. Inserted rows:

| Row | Purpose |
|---|---|
| `llm-comagic-catalog` | Registers the `comagic-cli` provider route and its selector models through `@deepseek-ai/dsh-agent-loop-comagic/model-catalog`. |
| `agent-loop-comagic` | Registers `ctx.comagicAgentLoop` and the single `ctx.agents` factory; launches the local `comagic` executable per run. |

Model ids in the catalog are selector metadata. A model id outside the list still resolves, so a new Comagic model can be selected before this bundle lists it. The Comagic CLI validates the id at run time.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [comagic-web bundle](../comagic-web/README.md) — the Web overlay that hides DeepSeek surfaces.
- [agent-loop-comagic package](../../core/agent-loop-comagic/README.md) — the driver this layer mounts.
- [base bundle](../base/README.md) — the rows this layer overrides.
- [official bundles](../../util/official-bundles/README.md) — the shipped profile templates.

-----

<a id="model-experience"></a>
## Model Experience

### Agent driver replacement

#### What the model sees

The profile sends each step to Comagic with a prompt built from the admitted user messages. The default loop's system prompt, DSH tool schemas, and compaction prompts are absent, and Comagic's own harness prompt and tools apply instead; the row that runs them is `agent-loop-comagic`.

#### Token effect

Zero DSH prompt tokens; Comagic owns the request content and its context window.

#### KV Cache effect

Each Comagic run is an independent CLI process. The layer reuses no DSH request prefix and changes no Comagic cache beyond starting a fresh session when the binding is recreated.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Base rows stay mounted** — only the listed rows are disabled; the remaining base plugins stay mounted and inactive for a Comagic run. A future base row that calls `ctx.llm.stream()` must be disabled here too.
- **Catalog is advisory** — selector entries do not restrict the model id sent to Comagic.
- **No DSH system prompt** — persona, instruction files, and skill rows registered by later layers do not reach Comagic's prompt.
- **`--auto` is on by default** — Build turns pass `--auto`, which auto-approves Comagic permission asks that are not explicitly denied.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

`verify-cordis-config` requires every inserted bare package name to appear in this package's `dependencies`. Keep `@deepseek-ai/dsh-agent-loop-comagic` there when adding subpath rows.

</details>
