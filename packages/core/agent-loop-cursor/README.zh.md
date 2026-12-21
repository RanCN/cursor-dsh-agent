---
description: "Cursor agent 驱动器：实现 DSH Agent 契约，每一步都通过官方 @cursor/sdk 运行。"
kind: "package-reference"
---

# @deepseek-ai/dsh-agent-loop-cursor

[English](README.md) | 中文

## 概述

`dsh-agent-loop-cursor` 在官方 Cursor SDK 之上实现 `Agent` 契约。它在 `ctx.agents` 上注册 `AgentFactory`，拥有与默认驱动器相同的持久轮次与步骤生命周期，并把每次 Cursor 运行记录为会话事件。模型调用、文件修改、Shell 命令与工具循环都由 Cursor 执行；本包把每次工具调用与结果镜像到日志，供 Web UI 卡片和回放使用，从不触发 DSH 工具。

当 profile 使用 Cursor API Key 或 Cursor 账号登录时，用它替代 `dsh-agent-loop`。虚拟 `cursor-sdk` 目录无需本地模型适配器即可提供选择器元数据。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

在解析 `sessions`、`sessionData`、`sessionProjections` 与 `agents` 的组合中挂载 `@deepseek-ai/dsh-agent-loop-cursor`。它注册 `ctx.cursorAgentLoop` 并占用 `ctx.agents` 唯一的工厂槽位；不要在同一组合中再挂载 `dsh-agent-loop`。把 `@deepseek-ai/dsh-agent-loop-cursor/model-catalog` 作为独立行挂载，以发布 `cursor-sdk` provider 路由。当组合同时挂载 `credentials` 与 `authorization` 时，再挂载 `@deepseek-ai/dsh-agent-loop-cursor/auth`；这两项服务缺席时该行保持 pending，这也是随附 headless 的姿态。

```yaml
- id: agent-loop-cursor
  name: '@deepseek-ai/dsh-agent-loop-cursor'
  config:
    provider: cursor-sdk
    apiKeyEnv: CURSOR_API_KEY
    defaultModel: composer-2.5
    runtime: local
```

配置字段：

| 字段 | 契约 |
|---|---|
| `provider` | 与目录行共享的路由；默认 `cursor-sdk`。 |
| `apiKeyEnv` | 每次 create/resume 时解析的凭证引用。已挂载 `ctx.credentials` 时，已保存的文件值优先，其次是未过期的 Cursor 登录记录，然后才是启动环境与 `.env` 文件。默认 `CURSOR_API_KEY`。 |
| `defaultModel` | 会话未记录选择时使用的模型。 |
| `runtime` | `local` 在会话工作目录运行；`cloud` 使用 Cursor 托管 VM，并要求 `cloudRepos`。 |
| `defaultCwd` | 覆盖会话头部的 `cwd`；否则使用该 `cwd` 或 `process.cwd()`。 |
| `autoReview` | 为本地工具调用启用 Cursor 的 Auto-review 分类器。 |
| `settingSources` | 本地运行继承的 Cursor 环境层（`project`、`user`）。内联 `mcpServers` 不跨 `Agent.resume()` 保留。 |
| `cloudRepos` | 云端仓库 URL 与起始 ref。`runtime` 为 `cloud` 且列表为空时加载失败。 |
| `cloudAutoCreatePR` | 云端运行是否创建 PR。 |
| `mcpServers` | 本地运行的内联 MCP 服务器；持久化请优先使用工作区文件。 |
| `bindingFallbackPath` | 未挂载 storage domain 时保存会话绑定的原子 JSON 文件；省略则仅存内存。 |
| `stallTimeoutMs` | 单次运行的无事件看门狗；`0` 表示禁用。 |
| `modelSwitchPolicy` | `recreate` 在模型变化时新建 Cursor agent；`pass-through` 每次运行传入新模型。 |
| `bootstrapHistoryMaxChars` | 重建 agent 时回放历史前缀的上限。 |
| `mcpImageCompression` | 本地 stdio MCP 图片压缩配置（`enabled`、`maxDimension`、`targetBytes`、`maxBytes`、滑动窗口 `maxWindowBytes`/`maxWindowImages`/`windowMs`、`qualities`、`excludeServers`）。压缩后仍超预算的图片会落盘并向模型返回错误提示，而不是中断运行。 |
| `recovery` | 轮内失败自愈配置（`maxTransientRetries`、`maxCheckpointRecoveries`、`retryBaseDelayMs`），依次使用 `resumeTurn()`、`summarize()` 并在 checkpoint 毒化时重建干净 agent。 |
| `promptImageTarget` | 通过 `AttachmentStore.readImageRequest()` 投影用户附件图片时的尺寸与字节预算（`maxDimension`、`maxBytes`、`targetBytes`）。 |

