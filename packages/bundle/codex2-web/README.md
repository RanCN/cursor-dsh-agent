---
description: "Per-turn codex exec Web overlay: drives Codex through short-lived codex exec --json processes without a long-lived app-server daemon."
kind: "package-bundle"
---

# @deepseek-ai/dsh-codex2-web

English | [中文](README.zh.md)

## Summary

`dsh-codex2-web` is a patch layer over `@deepseek-ai/dsh-web-app` and `@deepseek-ai/dsh-codex-base`. It switches `agent-loop-codex` to `transport: exec`, disables `codex-quota` and dynamic `model/list` discovery so no long-lived `codex app-server` daemon is spawned, hides DeepSeek account and import surfaces, adds a network proxy section probing `https://api.openai.com`, and sets the default preset to `codex2`. Native terminal and diff cards, local skill `/` completion, workspace changes, files, terminal, and document preview remain active.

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

The `codex2-web` profile lists `dsh-base`, `dsh-web-app`, `dsh-codex-base`, and this bundle, in that order. Each user turn spawns one short-lived `codex exec --json` (or `codex exec resume <threadId> --json`) process that exits immediately once the turn completes.

The `codex2` preset mounts `@deepseek-ai/dsh-skill-filesystem` (configured with `.codex/skills`, `.agents/skills`, and `.claude/skills` project and user roots, without `@deepseek-ai/dsh-tool-skill`) so Web `/` skill completion and preview work while Codex owns model-side skill discovery.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The bundle has no runtime module; its substance is `cordis.patch.yml` plus `presets/codex2.patch.yml`.

| Row | Effect |
|---|---|
| `agent-loop-codex` | Overridden with `transport: exec`, `enableTurnSteer: false`, `maxCompactRecoveries: 0`, and `maxExecSigkillContinuations: 2`. |
| `codex-quota` | Disabled so no long-lived `codex app-server` process is started for quota polling. |
| `llm-codex-catalog` | Overridden with `dynamicDiscovery: false` and static Codex model entries. |
| `ui-settings-account` | Disabled: no DeepSeek account card in Settings. |
| `ui-account-notifications` | Disabled: no DeepSeek account notifications. |
| `ui-settings-agent-loop` | Disabled: no settings card for the default loop this profile does not mount. |
| `deepseek-chat-import` | Disabled: no DeepSeek chat importer. |
| `agent-preset-registry` | Kept enabled with `default: codex2`. |
| `network-proxy` | Inserted Settings section probing `https://api.openai.com`. |
| `preset-codex2` | Inserted declaration mounting `skill-filesystem`. |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [codex-base bundle](../codex-base/README.md) — the loop and catalog rows this layer overrides.
- [codex-web bundle](../codex-web/README.md) — the sibling long-lived `codex app-server` Web overlay.
- [web-app bundle](../web-app/README.md) — the Web rows this layer partially disables.
- [official bundles](../../util/official-bundles/README.md) — the shipped profile templates.

-----

<a id="model-experience"></a>
## Model Experience

### Codex2 preset

#### What the model sees

No DSH preset plugin injects DSH tools or a DSH skill catalog: `preset-codex2` mounts `skill-filesystem` without `tool-skill` so Web `/` completion lists project and user skills while `codex exec` owns skill discovery.

#### Token effect

Zero DSH preset tokens.

#### KV Cache effect

The preset adds no request prefix, so it neither creates nor invalidates Codex cache entries.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **No interactive mid-turn RPC** — `codex exec --json` runs non-interactively; mid-turn `turn/steer`, interactive Web approval dialogs, native `collaborationMode: plan`, and `thread/compact/start` require the `codex-web` (`app-server`) profile.
- **No sidebar quota widget** — `codex-quota` is disabled so this profile never spawns a long-lived `codex app-server` process.
- **Static model selector** — `llm-codex-catalog` disables `model/list` probing; unlisted model ids remain selectable through configuration.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

`codex2-web` reuses `@deepseek-ai/dsh-codex-base` and overrides only the rows that select the transport, catalog discovery mode, quota remote, and default preset, keeping the full `codex-web` app-server profile intact alongside it.

</details>
