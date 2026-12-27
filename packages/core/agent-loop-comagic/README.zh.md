---
description: "Comagic agent 驱动器：实现 DSH Agent 契约，每一步都通过本机 comagic CLI 运行。"
kind: "package-reference"
---

# @deepseek-ai/dsh-agent-loop-comagic

[English](README.md) | 中文

## 概述

`dsh-agent-loop-comagic` 在本机 Comagic CLI 之上实现 `Agent` 契约。它在 `ctx.agents` 上注册 `AgentFactory`，拥有与默认驱动器相同的持久轮次与步骤生命周期，并把每次 `comagic run` 记录为会话事件。模型调用、文件修改、Shell 命令与工具循环都由 Comagic 执行；本包把每次工具调用与结果镜像到日志，供 Web UI 卡片和回放使用，从不触发 DSH 工具。

当 profile 使用已安装并登录的本机 `comagic` 可执行文件时，用它替代 `dsh-agent-loop`。虚拟 `comagic-cli` 目录无需本地模型适配器即可提供选择器元数据。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与暂缓事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

在能解析 `sessions`、`sessionData`、`sessionProjections`、`agents` 与 `subprocess` 的组合中挂载 `@deepseek-ai/dsh-agent-loop-comagic`。它注册 `ctx.comagicAgentLoop`，并占用 `ctx.agents` 上唯一的工厂槽位；不要在同一组合中再挂载 `dsh-agent-loop`。另挂 `@deepseek-ai/dsh-agent-loop-comagic/model-catalog` 以公布 `comagic-cli` provider 路由。认证仍由 `comagic login` 负责；本包不读取、不转发 Comagic 凭据。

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

配置字段见生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-agent-loop-comagic)。`autoApprove` 默认为 `true` 并传入 `--auto`，会自动批准 Comagic 未明确拒绝的权限询问。缺少可执行文件或 CLI 未登录时，第一轮会以可见错误失败。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节 — 点击展开</summary>

| 模块 | 职责 |
|---|---|
| `index.ts` | `ComagicAgentLoop` 服务、工厂注册、投影注册，以及创建/恢复事务与拆除顺序。 |
| `agent.ts` | `ComagicLoopAgent`：收件箱阶段、轮次与步骤边界、取消，以及每步一次 `comagic run`。 |
| `session-binding.ts` | `dshSessionId` ↔ `comagicSessionId` 绑定，以及按 Session 串行的锁。 |
| `comagic-client.ts` | CLI 参数、NDJSON 翻译、`ComagicCliBackend` 边界，以及官方 subprocess 适配器。 |
| `event-mapper.ts` | 文本与推理块、工具调用镜像、用量，以及未完成工具的结算。 |
| `inbox.ts` | DSH 队列消费者共用的持久收件箱投影与命令门面。 |
| `assistant-stream.ts` | `start`/`chunk`/`end` 帧，以及与助手消息一起存储的紧凑流。 |
| `model-catalog.ts` | 虚拟 `comagic-cli` provider 路由与模型列表。 |

一步会领取收件箱批次，记录用户消息与请求信封，恢复或新建 Comagic 会话，并流式读取一次 `comagic run --format json`。Comagic 工具调用写成 `tool/call`，结果写成 `tool/result`；从不调用 DSH `ctx.tools`。用户或父级取消会终止子进程，把可见前缀存为中断的助手消息，并把未完成工具结算为错误，避免卡片一直处于运行中。

绑定存储优先使用已挂载的 `storageDomain`（域 `comagic_cli_sessions`），否则使用配置的 JSON 文件或内存。后续轮次把绑定的 Comagic session id 传给 `--session`。会话缺失时会重建，并在该提示前加上有界、带标签的历史摘要。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [agent-loop 包](../agent-loop/README.zh.md) — 默认驱动器以及共享的轮次与收件箱约定。
- [Agent 包](../agent/README.zh.md) — 本包实现的 `Agent`、`AgentFactory` 与事件词汇。
- [Core 分组地图](../README.zh.md) — 核心包如何组合。
- [Session 子系统](../../../docs/subsystems/session.zh.md) — 本驱动器写入的事件日志。

-----

<a id="model-experience"></a>
## 模型体验

### 用户提示组装

#### 模型看到什么

每一步发送由已接纳用户消息构成的一条提示：文本块原样发送，文件块写成 `[Attached file: <name>]`，图片块写成 `[Attached image: <name>]`。Comagic 自己的 harness 提示、工具 schema、规则与技能不在本包控制范围内。

#### Token 影响

输入随该步已接纳消息文本增长。Comagic 拥有对话上下文，因此已绑定会话的后续步骤不会重发 DSH 历史。

#### KV Cache 影响

每次 Comagic 运行都是针对 Comagic 管理会话的独立 CLI 进程。本包不复用 DSH 请求前缀；重建会话会开始一段新的 Comagic 对话。

### 引导历史前缀

#### 模型看到什么

当缺失的 Comagic 会话被重建，或 Session 工作目录变化时，下一条提示以 `<<<conversation-history` 与 `conversation-history>>>` 之间的带标签块开头。它列出更早的用户文本与助手文本，声明仅供参考，并保留最新的 `bootstrapHistoryMaxChars` 个字符。

#### Token 影响

重新绑定后，一条提示最多增加 `bootstrapHistoryMaxChars` 个字符；普通步骤不发送前缀。

#### KV Cache 影响

前缀只在重新绑定后变化，不会跨步骤重复；每次重新绑定都会开始新的 Comagic 对话。

## 已知限制与暂缓事项

<a id="known-limitations-and-deferred-work"></a>

这些限制是当前包约束，不是待办清单。

- **一次 Comagic 运行对应一个 DSH 步骤** — Comagic 内部的模型与工具步骤不是独立的 DSH 步骤；转向输入会在当前运行结束后作为下一步骤消费。
- **绕过 DSH 工具管线** — Comagic 用自己的审批策略执行工具；DSH 权限、钩子与受保护工具执行不作用于这些调用。
- **JSON 事件按完整 part 到达** — 当前 CLI 发出完整的推理、文本与工具 part，而不是 token 增量，因此 Web 记录按块更新。
- **已完成的工具事件** — 目前观察到的 `tool_use` part 以 `status=completed` 到达，工具卡片可能要到工具结束才出现。
- **Build 轮次使用 `--auto`** — 默认 `autoApprove: true` 会自动批准 Comagic 未明确拒绝的权限询问。
- **本包不含 Plan 模式** — 每轮都使用 `defaultAgent`（`build`），并在 `autoApprove` 为 true 时传入 `--auto`；后续组合可以在不加 `--auto` 的情况下传入 `--agent plan`。
- **不转发图片** — 图片附件变成文本占位符；Comagic 收不到字节。
- **用量取决于 Comagic 是否上报** — 仅当 `step_finish` 包含 `tokens` 时才记录 token 计数。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文 — 点击展开</summary>

`ComagicCliBackend` 的 Context 服务键（`comagicCliBackend`）让测试与替代传输替换官方 CLI 适配器。其约定在 `src/comagic-client.ts`。CLI JSON 字段名只留在该文件中。

</details>
