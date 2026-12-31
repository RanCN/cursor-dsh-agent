---
description: "The Codex agent driver: a plugin implementation of the DSH Agent contract that drives sessions through a long-lived local codex app-server process."
kind: "package-reference"
---

# @deepseek-ai/dsh-agent-loop-codex

English | [中文](README.zh.md)

## Summary

`dsh-agent-loop-codex` implements the `Agent` contract over one long-lived local `codex app-server --stdio` process. It registers an `AgentFactory` on `ctx.agents`, owns the durable turn and step lifecycle, and multiplexes Sessions onto persistent Codex threads. Codex executes model calls, sandboxed commands, and patches; this package mirrors tools into DSH's `bash` and `edit`/`write` cards, bridges questions, approvals, and Plan Mode, and handles retries and compaction.

Mount it instead of `dsh-agent-loop` with a logged-in local `codex` binary; the virtual `codex-app-server` catalog supplies dynamic models and reasoning efforts.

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

Mount `@deepseek-ai/dsh-agent-loop-codex` in a composition that resolves `sessions`, `sessionData`, `sessionProjections`, `agents`, and `subprocess`. It registers `ctx.codexAgentLoop` and takes the single factory slot on `ctx.agents`; do not mount `dsh-agent-loop` in the same composition. Mount `@deepseek-ai/dsh-agent-loop-codex/model-catalog` as its own row to advertise the `codex-app-server` provider route. Authentication stays with `codex login`; this package does not read or forward Codex credentials.

```yaml
- id: agent-loop-codex
  name: '@deepseek-ai/dsh-agent-loop-codex'
  config:
    provider: codex-app-server
    command: codex
    defaultModel: gpt-6.3-astra
    permissionMode: approve-for-me
    sandbox: workspace-write
```

Configuration fields are listed in the generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-agent-loop-codex). `permissionMode` defaults to `approve-for-me`, which routes approvals through Codex auto-review inside the `workspace-write` sandbox; switch to `on-request` for interactive Web approval cards, or `never` / `dangerously-bypass-approvals-and-sandbox` for unattended runs.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

| Module | Role |
|---|---|
| `index.ts` | `CodexAgentLoop` service, factory registration, projection registration, and ordered teardown. |
| `agent.ts` | `CodexLoopAgent`: inbox phases, turn/step boundaries, image projection, `turn/steer`, recovery, and Plan review. |
| `codex-client.ts` | Long-lived multiplexed `codex app-server --stdio` client over `JsonRpcLineTransport` and the `CodexAppServerBackend` seam. |
| `session-binding.ts` | `dshSessionId` ↔ `codexThreadId` bindings and the per-Session serialization lock. |
| `event-mapper.ts` | Text, reasoning, plan, usage, and native `bash`/`edit`/`write` tool-card mirroring. |
| `interaction-bridge.ts` | Bidirectional `ServerRequest` bridge for `requestUserInput` and client-directed approvals. |
| `plan-mode.ts` | `plan/mode` projection folded into Codex `collaborationMode: "plan"` and DSH `askPlanReview`. |
| `recovery.ts` | `codexErrorInfo` classification, transient retry backoff, `codex-recovery` `SIGKILL` continuation notices, and `thread/compact/start` overflow recovery. |
| `model-catalog.ts` | The virtual `codex-app-server` provider route backed by `model/list` with static fallback. |

A step claims its inbox batch, logs user messages and request headers, resumes or starts a persistent Codex thread (`ephemeral: false`), and streams one `turn/start`. Codex commands and file patches are mirrored as `bash` and `edit`/`write` calls with `meta.cwd` and `meta.diffs` so DSH Web renders native terminal and diff cards. Cancellation sends `turn/interrupt` without terminating the shared app-server process.

The binding store prefers a mounted `storageDomain` (domain `codex_agent_sessions`) and otherwise uses the configured JSON file or memory. A missing thread recreates it and prepends a bounded history summary.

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

Each step sends ordered `UserInput` items built from admitted user messages: text blocks verbatim, file blocks as `[Attached file: <name>]`, and image attachments projected into temporary local files as `localImage` entries. Codex owns the harness prompt, tool schemas, rules, and skills.

#### Token effect

Input grows with the admitted message content for that step. Codex persists conversation state inside the bound thread, so DSH history is not resent on later steps.

#### KV Cache effect

A single persistent Codex thread serves repeated turns in the same Session, preserving Codex's upstream prompt cache until a rebind or compaction occurs.

### Bootstrap history prefix

#### What the model sees

When a missing Codex thread is recreated, or the Session working directory changes, the next turn begins with a labeled text block between `<<<conversation-history` and `conversation-history>>>` carrying up to `bootstrapHistoryMaxChars` characters of prior user and assistant text.

#### Token effect

Adds at most `bootstrapHistoryMaxChars` characters to one turn after a rebind; ordinary steps send no prefix.

#### KV Cache effect

The prefix appears only once on a freshly created thread and never repeats across turns.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

These limits are current package constraints, not a task backlog.

- **One DSH step per Codex turn** — Codex's internal tool iterations run inside one DSH step and are mirrored chronologically as separate assistant segments and tool calls.
- **DSH tool pipeline is bypassed** — Codex executes tools under its own sandbox and approval policy rather than `ctx.tools`.
- **Authentication stays in Codex CLI** — sign-in uses `codex login`; a dedicated Web settings login card is deferred.
- **Experimental app-server fields** — Plan collaboration mode and `requestUserInput` rely on `capabilities.experimentalApi: true` in the Codex app-server handshake.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

The `CodexAppServerBackend` (`codexAppServerBackend`) and `CodexModelDiscovery` (`codexModelDiscovery`) Context keys let tests replace the subprocess transport cleanly. All wire method names stay inside `src/codex-client.ts`.

</details>
