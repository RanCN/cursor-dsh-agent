---
description: "The Comagic agent driver: a plugin implementation of the DSH Agent contract that runs each step through the local comagic CLI."
kind: "package-reference"
---

# @deepseek-ai/dsh-agent-loop-comagic

English | [中文](README.zh.md)

## Summary

`dsh-agent-loop-comagic` implements the `Agent` contract over the local Comagic CLI. It registers an `AgentFactory` on `ctx.agents`, owns the same durable turn and step lifecycle as the default loop, and records every `comagic run` as Session events. Comagic performs the model calls, file edits, shell commands, and tool loop; this package mirrors each tool call and result into the log for Web UI cards and replay, and never dispatches DSH tools.

Mount it instead of `dsh-agent-loop` when a profile uses a locally installed and logged-in `comagic` executable. The virtual `comagic-cli` catalog supplies selector metadata without a local model adapter.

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

Mount `@deepseek-ai/dsh-agent-loop-comagic` in a composition that resolves `sessions`, `sessionData`, `sessionProjections`, `agents`, and `subprocess`. It registers `ctx.comagicAgentLoop` and takes the single factory slot on `ctx.agents`; do not mount `dsh-agent-loop` in the same composition. Mount `@deepseek-ai/dsh-agent-loop-comagic/model-catalog` as its own row to advertise the `comagic-cli` provider route. Authentication stays with `comagic login`; this package does not read or forward Comagic credentials.

```yaml
- id: agent-loop-comagic
  name: '@deepseek-ai/dsh-agent-loop-comagic'
  config:
    provider: comagic-cli
    command: comagic
    defaultModel: comagic-gateway/deepseek-v4p1-flash
    defaultAgent: build
    autoApprove: true
```

Configuration fields are listed in the generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-agent-loop-comagic). `autoApprove` defaults to `true` and passes `--auto`, which auto-approves Comagic permission asks that are not explicitly denied. A missing executable or a failed CLI login fails the first run with a visible error.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

| Module | Role |
|---|---|
| `index.ts` | `ComagicAgentLoop` service, factory registration, projection registration, and the create/resume transaction and teardown order. |
| `agent.ts` | `ComagicLoopAgent`: inbox phases, turn and step boundaries, cancellation, and one `comagic run` per step. |
| `session-binding.ts` | `dshSessionId` ↔ `comagicSessionId` bindings and the per-Session serialization lock. |
| `comagic-client.ts` | CLI argv, NDJSON translation, the `ComagicCliBackend` boundary, and the official subprocess adapter. |
| `event-mapper.ts` | Text and reasoning blocks, tool-call mirroring, usage, and unfinished-tool settlement. |
| `inbox.ts` | The durable inbox projection and command facade shared by DSH queue consumers. |
| `assistant-stream.ts` | `start`/`chunk`/`end` frames and the compact stream stored beside the assistant message. |
| `model-catalog.ts` | The virtual `comagic-cli` provider route and model list. |

A step claims its inbox batch, logs the user messages and request envelope, resumes or starts a Comagic session, and streams one `comagic run --format json`. Comagic tool calls are appended as `tool/call` and their results as `tool/result`; DSH `ctx.tools` is never invoked. User or parent cancellation terminates the child process, stores the visible prefix as an interrupted assistant message, and settles any unfinished tool as an error so no card stays running.

The binding store prefers a mounted `storageDomain` (domain `comagic_cli_sessions`) and otherwise uses the configured JSON file or memory. A later turn passes `--session` with the bound Comagic session id. A missing session recreates it and prefixes that prompt with a bounded, labeled history summary.

</details>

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

Each step sends one prompt built from the admitted user messages: text blocks verbatim, file blocks as `[Attached file: <name>]`, and image blocks as `[Attached image: <name>]`. Comagic's own harness prompt, tool schemas, rules, and skills are outside this package's control.

#### Token effect

Input grows with the admitted message text for that step. Comagic owns conversation context, so DSH history is not resent on later steps of a bound session.

#### KV Cache effect

Every Comagic run is an independent CLI process against a Comagic-managed session. This package reuses no DSH request prefix; a recreated session starts a fresh Comagic conversation.

### Bootstrap history prefix

#### What the model sees

When a missing Comagic session is recreated, or the Session working directory changes, the next prompt starts with a labeled block between `<<<conversation-history` and `conversation-history>>>`. It names the earlier user text and assistant text, states that it is reference only, and keeps the newest `bootstrapHistoryMaxChars` characters.

#### Token effect

Adds at most `bootstrapHistoryMaxChars` characters to one prompt after a rebind; ordinary steps send no prefix.

#### KV Cache effect

The prefix changes only on rebind and never repeats across steps; each rebind starts a new Comagic conversation.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

These limits are current package constraints, not a task backlog.

- **One DSH step per Comagic run** — Comagic's internal model and tool steps are not separate DSH steps; steering is consumed as the next DSH step after the current run ends.
- **DSH tool pipeline is bypassed** — Comagic executes tools with its own approval policy; DSH permissions, hooks, and guarded tool execution do not apply to those calls.
- **JSON events arrive as whole parts** — the current CLI emits complete reasoning, text, and tool parts rather than token deltas, so the Web transcript updates in blocks.
- **Completed tool events** — observed `tool_use` parts currently arrive with `status=completed`, so a tool card may appear only when the tool finishes.
- **`--auto` on Build turns** — the default `autoApprove: true` auto-approves Comagic permission asks that are not explicitly denied.
- **No Plan mode in this package** — every turn uses `defaultAgent` (`build`) with `--auto` when `autoApprove` is true; a later composition may pass `--agent plan` without `--auto`.
- **Images are not forwarded** — image attachments become a text placeholder; Comagic does not receive the bytes.
- **Usage depends on Comagic reporting** — token counters are recorded only when `step_finish` includes `tokens`.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

The `ComagicCliBackend` Context service key (`comagicCliBackend`) lets tests and alternate transports replace the official CLI adapter. Its contract is `src/comagic-client.ts`. CLI JSON field names stay in that file.

</details>
