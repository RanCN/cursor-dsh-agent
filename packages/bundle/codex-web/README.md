---
description: "The Codex Web overlay: hides DeepSeek account, notification, import, and default-loop settings surfaces and installs the codex agent preset."
kind: "package-bundle"
---

# @deepseek-ai/dsh-codex-web

English | [中文](README.zh.md)

## Summary

`dsh-codex-web` is a patch layer over `@deepseek-ai/dsh-web-app` and `@deepseek-ai/dsh-codex-base`. It disables the DeepSeek account settings card, account notifications, the default agent-loop settings card, and the DeepSeek chat importer, configures a network proxy settings card targeting `https://api.openai.com`, and sets the Web preset registry default to the `codex` preset. Every other Web capability — conversation, model and effort selector, native terminal and diff cards, Plan preview, workspace changes, files, terminal, and document preview — stays mounted.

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

The `codex-web` profile lists `dsh-base`, `dsh-web-app`, `dsh-codex-base`, and this bundle, in that order. The layer addresses only rows the Web bundle declares. A user patch can re-enable any hidden row or select another preset.

The `codex` preset mounts Web-bridging rows: `@deepseek-ai/dsh-skill-filesystem` (configured with `.codex/skills`, `.agents/skills`, and `.claude/skills` project and user roots, without `@deepseek-ai/dsh-tool-skill`) for `/` skill completion and preview, plus an isolated `@deepseek-ai/dsh-plan-mode` group so `/plan`, the composer Plan chip, right-sidebar plan preview, and plan review cards stay active while `dsh-agent-loop-codex` drives Codex's native collaboration mode.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The bundle has no runtime module; its substance is `cordis.patch.yml` plus `presets/codex.patch.yml`.

| Row | Effect |
|---|---|
| `ui-settings-account` | Disabled: no DeepSeek account card in Settings. |
| `ui-account-notifications` | Disabled: no DeepSeek account notifications. |
| `ui-settings-agent-loop` | Disabled: no settings card for the default loop this profile does not mount. |
| `deepseek-chat-import` | Disabled: no DeepSeek chat importer. |
| `agent-preset-registry` | Kept enabled with `default: codex`. |
| `network-proxy` | Inserted Settings section probing `https://api.openai.com`. |
| `preset-codex` | Inserted declaration mounting `skill-filesystem` and isolated `plan-mode`. |

The model selector keeps using the `codex-app-server` catalog mounted by `codex-base`, exposing dynamic models, reasoning efforts, and image inputs without a DeepSeek provider.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [codex-base bundle](../codex-base/README.md) — the loop and catalog rows this layer builds on.
- [web-app bundle](../web-app/README.md) — the Web rows this layer partially disables.
- [agent-preset package](../../preset/agent-preset/README.md) — the declaration format used by `preset-codex`.
- [official bundles](../../util/official-bundles/README.md) — the shipped profile templates.

-----

<a id="model-experience"></a>
## Model Experience

### Codex preset

#### What the model sees

No DSH preset plugin injects DSH tools or a DSH skill catalog: `preset-codex` mounts `skill-filesystem` without `tool-skill` so Web `/` completion lists project and user skills while Codex owns skill discovery. The isolated `plan-mode` row manages the logged `plan/mode` toggle that `agent-loop-codex` maps to Codex's native `collaborationMode: "plan"`.

#### Token effect

Zero DSH preset tokens.

#### KV Cache effect

The preset adds no request prefix, so it neither creates nor invalidates Codex cache entries.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Web rows stay mounted elsewhere** — the disabled rows remain declared by `dsh-web-app`; a custom profile mounting the Web bundle without this layer keeps them.
- **No dedicated Codex login card** — this layer hides DeepSeek account cards and relies on `codex login` for authentication; a Codex settings card is deferred.
- **No DSH tools in preset** — adding DSH tools or `tool-skill` to `preset-codex` would either be ignored by Codex runs or duplicate Codex's own skill catalog.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

`preset-codex` isolates `plan-mode` inside a `cordis:group` matching `cursor-web` so toggling Plan Mode writes `plan/mode` events without injecting DSH's own tool loop.

</details>