模型选择器写入 `model/selection`；下一步通过 `agent.model.current()` 读取，并记录到 `request/header`。缺失或非法的 Key 会在首次运行时以 `AUTH` 错误失败，并提示在 Models 页保存密钥、登录 Cursor，或导出 `CURSOR_API_KEY`。

-----

<a id="understand-the-implementation"></a>
## 理解实现

| 模块 | 职责 |
|---|---|
| `index.ts` | `CursorAgentLoop` 服务、工厂注册、投影注册，以及 create/resume 事务与清理顺序。 |
| `agent.ts` | `CursorLoopAgent`：收件箱阶段、轮次与步骤边界、取消，以及每一步一次 Cursor 运行。 |
| `session-binding.ts` | `dshSessionId` ↔ `cursorAgentId` 绑定、按会话串行锁，以及 resume 失效自愈。 |
| `cursor-client.ts` | 凭证解析、稳定的原始事件词汇、`CursorSdkBackend` 边界，以及官方 `@cursor/sdk` 适配器。 |
| `event-mapper.ts` | 增量安全的文本与推理块、二进制脱敏的工具调用镜像、结构化状态错误映射，以及未完成工具的收敛。 |
| `mcp-image-compress.ts` | 基于 `sharp` 的纯 MCP 图片压缩、滑动窗口内联字节记账，以及超预算拒绝提示构造。 |
| `mcp-image-proxy.ts` | stdio `McpServerConfig` 包装，以及跨源码与构建产物的 worker 入口解析。 |
| `mcp-image-proxy-worker.ts` | 独立 stdio JSON-RPC 2.0 代理进程，在图片进入 `@cursor/sdk` 前对 MCP `tools/call` 图片进行压缩或拒绝。 |
| `recovery.ts` | 失败分类（`transient`、`resource-exhausted`、`fatal`）、持久 `cursor-recovery` 通知，以及近期工具操作摘要。 |
| `inbox.ts` | DSH 队列消费方共享的持久收件箱投影与命令门面。 |
| `assistant-stream.ts` | `start`/`chunk`/`end` 帧，以及与 assistant 消息一同存储的紧凑流。 |
| `model-catalog.ts` | 虚拟 `cursor-sdk` provider 路由、可配置的 Models 页注册，以及模型列表。 |
| `auth.ts` | Cursor 登录 flow，以及启动、取消、报告和退出该登录的 `cursor` Remote。 |
| `login-record.ts` | 存放在 `agent-loop-cursor/login` 的 grant 载荷；配置界面永远拿不到铸出的密钥。 |

一步会领取收件箱批次、记录用户消息与请求信封、解析或创建已绑定的 Cursor agent，并流式执行一次运行。Cursor 工具调用写入 `tool/call`，结果写入 `tool/result`；从不调用 DSH `ctx.tools`。计划模式会把自定义 `exit_plan_mode` 与 Cursor 内置 `createPlan` 都镜像为 `exit_plan_mode`；`createPlan` 要等 Markdown 计划完整后才写入 `tool/call`。每次重新提交都会再次评审，包括同一次运行中的修订。关闭评审会取消 Cursor 运行，从而成功结束当前轮次，计划模式保持激活；由此产生的 Cursor `CANCELLED` 状态不是运行失败。用户或父级取消时调用 `Run.cancel()`，把已可见前缀存为中断的 assistant 消息，并把未完成工具收敛为错误，避免卡片一直转圈。

