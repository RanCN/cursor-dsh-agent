---
description: "Codex sidebar footer quota gauge and floating rate-limit and daily usage popover card for the dsh Web client."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-codex-quota

English | [中文](README.zh.md)

## Summary

`dsh-client-ui-codex-quota` occupies the sidebar footer `settings.launcher` seat in `codex-web`. It shows the signed-in Codex account chip, a circular remaining-quota gauge ring, and the Settings gear button. Clicking the gauge opens a floating card with plan source, primary and secondary rate-limit windows, reset countdowns, credits, today's tokens with 7-day bars, and a Manage usage link backed by `ctx.remote.codex`.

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

Mount `@deepseek-ai/dsh-client-ui-codex-quota` in a Web composition that also mounts `@deepseek-ai/dsh-agent-loop-codex/quota` and disables `@deepseek-ai/dsh-client-ui-settings-account`. The `codex-web` bundle mounts it automatically.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

`src/client/index.ts` registers the `codex.quota` locale dictionary across 8 locales, subscribes to `ctx.remote.codex.watch()` for live rate-limit updates pushed by Codex app-server, and mounts `CodexQuotaLauncher` in `settings.launcher`. Opening the popover triggers a fresh `ctx.remote.codex.snapshot()` read while retaining any previously loaded values on transient errors.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [agent-loop-codex package](../../core/agent-loop-codex/README.md) — the Host service and `ctx.remote.codex` endpoint.
- [codex-web bundle](../../bundle/codex-web/README.md) — the Web overlay that mounts this package.

-----

<a id="model-experience"></a>
## Model Experience

No model-facing prompt, tool, or context change; this package renders browser UI only.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Owner-only Remote** — `codex/snapshot` and `codex/watch` are owner-only endpoints and are not exposed to LiveShare viewers.
- **Usage statistics are optional** — when `account/usage/read` is unavailable for an account tier, the card hides the 7-day bar section and keeps rate-limit windows visible.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

Pure formatting helpers live in `src/client/format.ts` and the circular ring artwork lives in `src/client/QuotaGaugeIcon.tsx`.

</details>
