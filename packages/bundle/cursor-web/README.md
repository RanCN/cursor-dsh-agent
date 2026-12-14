---
description: "The Cursor Web overlay: hides DeepSeek account, notification, import, and default-loop settings surfaces and installs the cursor agent preset."
kind: "package-bundle"
---

# @deepseek-ai/dsh-cursor-web

English | [中文](README.zh.md)

## Summary

`dsh-cursor-web` is a patch layer over `@deepseek-ai/dsh-web-app` and `@deepseek-ai/dsh-cursor-base`. It disables the DeepSeek account settings card, account notifications, the default agent-loop settings card, and the DeepSeek chat importer, then sets the Web preset registry default to the `cursor` preset. Every other Web capability — conversation, model selector, tool cards, workspace changes, files, terminal, and document preview — stays mounted.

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

The `cursor-web` profile lists `dsh-base`, `dsh-web-app`, `dsh-cursor-base`, and this bundle, in that order. The layer addresses only rows the Web bundle declares, which keeps `cursor-headless` free of unknown targets. A user patch can re-enable any hidden row or select another preset.

The `cursor` preset declares no plugins. Cursor owns the system prompt, tools, approvals, and context management for its runs, so a preset that mounted DSH persona, filesystem, shell, or compaction rows would add dead configuration rather than capabilities.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

The bundle has no runtime module; its substance is `cordis.patch.yml` plus `presets/cursor.patch.yml`.

| Row | Effect |
|---|---|
| `ui-settings-account` | Disabled: no DeepSeek account card in Settings. |
| `ui-account-notifications` | Disabled: no DeepSeek account notifications. |
| `ui-settings-agent-loop` | Disabled: no settings card for the default loop this profile does not mount. |
| `deepseek-chat-import` | Disabled: no DeepSeek chat importer. |
| `agent-preset-registry` | Kept enabled with `default: cursor`. |
| `preset-cursor` | Inserted declaration with an empty plugin list. |

The model selector keeps using the `cursor-sdk` catalog that `cursor-base` mounts, so the Cursor models appear without a DeepSeek provider.

-----

<a id="further-exploration"></a>
## Further Exploration

- [cursor-base bundle](../cursor-base/README.md) — the loop and catalog rows this layer builds on.
- [web-app bundle](../web-app/README.md) — the Web rows this layer partially disables.
- [agent-preset package](../../preset/agent-preset/README.md) — the declaration format used by `preset-cursor`.
- [official bundles](../../util/official-bundles/README.md) — the shipped profile templates.

-----

<a id="model-experience"></a>
## Model Experience

### Cursor preset

#### What the model sees

No DSH preset plugin contributes prompt text, tools, or runtime context: `preset-cursor` declares `plugins: []`. Each Cursor run receives the prompt the Cursor driver assembles and Cursor's own harness prompt.

#### Token effect

Zero DSH preset tokens.

#### KV Cache effect

The preset adds no request prefix, so it neither creates nor invalidates Cursor cache entries.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Web rows stay mounted elsewhere** — the disabled rows remain declared by `dsh-web-app`; a custom profile that mounts the Web bundle without this layer keeps them.
- **No DSH settings for Cursor** — this layer hides account and loop cards but adds no Cursor settings page; `CURSOR_API_KEY`, runtime, and model list come from the profile patch, environment, or credentials file.
- **Preset is empty by design** — adding DSH tools to `preset-cursor` would not affect Cursor runs.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

The preset declaration exists only because `agent-preset-registry` needs its default to name a registered preset. Do not add `@deepseek-ai/dsh-persona` here expecting Cursor to use it.

</details>
