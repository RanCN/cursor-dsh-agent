# 直接用 Cursor vs DSH + `@cursor/sdk` 架构对比与全链路解析

> 本文档基于 `/Users/ranlongyu/Code/agent/cursor-dsh-agent` 仓库的真实实现撰写，涵盖「架构定位、相同点、差异点、架构对照图」以及「从用户输入到看到模型输出的完整端到端链路」。

---

## 一、核心结论：一句话看懂本质

你当前的 **DSH + `@cursor/sdk`** 架构，本质上是 **「DSH 做壳（UI + 会话账本 + 插件系统），`@cursor/sdk` 做核（Cursor 官方 Agent 运行时与模型通道）」**。

一个非常关键的底层事实（见 `packages/core/agent-loop-cursor/node_modules/@cursor/sdk/package.json`）：
`@cursor/sdk` **并不是**简单的 OpenAI 风格 HTTP 接口封装，它内部直接打包了 Cursor 自家的核心运行时（`@anysphere/agent-core`、`@anysphere/agent-client`、`@anysphere/cursor-sdk-local-runtime`、`@anysphere/local-exec`、`@anysphere/shell-exec`、`@anysphere/mcp-agent-exec`、`@anysphere/bidi-connect`）以及原生平台二进制辅助组件（`@cursor/sdk-darwin-arm64` 中的 `rg`、sandbox helper、tree-sitter）。

也就是说，**推理、系统提示词、工具执行循环、上下文压缩都仍是 Cursor 原厂内核**；真正替换掉的是外层的 **交互客户端、会话存储与插件扩展框架**。

---

## 二、架构分层对照图

```mermaid
flowchart LR
    subgraph DirectCursor["方式 A：直接用 Cursor IDE"]
        direction TB
        C_UI["Cursor Electron IDE 前端\n编辑器 / Tab 补全 / Diff / Composer"]
        C_CTX["IDE 深度上下文\nLSP 诊断 / 光标选区 / @codebase 索引"]
        C_STORE["Cursor 私有会话存储\nSQLite + 服务端状态"]
        C_CORE["Cursor Agent Core + Local Runtime\n系统提示词 / 工具执行 / 上下文压缩"]
        C_CLOUD["Cursor 服务端网关 + 模型集群\nHTTP/2 ConnectRPC 双向流"]

        C_UI --> C_CTX --> C_CORE
        C_UI --> C_STORE
        C_CORE <--> C_CLOUD
    end

    subgraph DshCursor["方式 B：DSH + @cursor/sdk（你当前方案）"]
        direction TB
        D_UI["DSH Web 前端\nReact + Slots 插件 / ui-plan / ui-cursor-fast"]
        D_GW["DSH Host 进程\nCordis 微内核 + Typert WS 网关 + SessionController"]
        D_STORE["DSH V4 开放账本\n~/.dsh/sessions/*.v4.jsonl.zstd + 投影系统"]
        D_ADAPT["agent-loop-cursor 适配层\nInbox / SessionBinding / EventMapper / CustomTools"]
        D_CORE["@cursor/sdk 内置 Agent Core + Local Runtime\n与 Cursor 同源的本地执行器与系统提示词"]
        D_CLOUD["Cursor 服务端网关 + 模型集群\nHTTP/2 ConnectRPC 双向流"]

        D_UI <-->|"WebSocket RPC & 实时流帧"| D_GW
        D_GW <--> D_STORE
        D_GW <--> D_ADAPT
        D_ADAPT <-->|"Agent.create / resume / send / stream"| D_CORE
        D_CORE <--> D_CLOUD
    end
```

---

## 三、相同性（两者的共性在哪里？）

