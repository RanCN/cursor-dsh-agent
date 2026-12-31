---
description: "Ready-made dsh profile bundles for the shared core, browser GUI, one-shot task, ACP, and SDK application surfaces."
kind: "package-group"
---

# bundle/ — profile plugin bundles

English | [中文](README.zh.md)

## Summary

This group maps the installable patch layers used by `dsh --profile`. Each package declares `dsh.bundle.patch`; the launcher stacks those patch documents to assemble a named profile. See [`@deepseek-ai/dsh-official-bundles`](../util/official-bundles/README.md) for the shipped profile list and bundle tuples, and [CLI profile boot](../../apps/cli/reference/README.md#profile-boot) for layer precedence and live-reload defaults. Domain packages can also declare standalone layers outside this directory (such as [`dsh-cua-mcp`](../computer-use/cua-mcp/README.md)).

## Table of Contents

- [Packages](#packages)
- [Related documentation](#related-documentation)
- [Dev Note](#dev-note)

<a id="packages"></a>
## Packages

| Package | Role | ctx key |
|---|---|---|
| [`base`](base/README.md) | Shared core for base-backed profiles | — (patch only) |
| [`acp-app`](acp-app/README.md) | Automation-only ACP stdio application over base | mounts the ACP bridge |
| [`web-app`](web-app/README.md) | Browser application layer over base | mounts Web rows |
| [`headless`](headless/README.md) | One-shot command-line task application over base | `headless-runner` |
| [`sdk-app`](sdk-app/README.md) | SDK JSON-RPC stdio application over base | mounts the SDK server |
| [`sdk-preset`](sdk-preset/README.md) | The Web app's agent presets over the SDK application | — (patch only) |
| [`sdk-minimal`](sdk-minimal/README.md) | Standalone minimal SDK application without base or Web | — (complete patch tree) |
| [`codex-base`](codex-base/README.md) | Codex-first overlay: the Codex app-server loop replaces the default loop and DeepSeek provider rows | `codexAgentLoop` |
| [`codex-web`](codex-web/README.md) | Web overlay for Codex: hides DeepSeek account and import rows, installs the `codex` preset | — (patch only) |
| [`codex2-web`](codex2-web/README.md) | Per-turn `codex exec --json` Web overlay: no long-lived `app-server` daemon, installs the `codex2` preset | — (patch only) |
| [`comagic-base`](comagic-base/README.md) | Comagic-first overlay: the Comagic CLI loop replaces the default loop and DeepSeek provider rows | `comagicAgentLoop` |
| [`comagic-web`](comagic-web/README.md) | Web overlay for Comagic: hides DeepSeek account and import rows, installs the `comagic` preset | — (patch only) |
| [`cursor-base`](cursor-base/README.md) | Cursor-first overlay: the Cursor SDK loop replaces the default loop and DeepSeek provider rows | `cursorAgentLoop` |
| [`cursor-web`](cursor-web/README.md) | Web overlay for Cursor: hides DeepSeek account and import rows, installs the `cursor` preset | — (patch only) |

In-box bundles resolve from the dsh installation; out-of-tree bundles install into a profile through `dsh plugin --profile <name> add <package>`.

<a id="related-documentation"></a>
## Related documentation

- [dsh app](../../apps/cli/README.md) — the `dsh` command that starts a profile.
- [app-boot](../boot/app-boot/README.md) — how profiles are resolved, layered, and customized.
- [Base bundle patch](base/cordis.patch.yml) — the shared base plugin rows (run `pnpm run gen-doc-graphs --print composition` to render the graph on demand).

<a id="dev-note"></a>
## Dev Note

None.
