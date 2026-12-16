---
description: "Generic outbound network proxy settings service and dedicated Settings navigation section for the dsh web client."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-settings-network-proxy

English | [中文](README.zh.md)

## Summary

Use this package to give a dsh Web profile a dedicated **Network proxy** page inside Settings. The Host half declares volatile proxy settings (`mode`, `proxyUrl`, `noProxy`), applies changes immediately across `fetch`, Node `http`/`https`/`http2`, and spawned child environments through `@deepseek-ai/dsh-http-proxy`, and exposes `status` and `test` Remote methods. The browser half registers the `network-proxy` section and icon while the Host serves the namespace.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## Use this package

Mount this plugin in any Web composition that includes `dsh-settings` and `dsh-client-ui-settings-general`. Set `probeUrl` to the HTTPS endpoint that the **Test connection** button verifies (for example `https://api2.cursor.sh` in `cursor-web`).

```yaml
- id: network-proxy
  name: '@deepseek-ai/dsh-client-ui-settings-network-proxy'
  config:
    probeUrl: https://api2.cursor.sh
```

Configuration fields:

| Field | Volatile | Purpose |
|---|---|---|
| `mode` | Yes | `env` follows launch environment variables, `custom` routes through `proxyUrl`, and `direct` forces direct outbound connections. |
| `proxyUrl` | Yes | Custom `http://` or `https://` proxy URL used when `mode` is `custom` (for example `http://127.0.0.1:7897`). |
| `noProxy` | Yes | Comma-separated hostnames or domain suffixes bypassed when `mode` is `custom`. Loopback hosts are always bypassed. |
| `probeUrl` | No | HTTPS endpoint probed by the Settings connection test action. |
| `probeTimeoutMs` | No | Maximum duration in milliseconds for one connectivity probe (default `10000`). |

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

The Host service (`NetworkProxyService`) serializes policy transitions on startup and on `loader/volatile-update`, replacing the active proxy overlay via `installProxyPolicy` and restoring the launcher's original policy on disposal. Credentials embedded in proxy URLs are redacted before returning status or error responses.

The browser plugin mounts the generated `networkProxy` Remote client, binds `ctx.configForms.get('network-proxy')` through `SettingsFormModel`, and registers `settings.section` (`id: 'network-proxy'`, `order: 30`) together with its `settings.section.icon` (`IconGlobeOutlineMedium`) while the Host serves `network-proxy`.

-----

<a id="model-experience"></a>
## Model Experience

None, as this package owns outbound transport configuration and a browser settings page and contributes no prompt, tool schema, or model-visible text.

#### KV Cache effect

None; no request prefixes or model tokens are added or modified.

-----

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

- **HTTP(S) proxy URLs only** — SOCKS URLs (`socks5://`) are rejected with inline guidance; proxy applications that expose a mixed port (such as Clash on `7897`) work via `http://127.0.0.1:7897`.
- **In-flight streams finish on their original connection** — switching modes closes idle HTTP/2 proxy sessions gracefully so active replies can finish while new connections adopt the updated policy immediately.
