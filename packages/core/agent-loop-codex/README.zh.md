---
description: "Codex 代理驱动器：通过常驻本机 codex app-server 进程实现 DSH Agent 契约的插件。"
kind: "package-reference"
---

# @deepseek-ai/dsh-agent-loop-codex

[English](README.md) | 中文

## 摘要

`dsh-agent-loop-codex` 基于单个常驻本机 `codex app-server --stdio` 进程实现 DSH `Agent` 契约。它在 `ctx.agents` 上注册 `AgentFactory`，管理持久化轮次与步骤生命周期，并将并发会话多路复用到持久化 Codex 线程上。模型调用、沙箱命令与补丁由 Codex 执行；本包负责镜像为 `bash` 与 `edit`/`write` 卡片、桥接提问/审批/Plan Mode，并处理重试与压缩。

在使用已登录本机 `codex` 时挂载本包替代 `dsh-agent-loop`；虚拟 `codex-app-server` 目录提供动态模型与思考强度。

## 目录

- [使用本包](#use-this-package)
- [了解实现](#understand-the-implementation)
- [延伸阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延后工作](#known-limitations-and-deferred-work)
- [开发备忘](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

在解析了 `sessions`、`sessionData`、`sessionProjections`、`agents` 与 `subprocess` 的组合中挂载 `@deepseek-ai/dsh-agent-loop-codex`。它注册 `ctx.codexAgentLoop` 并占用 `ctx.agents` 的唯一工厂槽位；不要在同一组合中同时挂载 `dsh-agent-loop`。单独挂载 `@deepseek-ai/dsh-agent-loop-codex/model-catalog` 以发布 `codex-app-server` provider 路由。登录认证由 `codex login` 管理，本包不读取或转发 Codex 凭据。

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

完整配置字段见生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-agent-loop-codex)。`permissionMode` 默认值为 `approve-for-me`，在 `workspace-write` 沙箱内通过 Codex 自动评审处理审批；可按需切换为 `on-request`（Web 交互弹窗审批）或 `never` / `dangerously-bypass-approvals-and-sandbox`。

-----

<a id="understand-the-implementation"></a>
## 了解实现

<details>
<summary>实现内部细节 — 点击展开</summary>

| 模块 | 职责 |
|---|---|
| `index.ts` | `CodexAgentLoop` 服务、工厂注册、投影注册以及有序卸载。 |
| `agent.ts` | `CodexLoopAgent`：inbox 状态机、轮次与步骤边界、图片投影、`turn/steer`、故障恢复与 Plan 审查。 |
| `codex-client.ts` | 基于 `JsonRpcLineTransport` 的常驻多路复用 `codex app-server --stdio` 客户端及 `CodexAppServerBackend` 替换接缝。 |
| `session-binding.ts` | `dshSessionId` ↔ `codexThreadId` 持久化绑定与按 Session 串行锁。 |
| `event-mapper.ts` | 文本、思考、计划、用量以及原生 `bash`/`edit`/`write` 工具卡片镜像。 |
| `interaction-bridge.ts` | 面向 `requestUserInput` 与客户端审批请求的双向 `ServerRequest` 桥接。 |
| `plan-mode.ts` | 将 `plan/mode` 投影映射为 Codex `collaborationMode: "plan"` 并联动 DSH `askPlanReview`。 |
| `recovery.ts` | `codexErrorInfo` 错误分类、瞬断退避重试、`codex-recovery` 的 `SIGKILL` 续跑通知与 `thread/compact/start` 压缩恢复。 |
| `model-catalog.ts` | 由 `model/list` 驱动并带静态兜底的虚拟 `codex-app-server` provider 目录。 |

每个步骤认领 inbox 批次、记录用户消息与请求头、恢复或创建持久化 Codex 线程（`ephemeral: false`），并流式执行一次 `turn/start`。Codex 命令和文件补丁会携带 `meta.cwd` 与 `meta.diffs` 镜像为 `bash` 与 `edit`/`write`，使 DSH Web 直接渲染原生终端与差异卡片。取消操作发送 `turn/interrupt`，不会杀掉共享常驻进程。

绑定存储优先使用已挂载的 `storageDomain`（域 `codex_agent_sessions`），否则退回配置的 JSON 文件或内存。当远端线程缺失时会自动重建并在首轮注入有界历史摘要。

</details>

-----

<a id="further-exploration"></a>
## 延伸阅读

- [agent-loop 包](../agent-loop/README.zh.md) — 默认驱动器以及共享的轮次与 inbox 契约。
- [Agent 包](../agent/README.zh.md) — 本包实现的 `Agent`、`AgentFactory` 与事件词汇表。
- [Core 包分组图](../README.zh.md) — core 组内各包的组合方式。
- [Session 子系统](../../../docs/subsystems/session.zh.md) — 本驱动器写入的事件日志格式。

-----

<a id="model-experience"></a>
## 模型体验

### 用户提示组装

#### 模型可见内容

每个步骤将准入的用户消息转为有序 `UserInput` 列表：文本块原样发送，文件块转为 `[Attached file: <name>]`，图片附件经压缩投影写入临时本地文件并以 `localImage` 发送。系统提示词、工具 schema、规则与技能由 Codex 自身管理。

#### Token 影响

输入随本步骤准入的用户内容增长。Codex 在绑定线程内持久保存历史上下文，后续步骤不会重复发送 DSH 历史。

#### KV Cache 影响

同一 Session 的多轮对话复用同一个持久化 Codex 线程，在未重建线程或压缩前持续命中上游前缀缓存。

### 重建历史前缀

#### 模型可见内容

当缺失的 Codex 线程被重建或工作目录变更时，下一轮会在最前面附带一段位于 `<<<conversation-history` 与 `conversation-history>>>` 之间的历史参考块，最多保留最近 `bootstrapHistoryMaxChars` 个字符的对话文本。

#### Token 影响

仅在重绑后的首轮最多增加 `bootstrapHistoryMaxChars` 字符；常规步骤不附带前缀。

#### KV Cache 影响

该前缀仅在新建线程的首轮出现一次，不会在后续轮次重复发送。

## 已知限制与延后工作

<a id="known-limitations-and-deferred-work"></a>

以下条目是当前包的边界约束，而非待办清单。

- **每次 Codex 轮次对应一个 DSH 步骤** — Codex 内部的工具迭代在单个 DSH 步骤内运行，并按时间顺序拆分为多段助手消息与工具调用镜像。
- **绕过 DSH 工具管线** — Codex 按自身沙箱与审批策略执行工具，不经过 `ctx.tools`。
- **登录认证保留在 Codex CLI** — 登录通过 `codex login` 完成；独立的 Web 登录设置卡片延后提供。
- **依赖 app-server 实验能力字段** — Plan 协作模式与 `requestUserInput` 依赖握手中的 `capabilities.experimentalApi: true`。

<a id="dev-note"></a>
### 开发备忘

<details>
<summary>维护者工作上下文 — 点击展开</summary>

`CodexAppServerBackend`（`codexAppServerBackend`）与 `CodexModelDiscovery`（`codexModelDiscovery`）Context 键允许测试无子进程替换底层传输。所有协议方法名集中在 `src/codex-client.ts`。

</details>