绑定存储优先使用已挂载的 `storageDomain`（域 `cursor_agent_sessions`），否则使用配置的 JSON 文件或内存。resume 报告 agent 不存在时会重建，并在该提示前加上带上限、带标注的历史摘要。瞬时失败会在 `recovery.maxTransientRetries` 预算内通过 `resumeTurn()` 重试；`RESOURCE_EXHAUSTED` 失败先尝试 `summarize()`，若失败则重建干净 agent 并写入持久 `cursor-recovery` 通知后在当前轮内继续。鉴权与非法请求错误直接透传。

-----

<a id="further-exploration"></a>
## 进一步探索

- [agent-loop 包](../agent-loop/README.zh.md) — 默认驱动器与共享的轮次和收件箱契约。
- [Agent 包](../agent/README.zh.md) — 本包实现的 `Agent`、`AgentFactory` 与事件词汇。
- [Core 分组](../README.zh.md) — 核心包的组合方式。
- [会话子系统](../../../docs/subsystems/session.zh.md) — 本驱动器写入的事件日志。

-----

<a id="model-experience"></a>
## 模型体验

### 用户提示组装

#### 模型看到什么

每一步把已准入的用户消息组装为一则提示：文本块原样发送，文件块为 `[Attached file: <name>]`，图片块为 `[Attached image: <name>]`。Cursor 自身的提示、工具 schema、规则与技能不受本包控制。

#### Token 影响

输入随该步准入的消息文本增长。会话上下文与压缩由 Cursor 管理，后续步骤不会再发送 DSH 历史。

#### KV Cache 影响

每次 Cursor 运行都是 Cursor 管理的独立请求。本包不复用 DSH 请求前缀，也不会使 Cursor 缓存失效；重建 agent 会开始一段全新的 Cursor 对话。

### 引导历史前缀

#### 模型看到什么

当 Cursor agent 缺失或过期后被重建、在 `recreate` 策略下因模型切换而重建，或 `RESOURCE_EXHAUSTED` 自愈替换毒化 checkpoint 时，下一则提示以 `<<<conversation-history` 与 `conversation-history>>>` 之间的带标注块开头。它列出先前的用户文本、assistant 文本与近期工具调用，声明仅作参考，并保留最新的 `bootstrapHistoryMaxChars` 个字符；checkpoint 自愈还会记录并附加 `[DSH Automatic Recovery Notice]`，告知模型失败原因并禁止重复内联大截图。

#### Token 影响

重绑后的一则提示最多增加 `bootstrapHistoryMaxChars` 个字符；普通步骤不发送前缀。

#### KV Cache 影响

前缀只在重绑时变化，不会跨步骤重复；每次重绑都会开始新的 Cursor 对话。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

这些限制是本包的当前约束，不是任务清单。

- **一次 Cursor 运行对应一个 DSH 步骤** — Cursor 内部的模型与工具步骤不会成为独立 DSH 步骤；steering 在当前运行结束后作为下一个 DSH 步骤消费。
- **绕过 DSH 工具流水线** — Cursor 使用自己的审批、沙箱与审查策略执行工具；DSH 权限、钩子与受保护的工具执行不适用于这些调用。
- **内联 MCP 服务器不持久** — `Agent.resume()` 不保留内联 `mcpServers` 映射；请使用工作区 `.cursor/mcp.json` 与 `settingSources`。
- **重绑摘要是有损的** — 重建的 Cursor agent 只看到带上限的文本前缀，而非结构化的会话历史。
- **云端 resume 不携带本地设置** — 恢复云端 agent 只传凭证与模型。
- **用量依赖 Cursor 上报** — 只有运行发出 usage 事件时才记录 token 计数。
- **退出登录不会吊销已铸密钥** — 退出只会删除本地登录记录；该密钥在 Cursor 侧仍有效，直到过期或在 Cursor 控制台吊销。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文 — 点击展开</summary>

`CursorSdkBackend` 的 Context 服务键（`cursorSdkBackend`）供测试与替代传输替换官方适配器。其契约位于 `src/cursor-client.ts`；所有 `@cursor/sdk` 的类型差异都限制在该文件内。

</details>
