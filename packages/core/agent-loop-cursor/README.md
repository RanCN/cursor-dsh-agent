---
description: "The Cursor agent driver: a plugin implementation of the DSH Agent contract that runs each step through the official @cursor/sdk."
kind: "package-reference"
---

# @deepseek-ai/dsh-agent-loop-cursor

English | [中文](README.zh.md)

## Summary

`dsh-agent-loop-cursor` implements the `Agent` contract over the official Cursor SDK. It registers an `AgentFactory` on `ctx.agents`, owns the same durable turn and step lifecycle as the default loop, and records every Cursor run as Session events. Cursor performs the model calls, file edits, shell commands, and tool loop; this package mirrors each tool call and result into the log for Web UI cards and replay, and never dispatches DSH tools.

Mount it instead of `dsh-agent-loop` when a profile uses a Cursor API key or Cursor account login. The virtual `cursor-sdk` catalog supplies selector metadata without a local model adapter.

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

Mount `@deepseek-ai/dsh-agent-loop-cursor` in a composition that resolves `sessions`, `sessionData`, `sessionProjections`, and `agents`. It registers `ctx.cursorAgentLoop` and takes the single factory slot on `ctx.agents`; do not mount `dsh-agent-loop` in the same composition. Mount `@deepseek-ai/dsh-agent-loop-cursor/model-catalog` as its own row to advertise the `cursor-sdk` provider route. Mount `@deepseek-ai/dsh-agent-loop-cursor/auth` when the composition also mounts `credentials` and `authorization`; that row stays pending when those services are absent, which is the shipped headless posture.

```yaml
- id: agent-loop-cursor
  name: '@deepseek-ai/dsh-agent-loop-cursor'
  config:
    provider: cursor-sdk
    apiKeyEnv: CURSOR_API_KEY
    defaultModel: composer-2.5
    runtime: local
```

Configuration fields:

| Field | Contract |
|---|---|
| `provider` | Route shared with the catalog row; default `cursor-sdk`. |
| `apiKeyEnv` | Credential reference resolved per create/resume. When `ctx.credentials` is mounted, a stored file value wins, then an unexpired Cursor login grant, then the launch environment and `.env` files. Default `CURSOR_API_KEY`. |
| `defaultModel` | Model used when the Session has recorded no selection. |
| `runtime` | `local` runs in the Session working directory; `cloud` uses Cursor's hosted VM and requires `cloudRepos`. |
| `defaultCwd` | Overrides the Session header `cwd`; otherwise that header or `process.cwd()` applies. |
| `autoReview` | Enables Cursor's Auto-review classifier for local tool calls. |
| `settingSources` | Ambient Cursor layers (`project`, `user`) inherited by local runs. An inline `mcpServers` entry does not survive `Agent.resume()`. |
| `cloudRepos` | Cloud repository URLs and starting refs. Loading fails when `runtime` is `cloud` and the list is empty. |
| `cloudAutoCreatePR` | Whether a cloud run opens a pull request. |
| `mcpServers` | Inline MCP servers for local runs; prefer workspace files for persistence. |
| `bindingFallbackPath` | Atomic JSON file for Session bindings when no storage domain is mounted; omission keeps them in memory. |
| `stallTimeoutMs` | No-event watchdog for one run; `0` disables it. |
| `modelSwitchPolicy` | `recreate` starts a new Cursor agent on a model change; `pass-through` sends the new model with each run. |
| `bootstrapHistoryMaxChars` | Bound on the history prefix replayed into a recreated agent. |
| `mcpImageCompression` | Local stdio MCP image compression (`enabled`, `maxDimension`, `targetBytes`, `maxBytes`, sliding-window `maxWindowBytes`/`maxWindowImages`/`windowMs`, `qualities`, `excludeServers`). Over-budget images spill to disk and return an error notice to the model instead of crashing the run. |
| `recovery` | In-turn failure recovery (`maxTransientRetries`, `maxCheckpointRecoveries`, `retryBaseDelayMs`) using `resumeTurn()`, `summarize()`, and clean agent rebind on poisoned checkpoints. |
| `promptImageTarget` | Target dimensions and byte limits (`maxDimension`, `maxBytes`, `targetBytes`) when projecting user-attached images through `AttachmentStore.readImageRequest()`. |

The model selector writes `model/selection`; the next step reads it through `agent.model.current()` and records the route in `request/header`. A missing or malformed key fails the first run with an `AUTH` error that names saving the key on the Models page, signing in to Cursor, or exporting `CURSOR_API_KEY`.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

