---
description: "The Comagic Web overlay: hides DeepSeek account, notification, import, and default-loop settings surfaces and installs the comagic agent preset."
kind: "package-bundle"
---

# @deepseek-ai/dsh-comagic-web

English | [中文](README.zh.md)

## Summary

`dsh-comagic-web` is a patch layer over `@deepseek-ai/dsh-web-app` and `@deepseek-ai/dsh-comagic-base`. It disables the DeepSeek account settings card, account notifications, the default agent-loop settings card, and the DeepSeek chat importer, then sets the Web preset registry default to the `comagic` preset. Every other Web capability — conversation, model selector, tool cards, workspace changes, files, terminal, and document preview — stays mounted.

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

The `comagic-web` profile lists `dsh-base`, `dsh-web-app`, `dsh-comagic-base`, and this bundle, in that order. The layer addresses only rows the Web bundle declares. A user patch can re-enable any hidden row or select another preset.

The `comagic` preset mounts only Web-bridging rows: `@deepseek-ai/dsh-skill-filesystem` (configured with `.claude/skills` project and user roots, without `@deepseek-ai/dsh-tool-skill`) so `/` skill completion and previews list local skills. Comagic still owns the system prompt, tools, approvals, and context management for its runs, so DSH persona, filesystem, shell, or compaction rows remain omitted. Plan mode is not mounted in this first composition.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The bundle has no runtime module; its substance is `cordis.patch.yml` plus `presets/comagic.patch.yml`.

| Row | Effect |
|---|---|
| `ui-settings-account` | Disabled: no DeepSeek account card in Settings. |
| `ui-account-notifications` | Disabled: no DeepSeek account notifications. |
| `ui-settings-agent-loop` | Disabled: no settings card for the default loop this profile does not mount. |
| `deepseek-chat-import` | Disabled: no DeepSeek chat importer. |
| `agent-preset-registry` | Kept enabled with `default: comagic`. |
| `preset-comagic` | Inserted declaration mounting `skill-filesystem` for Web `/` skill completion. |

The model selector keeps using the `comagic-cli` catalog that `comagic-base` mounts, so the Comagic models appear without a DeepSeek provider.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [comagic-base bundle](../comagic-base/README.md) — the loop and catalog rows this layer builds on.
- [web-app bundle](../web-app/README.md) — the Web rows this layer partially disables.
- [agent-preset package](../../preset/agent-preset/README.md) — the declaration format used by `preset-comagic`.
- [official bundles](../../util/official-bundles/README.md) — the shipped profile templates.

-----

<a id="model-experience"></a>
## Model Experience

### Comagic preset

#### What the model sees

No DSH preset plugin contributes DSH tools or a DSH skill catalog: `preset-comagic` mounts `skill-filesystem` without `tool-skill` so Web `/` completion lists project and user skills while Comagic owns skill discovery for the model. Each Comagic run receives the prompt the Comagic driver assembles and Comagic's own harness prompt.

#### Token effect

Zero DSH preset tokens.

#### KV Cache effect

The preset adds no request prefix, so it neither creates nor invalidates Comagic cache entries.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Web rows stay mounted elsewhere** — the disabled rows remain declared by `dsh-web-app`; a custom profile that mounts the Web bundle without this layer keeps them.
- **No DSH settings for Comagic** — this layer hides account and loop cards but adds no Comagic settings page; login stays with `comagic login`.
- **No DSH tools in preset** — adding DSH tools or `tool-skill` to `preset-comagic` would either be ignored by Comagic runs or duplicate Comagic's own skill catalog.
- **No Plan preset** — this composition does not mount `dsh-plan-mode` or pass `--agent plan`.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

The preset declaration exists only because `agent-preset-registry` needs its default to name a registered preset. Do not add `@deepseek-ai/dsh-persona` here expecting Comagic to use it.

</details>