| 维度 | 相同之处 | 仓库代码依据 |
| :--- | :--- | :--- |
| **底层模型与协议** | 都直连 Cursor 官方模型网关，使用同一套 `Cursor.models.list()` 动态目录、同一套模型参数体系（`effort` / `reasoning_effort` / `fast` / `maxMode`）以及 ConnectRPC 双向流。 | [model-catalog.ts](packages/core/agent-loop-cursor/src/model-catalog.ts)、[cursor-client.ts](packages/core/agent-loop-cursor/src/cursor-client.ts) |
| **Agent 大脑与工具执行** | DSH 已禁用自身的 `agent-loop`、`compaction-basic` 与本地文件/终端工具；真正的文件读写、代码搜索（`rg`）、Shell 执行、上下文管理全由 `@cursor/sdk` 内部引擎承担，模型「编码能力本身」基本一致。 | [cordis.patch.yml](packages/bundle/cursor-base/cordis.patch.yml)、[cursor.patch.yml](packages/bundle/cursor-web/presets/cursor.patch.yml) |
| **项目规则与环境配置** | 本地运行开启了 `settingSources: ['project', 'user']`，项目级与用户级 Cursor 规则、本地 MCP 配置均可复用。 | [cursor-client.ts](packages/core/agent-loop-cursor/src/cursor-client.ts#L738-L743) |
| **单轮自治循环** | 发一条消息后，Agent 均可在单轮内自主完成「思考 -> 多次工具调用 -> 观察结果 -> 修正 -> 最终回复」的闭环。 | [agent.ts](packages/core/agent-loop-cursor/src/agent.ts#L585-L760) |

---

## 四、差异性（真正拉开差距的地方）

| 对比维度 | 直接用 Cursor（IDE） | 你的 DSH + `@cursor/sdk` | 优劣与取舍 |
| :--- | :--- | :--- | :--- |
| **IDE 实时编辑器上下文** | **极强**：LSP 实时报错（Diagnostics）、当前打开的 Tab、鼠标选区、Tab 预测补全、`@codebase` 语义向量索引、Inline Diff 逐块 Accept/Reject、Checkpoint 一键回滚。 | **弱/无**：以纯 Web 对话工作台运行，无编辑器实时选区与 LSP 联动，代码审查需依赖终端 `git diff` 或侧边栏预览插件。 | 重度手工改代码+微调选区时，直接用 Cursor 更顺手；偏「派活式 Agent 开发」时差异缩小。 |
| **可定制性与插件生态** | **闭源黑盒**：UI、默认行为、审批流、侧边栏不可编程改造。 | **完全白盒可控**：基于 Cordis + Slot 架构，可任意改 UI 和行为（如强制默认 `fast=false`、自定义模型菜单开关、右侧栏 Plan 预览、`better-sidebar`、`sidechat`、自定义工具）。 | **DSH 最大核心价值**：可以按自己的工作流深度定制 Agent 产品形态。 |
| **状态与会话存储（单源 vs 双源）** | **单一真源**：全部状态由 Cursor 自己维护，恢复零失真。 | **双份状态系统**：DSH 维护 `~/.dsh/sessions/*.v4.jsonl.zstd` 账本，Cursor 维护 `cursorAgentId` 状态，中间靠 [session-binding.ts](packages/core/agent-loop-cursor/src/session-binding.ts) 映射；事件需经 [event-mapper.ts](packages/core/agent-loop-cursor/src/event-mapper.ts) 翻译。 | **主要复杂度来源**：一旦 Cursor 侧 session 过期重建，DSH 只能用最多 `8000` 字符的摘要前缀（`bootstrapHistoryMaxChars`）冷启动，且事件映射协议必须严格对齐 V4（此前日志损坏正源于此）。 |
| **工具审批与安全控制** | IDE 内置命令白名单、终端命令前弹窗审批、逐文件 Diff 确认。 | 当前配置 `autoReview: false`，Cursor 内置工具在本地静默执行后再**事后镜像**回 DSH 日志；只有显式注入的 `customTools`（如 `exit_plan_mode`、`ask_user_question`）会暂停等待前端审批卡片。 | 自动化顺滑度高，但对高风险命令缺乏执行前人工拦截（除非打开 `autoReview` 或收紧沙箱）。 |
| **Plan 模式与澄清提问** | 原生内置 Plan UI 和 `ask_question` 工具。 | 本地 SDK 无内置 `ask_question`，需由 [plan-mode.ts](packages/core/agent-loop-cursor/src/plan-mode.ts) 注入 `customTools`（`exit_plan_mode` + `ask_user_question`）并兼容内置 `createPlan` 兜底，再桥接到 DSH 原生卡片。 | 已补齐体验，且审批流和展示卡片完全可控，但需要自己维护桥接层。 |
| **部署与访问形态** | 重型 Electron 桌面客户端，绑定本机 GUI。 | **前后端分离（Node Host + 浏览器）**：轻量多标签、可远程访问、多 Workspace 并行，未来易扩展到 IM 机器人（飞书/Telegram）或 Headless 自动化任务。 | 多任务并发、远程办公、自动化编排场景下 DSH 优势明显。 |
| **认证与计费行为** | 支持订阅账号登录，自带客户端开关默认策略。 | 依赖 `CURSOR_API_KEY`（API 用量模式）；SDK/服务端默认 variant 可能自带 `fast: "true"`，必须由宿主显式覆盖（已通过 [ui-cursor-fast](packages/client/ui-cursor-fast) 与 `resolveModelSelection` 治理）。 | 需要留意 API 消耗与 SDK 版本升级带来的默认参数变化。 |
| **日志可审计与可复用性** | 私有格式，难以做外部二次分析。 | 标准 V4 `.jsonl.zstd` 结构化事件流，透明可回放、可写投影统计、可做自动化测试断言。 | 对自研 Agent 工程治理、复盘和指标分析极其友好。 |

---

## 五、端到端全链路：从「用户输入」到「看到模型输出」

下面这张时序图完整还原了在你的 `cursor-dsh-agent` 中，一次真实对话从敲下回车到屏幕上看到模型最终回复的**每一跳**：

```mermaid
sequenceDiagram
    autonumber
    actor User as 用户
    participant Web as Web 前端 (React + Composer)
    participant GW as Host Gateway & SessionController
    participant Agent as CursorLoopAgent (agent.ts)
    participant Bind as SessionBinding & ModelCatalog
    participant SDK as @cursor/sdk (Local Runtime)
    participant Cloud as Cursor 服务端 + 模型
    participant Log as DSH V4 账本 & Projection

    User->>Web: 输入内容 (可选图片/文件) 并回车

    alt 斜杠命令 (如 /fast on 或 /plan)
        Web->>GW: WS RPC: remote.commands.execute
        GW->>Log: 写入 command/run 与 command/done
        Log-->>Web: 推送 cursorFast / plan 投影更新
        Note over Web: 直接更新 UI 开关/徽章，不发给模型
    else 普通对话消息
        Web->>GW: WS RPC: 发送消息 (图片先经 attachments 落盘)
        GW->>Agent: 投递到 agent.inbox 并唤醒循环
        Agent->>Log: 写 turn/start、step/start、user/message、request/header
        Agent->>Bind: 解析模型参数 (effort + fast='false'|'true') 与 mode ('plan'|'agent')
        Agent->>Bind: getOrCreateAgent(dshSessionId)
        alt 已有活跃/持久化 cursorAgentId
            Bind->>SDK: 复用句柄 或 Agent.resume(cursorAgentId)
        else 首次会话或远端失效
            Bind->>SDK: Agent.create(model, cwd, settingSources)
            Note over Agent,Bind: 若有历史则拼装 <=8000 字 bootstrapPrefix
        end

        Agent->>SDK: agent.send(prompt, { model, mode, customTools })
        SDK->>Cloud: ConnectRPC HTTP/2 双向流发送请求

        loop 单轮内多步思考与工具执行
            Cloud-->>SDK: 流式返回 thinking / text 片段
            SDK-->>Agent: run.stream() -> toRawEvents()
            Agent->>Agent: EventMapper -> AssistantStreamAttempt.push()
            Agent-->>GW: 发射瞬态帧 agent/assistant-stream (start/chunk)
            GW-->>Web: WebSocket 实时推送流帧
            Web-->>User: 逐字打字机渲染思考与正文

            opt 模型调用 Cursor 内置工具 (读文件/rg/改代码/Bash/MCP)
                Cloud-->>SDK: 下发工具执行指令
                SDK-->>Agent: 通知 tool-start
                Agent->>Log: 提交前段 assistant/message (含 tool_use) + 写 tool/call
                Note over SDK: @cursor/sdk Local Runtime 在本机 cwd 直接执行工具
                SDK->>Cloud: 回传工具结果，模型继续下一段推理
                SDK-->>Agent: 通知 tool-end
                Agent->>Log: 写 tool/result 并标记下一段推进 step/end -> step/start
                Log-->>Web: 推送工具执行结果折叠卡片
            end

            opt Plan 模式调用注入的 customTools (exit_plan_mode / ask_user_question)
                Cloud-->>SDK: 调用自定义工具
                SDK->>Agent: 触发进程内回调 (挂起 stallTimeout 看门狗)
                Agent-->>Web: 弹出 DSH 原生审批卡片 / 选择题卡片
                User->>Web: 点击 Approve / 修订意见 / 选择答案
                Web->>Agent: 回传用户决策 (Approve 时写 plan/mode=false)
                Agent->>SDK: 返回工具结果给模型继续执行
            end
        end

        Cloud-->>SDK: 本轮结束 (usage + terminal status)
        Agent->>Log: commitSegment() 落库最终 assistant/message
        Agent-->>GW: AssistantStreamAttempt.settle() 发 end(committed, seq)
        Agent->>Log: 写 step/end、turn/end (刷盘 .v4.jsonl.zstd)
        GW-->>Web: 推送 end 帧与最新投影，状态回到 idle
        Web-->>User: 临时流式气泡无缝切换为持久化消息终态
    end
```

---

## 六、关键链路拆解（按代码模块逐段说明）

### 阶段 1：前端输入与分流（Browser）
- 用户在输入框提交内容。
- **命令分支**：若以 `/` 开头（例如 `/fast on`、`/plan`），由 `remote.commands.execute` 直接交由 Host 命令系统执行并落盘 `command/run` + `command/done`，实时驱动前端 `cursorFast`、`plan` 等 Projection 更新，不会触发模型调用。
- **消息分支**：普通对话（含图片/文件附件）先上传/登记附件引用，再通过 Typert WebSocket RPC 发给 Host。

### 阶段 2：网关与 Inbox 排队（[SessionController](packages/api/session-controller/src/index.ts) -> [agent.ts](packages/core/agent-loop-cursor/src/agent.ts)）
- `SessionController` 定位当前会话对应的 `CursorLoopAgent`，将消息压入 `agent.inbox`。
- `CursorLoopAgent` 从 `idle` 切入 `running`，写入 `turn/start`、`step/start`，运行 `agent/pre-step` 钩子（例如 `dsh-plan-mode` 会在此刻把用户排队的模式切换提交为 `plan/mode` 事件）。
- 把用户消息写入 `user/message` 并记录 `request/header`；若有图片附件，通过 `attachments.readImage()` 读取字节并编码为 Base64。

### 阶段 3：模型参数与模式组装（[model-catalog.ts](packages/core/agent-loop-cursor/src/model-catalog.ts) & [fast-mode.ts](packages/core/agent-loop-cursor/src/fast-mode.ts) & [plan-mode.ts](packages/core/agent-loop-cursor/src/plan-mode.ts)）
- 读取 `modelSelection`（模型 ID + 思考强度）、`fastState`（默认 `false`）、`planState`（默认 `false`）。
- 若当前模型尚未在静态表命中 `supportsFast`，先触发一次 `llm.resolveModelInfo()` 确保动态目录已就绪。
- `resolveModelSelection()` 结合 Cursor 目录的 `variants` 计算最终参数数组（例如 `[{ id: 'context', value: '256k' }, { id: 'reasoning_effort', value: 'medium' }, { id: 'fast', value: 'false' }]`）。
- 若处于 Plan 模式且为本地运行时，设置 `mode: 'plan'`，在 prompt 前置 `PLAN_MODE_PROMPT_HINT`，并构造进程内 `customTools`（`exit_plan_mode`、`ask_user_question`）。

### 阶段 4：获取 Cursor Agent 句柄（[session-binding.ts](packages/core/agent-loop-cursor/src/session-binding.ts)）
- 同一进程内直接复用 `activeBinding`；跨重启或首次对话时查询持久化映射表 `dshSessionId <-> cursorAgentId`。
- 有绑定就调 `Agent.resume()`，无绑定或远端已失效就调 `Agent.create()` 并按需生成不超过 `8000` 字符的 `bootstrapPrefix` 回填历史上下文。

### 阶段 5：`@cursor/sdk` 执行与流式转发（[cursor-client.ts](packages/core/agent-loop-cursor/src/cursor-client.ts)）
- 调用 `agent.send(prompt, sendOptions)` 启动一次 `Run`，外层包裹 `withStallTimeout` 看门狗（默认 10 分钟无事件超时；等待用户点 Plan/提问卡片时自动顺延不误杀）。
- `@cursor/sdk` 内部通过 ConnectRPC 双向流与 Cursor 服务端交互，**并在本机 `cwd` 直接执行所有内置工具**（读写文件、搜索、Shell、MCP），同时把整个过程以 `SDKMessage` 流式抛出。
- `toRawEvents()` 负责把 SDK 原始事件归一化为稳定的 `CursorRawEvent`，并解包 `mcp` 封包与归一化 Cursor 内置的 `createPlan` 调用。

### 阶段 6：双通道输出——「实时快通道」与「账本稳通道」（[event-mapper.ts](packages/core/agent-loop-cursor/src/event-mapper.ts) & [assistant-stream.ts](packages/core/agent-loop-cursor/src/assistant-stream.ts)）
这一步是 DSH 架构最精妙的设计——**展示与持久化解耦**：
1. **快通道（瞬态帧，追求零延迟）**：
   - 收到 `thinking` / `text` 增量后，`AssistantStreamAttempt.push()` 立即发射 `agent/assistant-stream`（`start` -> 多个带单调递增 `revision` 的 `chunk`），经 WebSocket 推送到浏览器实时打字机渲染。
2. **稳通道（V4 持久化账本，保证崩溃可恢复）**：
   - 只要遇到 `tool-start`，`CursorEventMapper` 会先执行 `beforeToolCall()`，把前一段包含 `tool_use` 的 `assistant/message` 落盘定稿，再写 `tool/call`；
   - 工具结束后写 `tool/result`，并在无并发挂起工具时标记 `stepNeedsAdvance = true`，下一段模型输出前自动写 `step/end` -> `step/start`，严格维持 V4 协议不变量；
   - 所有事件经 `session-persistence-jsonl` 压缩写入 `~/.dsh/sessions/.../session.v4.jsonl.zstd`。

### 阶段 7：终态收敛与前端无缝切换
- `run.stream()` 结束，若还有未提交文本段则 `commitSegment()` 落库最终 `assistant/message`，`AssistantStreamAttempt.settle()` 发出 `end (committed, seq)` 帧。
- 若模型在 Plan 模式下调用了 Cursor 内置 `createPlan` 而未走 `exit_plan_mode`，`agent.ts` 在此触发兜底审批流。
- 最后写入 `step/end` 与 `turn/end`，Agent 回到 `idle`。前端收到 `committed` 帧后将临时流式视图替换为已落盘的正式消息节点，完整链路闭环。

---

## 七、给你的架构使用建议

1. **什么时候更适合直接用 Cursor IDE？**
   - 需要频繁手动敲代码 + Tab 补全、盯 LSP 红色报错、在文件里划选区做局部微调、需要逐 hunk Inline Diff 审批时。
2. **什么时候更适合用你这套 DSH + `@cursor/sdk`？**
   - 以「自然语言派发任务 -> Plan 评审 -> 自主执行 -> 验收」为主的 Agent 工作流；
   - 需要同时管理多个会话/工作区、希望拥有自定义 UI 开关（如默认关 Fast）、需要透明可审计的 V4 会话日志、或未来准备接入自动化脚本 / 远程浏览器 / IM 入口时。
3. **当前架构最值得持续关注的 2 个边界点**：
   - **长会话重建保真度**：`bootstrapHistoryMaxChars` 当前为 `8000` 字符，如果某个长对话的 Cursor 端 `cursorAgentId` 过期触发重建，模型只能看到最近 8000 字的纯文本摘要；
   - **本地静默执行边界**：`autoReview: false` 意味着内置工具执行前不会弹窗拦阻，重要仓库建议保持勤用 `git` / Plan 模式先行确认方案再执行。