| Module | Role |
|---|---|
| `index.ts` | `CursorAgentLoop` service, factory registration, projection registration, and the create/resume transaction and teardown order. |
| `agent.ts` | `CursorLoopAgent`: inbox phases, turn and step boundaries, cancellation, and one Cursor run per step. |
| `session-binding.ts` | `dshSessionId` ↔ `cursorAgentId` bindings, the per-Session serialization lock, and resume-expiry recovery. |
| `cursor-client.ts` | Credential resolution, stable raw-event vocabulary, the `CursorSdkBackend` boundary, and the official `@cursor/sdk` adapter. |
| `event-mapper.ts` | Delta-safe text and reasoning blocks, binary-sanitized tool-call mirroring, structured status error mapping, and unfinished-tool settlement. |
| `mcp-image-compress.ts` | Pure `sharp`-backed MCP image compression, sliding-window inline byte tracking, and over-budget refusal formatting. |
| `mcp-image-proxy.ts` | Stdio `McpServerConfig` wrapping and worker entry resolution across source and built layouts. |
| `mcp-image-proxy-worker.ts` | Standalone stdio JSON-RPC 2.0 proxy worker compressing or rejecting MCP `tools/call` images before they reach `@cursor/sdk`. |
| `recovery.ts` | Failure classification (`transient`, `resource-exhausted`, `fatal`), durable `cursor-recovery` notices, and recent tool-action summaries. |
| `inbox.ts` | The durable inbox projection and command facade shared by DSH queue consumers. |
| `assistant-stream.ts` | `start`/`chunk`/`end` frames and the compact stream stored beside the assistant message. |
| `model-catalog.ts` | The virtual `cursor-sdk` provider route, configurable Models-page registration, and model list. |
| `auth.ts` | Cursor login flow and the `cursor` Remote that starts, cancels, reports, and signs out of that login. |
| `login-record.ts` | Grant payload stored at `agent-loop-cursor/login`; configuration surfaces never receive the minted key. |

A step claims its inbox batch, logs the user messages and request envelope, resolves or creates the bound Cursor agent, and streams one run. Cursor tool calls are appended as `tool/call` and their results as `tool/result`; DSH `ctx.tools` is never invoked. Plan Mode mirrors both the custom `exit_plan_mode` tool and Cursor's built-in `createPlan` call as `exit_plan_mode`; a `createPlan` call is written to `tool/call` only after its Markdown plan is complete. Each new submission is reviewed again, including after a revision in the same run. Dismissing a review cancels the Cursor run so the turn ends successfully while plan mode stays active; the resulting Cursor `CANCELLED` status is not a run failure. User or parent cancellation calls `Run.cancel()`, stores the visible prefix as an interrupted assistant message, and settles any unfinished tool as an error so no card stays running.

The binding store prefers a mounted `storageDomain` (domain `cursor_agent_sessions`) and otherwise uses the configured JSON file or memory. A resume that reports a missing agent recreates it and prefixes that prompt with a bounded, labeled history summary. Transient failures retry via `resumeTurn()` within `recovery.maxTransientRetries`; `RESOURCE_EXHAUSTED` failures try `summarize()` first and otherwise recreate a clean agent and log a durable `cursor-recovery` notice before continuing inside the same turn. Authentication and invalid-request failures propagate immediately.

-----

<a id="further-exploration"></a>
## Further Exploration

- [agent-loop package](../agent-loop/README.md) — the default driver and the shared turn and inbox contracts.
- [Agent package](../agent/README.md) — the `Agent`, `AgentFactory`, and event vocabulary this package implements.
- [Core group map](../README.md) — how the core packages compose.
- [Session subsystem](../../../docs/subsystems/session.md) — the event log this driver writes.

-----

<a id="model-experience"></a>
## Model Experience

### User prompt assembly

#### What the model sees

Each step sends one prompt built from the admitted user messages: text blocks verbatim, file blocks as `[Attached file: <name>]`, and image blocks as `[Attached image: <name>]`. Cursor's own harness prompt, tool schemas, rules, and skills are outside this package's control.

#### Token effect

Input grows with the admitted message text for that step. Cursor owns conversation context and compaction, so DSH history is not resent on later steps.

#### KV Cache effect

Every Cursor run is an independent Cursor-managed request. This package reuses no DSH request prefix and invalidates nothing Cursor caches; a recreated agent starts a fresh Cursor conversation.

### Bootstrap history prefix

#### What the model sees

When a missing or expired Cursor agent is recreated, a model switch recreates it under `recreate`, or `RESOURCE_EXHAUSTED` recovery replaces a poisoned checkpoint, the next prompt starts with a labeled block between `<<<conversation-history` and `conversation-history>>>`. It names the earlier user text, assistant text, and recent tool calls, states that it is reference only, and keeps the newest `bootstrapHistoryMaxChars` characters; checkpoint recovery also logs and appends a `[DSH Automatic Recovery Notice]` telling the model what failed and not to repeat large inline screenshots.

#### Token effect

Adds at most `bootstrapHistoryMaxChars` characters to one prompt after a rebind; ordinary steps send no prefix.

#### KV Cache effect

The prefix changes only on rebind and never repeats across steps; each rebind starts a new Cursor conversation.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

These limits are current package constraints, not a task backlog.

- **One DSH step per Cursor run** — Cursor's internal model and tool steps are not separate DSH steps; steering is consumed as the next DSH step after the current run ends.
- **DSH tool pipeline is bypassed** — Cursor executes tools with its own approval, sandbox, and review policy; DSH permissions, hooks, and guarded tool execution do not apply to those calls.
- **Inline MCP servers are not durable** — `Agent.resume()` does not keep an inline `mcpServers` map; use workspace `.cursor/mcp.json` with `settingSources`.
- **Rebind summaries are lossy** — a recreated Cursor agent sees only the bounded text prefix, not the structured Session history.
- **Cloud resume carries no local settings** — resuming a cloud agent passes credentials and model only.
- **Usage depends on Cursor reporting** — token counters are recorded only when the run emits a usage event.
- **Logout does not revoke the minted key** — signing out deletes the local login grant; the key stays valid at Cursor until it expires or is revoked from the Cursor dashboard.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

The `CursorSdkBackend` Context service key (`cursorSdkBackend`) lets tests and alternate transports replace the official adapter. Its contract is `src/cursor-client.ts`; all `@cursor/sdk` type differences are confined to that file.

</details>
