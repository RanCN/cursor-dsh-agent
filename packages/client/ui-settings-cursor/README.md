---
description: "Cursor Models-card login extras and first-run Cursor credential onboarding for the dsh web client."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-settings-cursor

English | [中文](README.zh.md)

## Summary

Use this package in the `cursor-web` profile so a user can sign in to Cursor or paste a Cursor API key after the Web UI starts. The Models card gains login status, sign-in, cancel, and sign-out. First-run onboarding offers the same two paths when neither a stored key nor an unexpired login is present. The browser never receives the minted key.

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

Mount this plugin only in a Web composition that also mounts the Cursor login Host row and the Models page. Stock `web-app` does not load it.

```yaml
- id: ui-settings-cursor
  name: '@deepseek-ai/dsh-client-ui-settings-cursor'
```

The first-run dialog appears after the welcome notice and the DeepSeek step. Saving `CURSOR_API_KEY` or completing Cursor sign-in ends the step. Configure later leaves Models as the place to finish setup.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

The Host half is an empty Loader row. The browser half registers `settings.models.provider-card` under `llm-cursor-catalog` and `settings.onboarding` at order `1`. Sign-in preopens a blank tab on click, then navigates it to the URL from the `cursor.login` stream. A blocked popup shows the URL for copying. API-key writes go through `credentials.set`. Login status comes from `cursor.status`, which never includes the minted key.

-----

<a id="further-exploration"></a>
## Further Exploration

- [Models settings](../ui-settings-models/README.md) — the provider card and API-key field this plugin extends.
- [Cursor agent loop](../../core/agent-loop-cursor/README.md) — credential resolution and the Cursor login Host Remote.
- [cursor-web bundle](../../bundle/cursor-web/README.md) — the profile that mounts this plugin.

-----

<a id="model-experience"></a>
## Model Experience

None, as the package is a browser-side UI plugin layer that registers nothing model-facing.

#### KV Cache effect

None; this package neither assembles nor sends a provider request.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Models-page green dot stays key-based** — a login-only user may still see the missing-key marker, because record description has no expiry; the card extras show the login state.
- **Sign-out is local** — logout deletes the stored grant; revoke the minted key from the Cursor dashboard if it should stop working.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

This plugin must not runtime-import `ui-settings-models` values. Slot registration and type-only imports are the allowed edges.

</details>
