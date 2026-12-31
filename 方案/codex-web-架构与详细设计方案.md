# `codex-web` 架构与详细设计方案

本文档定义在 `deepseek-harness`（`v0.3.0-rc.2`）源码 Monorepo 中，遵循 DSH **「Everything is a plugin」** 架构、**不修改上游核心内核代码**，基于官方 **`codex app-server --stdio` 双向 JSON-RPC 2.0 协议** 构建 `codex-web` 的完整技术方案与分阶段实施计划。

> 本文档中所有协议字段、事件名与 DSH 内部接口均已对照本机 `codex-cli 0.179.0`（`codex app-server generate-ts --experimental`）与当前仓库实际源码核实。

---

## 1. 目标与已确认决策

### 1.1 已确认的产品决策

| 决策项 | 确认结论 |
| :--- | :--- |
| **第一批交付范围** | **一步到位核心完整版**：常驻 `app-server` + 动态模型/思考强度 + 原生图片输入 + DSH 原生工具卡片对齐 + Plan Mode 双向桥接 + `requestUserInput`/审批交互桥接 + 异常重试与 `thread/compact` 自动压缩恢复 |
| **默认权限策略** | **`approve-for-me`**（Codex 自动评审 + `workspace-write` 沙箱），同时配置项支持无改代码切换到 `on-request`（Web 交互弹窗审批）、`never`、`dangerously-bypass-approvals-and-sandbox` |
| **推进方式** | 先完成本设计方案评审，确认后再按 Stage 1 → Stage 6 顺序编码与验收 |

### 1.2 本机运行环境实测前提

- **本地 CLI**：`codex-cli 0.179.0`（`/Users/ranlongyu/.local/bin/codex`）
- **认证状态**：已通过 ChatGPT 账号登录（`codex login status` → `Logged in using ChatGPT`）
- **本地默认配置**（`~/.codex/config.toml`）：`model = "gpt-6.3-astra"`、`model_reasoning_effort = "ultra"`
- **协议能力核实**：在 `initialize` 握手中携带 `capabilities: { experimentalApi: true }` 时，可完整解锁：
  - `TurnStartParams.collaborationMode`（`{ mode: 'plan' | 'default', settings: { model, reasoning_effort, developer_instructions } }`）
  - `ThreadStartParams.dynamicTools` 与反向请求 `item/tool/call`
  - `item/plan/delta` 与 `{ type: 'plan', id, text }` 线程项
  - `ServerRequest: item/tool/requestUserInput`
  - `turn/steer`、`turn/interrupt`、`thread/compact/start`、`model/list`

---

## 2. 总体架构与技术选型

### 2.1 为什么选 `codex app-server --stdio`

| 对比维度 | `codex exec --json` / `@openai/codex-sdk` | ACP（Agent Client Protocol） | **`codex app-server --stdio`（本方案）** |
| :--- | :--- | :--- | :--- |
| 进程模型 | 每轮冷启动子进程 | 通常每轮或每会话子进程 | **Host 级单进程常驻，按 `threadId` 多路复用并发会话** |
| 双向交互 | 无（单向 stdout 流） | 通用最小交集 | **原生反向 RPC（审批、`requestUserInput`、`dynamicToolCall`）** |
| 轮次控制 | 只能杀进程 | 仅通用 cancel | **`turn/interrupt` 优雅中断 + `turn/steer` 运行中插话** |
| 上下文管理 | 无原位压缩接口 | 协议未统一定义 | **原生 `thread/compact/start` + `thread/resume` + `thread/fork`** |
| 模型/能力发现 | 无动态接口 | 有限元数据 | **原生 `model/list`（含 `supportedReasoningEfforts`、`inputModalities`、`serviceTiers`）** |
| 仓库基础设施 | 需新写解析 | 需套一层 ACP 适配 | **直接复用 `@deepseek-ai/dsh-sdk-protocol` 的 `JsonRpcLineTransport` 与 `subagent-codex` 协议经验** |

### 2.2 端到端进程拓扑与三类消息流

```text
┌────────────────────────────────────────────────────────────────────────┐
│                        Browser (DSH Web UI)                            │
│  对话流 / TerminalBlock / DiffBlock / Plan 芯片与侧边栏 / 提问审批卡片    │
└───────────────────────────────────▲────────────────────────────────────┘
                                    │ WebSocket (Typert RPC + Session Events)
┌───────────────────────────────────▼────────────────────────────────────┐
│                    DSH Host (Node.js + Cordis)                         │
│                                                                        │
│  Session Store (SQLite) ◄── 镜像落盘 text / reasoning / tool / usage    │
│           ▲                                                            │
│  CodexLoopAgent (按 dshSessionId 隔离，持有 inbox / model / plan 投影)   │
│           ▲                                                            │
│  CodexAppServerClient (Host 级常驻单例，按 threadId 多路复用路由)         │
│           ▲                                                            │
│  JsonRpcLineTransport (@deepseek-ai/dsh-sdk-protocol)                  │
└───────────▲──────────────────────────────────────────────┬─────────────┘
            │ stdout (JSON-RPC Response / Notification /   │ stdin (JSON-RPC Request /
            │         ServerRequest)                       │        ServerRequest Response)
┌───────────┴──────────────────────────────────────────────▼─────────────┐
│             常驻子进程：codex app-server --stdio (Rust 二进制)           │
│                                                                        │
│  • 持久 Thread 存储 (~/.codex)     • OpenAI Responses API & Auth        │
│  • 命令沙箱 (Seatbelt / Landlock)  • 文件补丁 (apply_patch)             │
│  • MCP Client & Skills 加载        • 原生 Plan / Compact / RateLimits   │
└────────────────────────────────────────────────────────────────────────┘
```

通信层在同一个 stdio 管道上运行三条 JSON-RPC 2.0 消息流：
1. **`ClientRequest`（DSH → Codex，带 `id`）**：`initialize`、`thread/start`、`thread/resume`、`thread/compact/start`、`turn/start`、`turn/steer`、`turn/interrupt`、`model/list`、`account/read`。
2. **`ServerNotification`（Codex → DSH，无 `id`）**：`item/started`、`item/agentMessage/delta`、`item/reasoning/summaryTextDelta`、`item/reasoning/textDelta`、`item/plan/delta`、`item/commandExecution/outputDelta`、`item/fileChange/outputDelta`、`item/completed`、`thread/tokenUsage/updated`、`thread/compacted`、`turn/completed`。
3. **`ServerRequest`（Codex → DSH，带 `id`，反向阻塞回调）**：`item/tool/requestUserInput`、`item/commandExecution/requestApproval`、`item/fileChange/requestApproval`、`item/permissions/requestApproval`、`mcpServer/elicitation/request`。

### 2.3 与仓库既有包的关系边界

- **零侵入上游核心**：不改动 `packages/core/agent-loop`、`packages/core/agent`、`packages/core/session`、`packages/client/ui-tool`、`packages/client/ui-plan` 的既有业务代码。
- **不耦合 `subagent-codex`**：`packages/subagent/subagent-codex` 定位是一次性无状态子代理（固定旧版内置 `@openai/codex@0.153.4`、`ephemeral: true`、无条件拒绝所有 `ServerRequest`）；`agent-loop-codex` 定位是长驻全功能主循环，二者各自独立，仅共同复用 `@deepseek-ai/dsh-sdk-protocol` 的 `JsonRpcLineTransport`。
- **二进制解析策略**：默认通过配置项 `command: 'codex'` 解析系统 `PATH`（直接用本机 `0.179.0` 并继承 `~/.codex` 登录态与 MCP/Skills 配置）；`command` 可在 `cordis.yml` 覆盖为任意绝对路径，并可配置 `extraArgs` 透传 `-c key=value` 或 `--profile`。

---

## 3. 新增包布局与依赖分层

沿用 `cursor-web` / `comagic-web` 的 3 包 + 4 层 Profile 叠加模式：

```text
PROFILE_TEMPLATES['codex-web'] = [
  '@deepseek-ai/dsh-base',
  '@deepseek-ai/dsh-web-app',
  '@deepseek-ai/dsh-codex-base',
  '@deepseek-ai/dsh-codex-web',
]
```

| 包路径 | 包名 | 职责 |
| :--- | :--- | :--- |
| `packages/core/agent-loop-codex` | `@deepseek-ai/dsh-agent-loop-codex` | 核心 AgentLoop 驱动、常驻 `app-server` 客户端、事件/工具卡片映射、会话绑定、交互与 Plan 桥接、动态模型目录、故障重试与自动压缩 |
| `packages/bundle/codex-base` | `@deepseek-ai/dsh-codex-base` | 禁用默认 `agent-loop` 及 DeepSeek 专属插件，挂载 `llm-codex-catalog` 与 `agent-loop-codex` |
| `packages/bundle/codex-web` | `@deepseek-ai/dsh-codex-web` | 禁用 DeepSeek 账号/导入 UI 与原生 Preset，配置 `agent-preset-registry.default = codex`，提供 `presets/codex.patch.yml`（Skills + Plan Mode）与 `network-proxy` |

---

## 4. `@deepseek-ai/dsh-agent-loop-codex` 逐文件详细设计

### 4.1 目录结构

```text
packages/core/agent-loop-codex/
├── package.json
├── tsconfig.json
├── README.md / README.zh.md / README.i18n.yaml
├── locale/{en,zh,ja,de,es,fr,pt,ru}.json
├── src/
│   ├── index.ts                # Cordis 插件入口与 CodexAgentLoop 工厂（FactoryOwnership）
│   ├── config.ts               # Schemastery 配置定义与显式 resolveCodexConfig()
│   ├── codex-client.ts         # 常驻 CodexAppServerClient、多路复用路由与可替换测试 seam
│   ├── session-binding.ts      # dshSessionId ↔ codexThreadId 持久化与断线自愈摘要
│   ├── event-mapper.ts         # ServerNotification → StreamChunk + 原生工具卡片镜像
│   ├── interaction-bridge.ts   # ServerRequest（提问/审批）→ ctx.userQuestions 双向桥接
│   ├── plan-mode.ts            # plan/mode 投影 ↔ collaborationMode: plan + askPlanReview
│   ├── model-catalog.ts        # 虚拟 provider `codex-app-server`（model/list 动态发现）
│   ├── recovery.ts             # codexErrorInfo 分类、瞬断重试与 thread/compact 自动恢复
│   ├── inbox.ts                # Session inbox 投影与队列消费
│   ├── assistant-stream.ts     # DSH assistant-stream 帧发射器
│   └── agent.ts                # CodexLoopAgent 主循环状态机
└── tests/
    ├── event-mapper.spec.ts
    ├── codex-client.spec.ts
    ├── session-binding.spec.ts
    ├── interaction-bridge.spec.ts
    ├── plan-mode.spec.ts
    ├── model-catalog.spec.ts
    ├── recovery.spec.ts
    └── agent-loop-codex.spec.ts
```

### 4.2 `src/config.ts` — 全配置化 Schema

严格遵守 DSH「No hardcoded tunables in plugins」原则，所有可调参数全部进入 `Config` 并通过 `resolveCodexConfig()` 显式归一化：

| 配置项 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `provider` | `string` | `'codex-app-server'` | 注册在 `ctx.llm` 上的虚拟 provider 标识 |
| `command` | `string` | `'codex'` | Codex CLI 可执行文件名或绝对路径 |
| `extraArgs` | `string[]` | `[]` | 启动 `app-server` 时的附加 CLI 参数（如 `-c ...`） |
| `defaultModel` | `string` | `'gpt-6.3-astra'` | Session 未显式选模型时的回退模型（若远端目录标明 `isDefault: true` 则目录优先推荐） |
| `defaultReasoningEffort` | `string` | `'high'` | 未选择思考强度时的默认档位（支持 `minimal` / `low` / `medium` / `high` / `xhigh` / `ultra`） |
| `reasoningSummary` | `'auto' \| 'concise' \| 'detailed' \| 'none'` | `'auto'` | 传给 `turn/start.summary` 控制思考摘要流 |
| `permissionMode` | `'approve-for-me' \| 'on-request' \| 'never' \| 'dangerously-bypass-approvals-and-sandbox'` | `'approve-for-me'` | 默认权限与审批策略 |
| `sandbox` | `'read-only' \| 'workspace-write' \| 'danger-full-access'` | `'workspace-write'` | 显式沙箱模式（在 `on-request` / `never` 下生效） |
| `serviceTier` | `string \| undefined` | `undefined` | 可选全局默认速度档位（省略时沿用 Codex 账号默认） |
| `cwd` | `string \| undefined` | `undefined` | 覆盖工作目录；省略时优先取 Session header 的 cwd |
| `enableTurnSteer` | `boolean` | `true` | 运行中收到排队用户输入时，是否通过 `turn/steer` 直接注入当前 turn |
| `stallTimeoutMs` | `number` | `600_000` | 单轮无任何事件到达的看门狗超时（`0` 表示关闭） |
| `disposeGraceMs` | `number` | `3_000` | 停止常驻 `app-server` 子进程的优雅退出宽限 |
| `bootstrapHistoryMaxChars` | `number` | `8_000` | Codex thread 丢失重建时，从 DSH Session 重放的历史字符上限 |
| `bindingFallbackPath` | `string \| undefined` | `undefined` | 无 `storageDomain` 时的原子 JSON 绑定文件路径 |
| `recovery.maxTransientRetries` | `number` | `1` | 瞬断/过载错误单轮自动重试次数 |
| `recovery.maxCompactRecoveries` | `number` | `1` | 触发 `contextWindowExceeded` 时自动 `thread/compact/start` 恢复次数 |
| `recovery.retryBaseDelayMs` | `number` | `1_500` | 瞬断重试基础退避毫秒数 |
| `promptImageTarget` | `{ maxDimension, maxBytes, targetBytes }` | `{ 1024, 256000, 150000 }` | 将用户上传图片投影到临时本地文件给 `localImage` 时的压缩预算 |

权限策略到 `thread/start` / `turn/start` 协议字段的确定性映射：

| `permissionMode` | `approvalPolicy` | `approvalsReviewer` | `sandbox` | 收到 `ServerRequest` 审批时 |
| :--- | :--- | :--- | :--- | :--- |
| `approve-for-me`（默认） | `'on-request'` | `'auto_review'` | `'workspace-write'` | 由 Codex 自动评审；若仍下发到客户端则桥接 `ctx.userQuestions` 弹窗兜底 |
| `on-request` | `'on-request'` | `'user'` | 配置的 `sandbox`（默认 `workspace-write`） | 全部桥接 `ctx.userQuestions` 弹 Web 审批卡 |
| `never` | `'never'` | — | 配置的 `sandbox`（默认 `workspace-write`） | 不应触发；若意外收到则 `decline` 并记录诊断 |
| `dangerously-bypass-approvals-and-sandbox` | `'never'` | — | `'danger-full-access'` | 同上 |

### 4.3 `src/codex-client.ts` — 常驻多路复用 `CodexAppServerClient`

#### 设计要点
1. **懒启动 + 单例复用**：
   - `ensureConnected(signal)` 使用共享的 `inFlightConnect` Promise 防止并发会话重复拉起多个进程；
   - 启动参数：`[command, ...extraArgs, 'app-server', '--stdio']`，通过 `ctx.subprocess.spawn(...)` 纳入 DSH 受管进程生命周期；
   - 握手请求：
     ```ts
     await transport.request('initialize', {
       clientInfo: { name: 'deepseek-harness', title: 'DeepSeek Harness', version },
       capabilities: { experimentalApi: true, requestAttestation: false },
     }, signal)
     transport.notify('initialized')
     ```
2. **按 `threadId` 多路复用分发**：
   - 维护 `loadedThreads: Set<string>` 记录当前常驻进程内存里已经 `start` 或 `resume` 过的线程，避免每轮重复发 `thread/resume`；
   - 维护 `threadHandlers: Map<string, ThreadDispatchTarget>`：
     - `onNotification(method, params)` 提取 `params.threadId` 精准投递给对应活跃 turn；
     - `onRequest(method, params)` 提取 `params.threadId` 交给对应会话的 `interaction-bridge` 异步返回 JSON-RPC Response；若找不到活跃会话则按安全默认策略（`decline` / 空答复）立即回复，绝不让 `app-server` 死锁。
3. **进程异常自愈**：
   - 监听 `child.done` 与 `stdout.end`：一旦常驻进程异常退出，立刻清空 `loadedThreads`、向所有正在等待的 `threadHandlers` 广播 `TRANSPORT` 错误；
   - 下一次请求到来时自动重新拉起新的 `app-server` 进程，并凭持久化的 `codexThreadId` 调用 `thread/resume` 无缝续接历史上下文。
4. **测试可替换 Seam**：
   - 声明 `CODEX_APP_SERVER_BACKEND_KEY = 'codexAppServerBackend'` 和 `CODEX_MODEL_DISCOVERY_KEY = 'codexModelDiscovery'`，所有单元测试完全通过内存 mock backend 驱动，不依赖外网和真实账号。

### 4.4 `src/session-binding.ts` — 会话绑定与自愈

- 持久化结构：`{ dshSessionId, codexThreadId, modelId, cwd, createdAt, updatedAt }`。
- 存储优先级：优先 `ctx.get('storageDomain')`（domain `'codex_agent_sessions'`，表 `'bindings'`），缺失时降级到 `FileBindingStore`（支持 `withFileLock` + `writeFileAtomic`）。
- 并发串行化：对同一 `dshSessionId` 加按 key 串行队列，避免并发首轮建出两个 Codex thread。
- 线程丢失自愈：调用 `thread/resume` 时若 Codex 返回 thread-not-found 类错误，删除失效绑定 → 调用 `thread/start` 创建新 thread → 用 `buildBootstrapPrefix(session, bootstrapHistoryMaxChars)` 注入最近 DSH 对话摘要作为首条上下文前缀。

### 4.5 `src/event-mapper.ts` — 流式事件与 DSH 原生工具卡片对齐（核心体验亮点）

为了在不修改 `packages/client/ui-tool` 的前提下让 Web 端直接呈现出 **原生的终端卡片（`TerminalBlock`）和代码差异卡片（`DiffBlock`）**，`event-mapper` 精确对齐 `ui-tool` 现有识别协议：

#### A. 文本、思考、Plan 与 Token 用量映射

| Codex 通知 | 映射行为 |
| :--- | :--- |
| `item/agentMessage/delta` | `appendText('text', params.delta)` → `text-delta` |
| `item/reasoning/summaryTextDelta` | `appendText('reasoning', params.delta)` → `reasoning-delta`（若该 `itemId` 已输出 summary，则忽略同 `itemId` 的 raw `textDelta` 防重复） |
| `item/reasoning/textDelta` | 仅在该 `itemId` 未收到 summary delta 时输出为 `reasoning-delta` |
| `item/plan/delta` | 累积到当前 turn 的 `planDraft`（不混入普通聊天正文；用于 Plan Mode 最终提交） |
| `item/completed`（`item.type === 'agentMessage'`） | 若未收到过增量 delta（如一次性回放），补发完整 `item.text` |
| `item/completed`（`item.type === 'plan'`） | 记录最终 `planText = item.text`，供 `plan-mode.ts` 触发 `exit_plan_mode` 与 `askPlanReview` |
| `thread/tokenUsage/updated` | 读取 `params.tokenUsage.last`（本步单次请求用量，避免把累计 `total` 重复累加进 DSH 计费器）：`inputTokens = last.inputTokens`、`outputTokens = last.outputTokens`、`cacheReadTokens = last.cachedInputTokens`、`cacheWriteTokens = last.cacheWriteInputTokens`、`reasoningTokens = last.reasoningOutputTokens`、`totalTokens = last.totalTokens` |
| `turn/completed` | `completed` → `succeed()`；`interrupted` → `abort()`；`failed` → 经 `recovery.ts` 分类后 `fail()` |

#### B. 工具卡片原生对齐表

| Codex `ThreadItem.type` | 镜像为 DSH 工具名 | `tool/call` 参数构造 | `tool/result` 输出与 `meta` | Web UI 渲染效果 |
| :--- | :--- | :--- | :--- | :--- |
| `commandExecution` | **`bash`** | `{ command, description, workdir: cwd }`（`description` 从 `commandActions` 提炼如 `Read src/foo.ts` 或 `Run shell command`，确保非空以命中标准前景终端卡） | 文本：`aggregatedOutput` + 若 `exitCode !== 0 && exitCode !== null` 追加 `\n[exit code: ${exitCode}]`；`meta: { cwd }`；非零退出码保持 `isError: false`（由退出码徽章表达失败），仅协议异常/拒绝设 `isError: true` | **原生 `TerminalBlock` 卡片**（带 cwd、输出折叠、一键复制、红色退出码徽章） |
| `fileChange` | **`edit`**（单文件新建用 **`write`**） | `{ file_path: firstPath, changes: changes.map(c => ({ path: c.path, kind: c.kind })) }` | 文本：各文件变更摘要；`meta: { diffs: parseUnifiedDiffs(changes) }`（每项 `{ path, oldText, newText }`） | **原生 `DiffBlock` 卡片**（带逐行红绿高亮与多文件补丁展示） |
| `mcpToolCall` | `mcp__${server}__${tool}` | `arguments`（脱敏后 JSON） | `result` 或 `error`，经 `sanitizeToolResultForLog()` 剔除超大 base64 / Buffer（超过 4KB 替换为长度摘要） | 清晰折叠卡片 + 防止截图撑爆 SQLite 日志 |
| `webSearch` | `web_search` | `{ queries: [...] }` | 摘要结果文本（如有结构化来源同时写 `meta`） | 命中或优雅降级展示搜索记录 |
| `imageView` | `read_image` | `{ file_path: item.path }` | `Viewed image: ${item.path}` | 图片读取记录 |
| `collabAgentToolCall` | `subagent_${item.tool}` | `{ prompt, model, reasoningEffort, receiverThreadIds }` | 子代理状态与结果摘要 | 多代理协作轨迹可见 |
| `dynamicToolCall` | `item.tool` | `item.arguments` | `item.contentItems` 扁平化文本 | 宿主动态工具记录 |
| `contextCompaction` | 不写假工具；通过诊断/系统事件记录 | — | 通知 UI 或记录压缩发生 | 避免污染工具树 |

> **顺序一致性保证**：每当任何新工具项触发 `startTool()`，先调用 `closeBlock()` + `sink.beforeToolCall()`，把工具调用之前的思考/正文落盘为一个独立的中间 Assistant 消息，保证 Web 界面上“思考 → 说明 → 工具卡 → 继续思考 → 最终回答”严格按时间顺序交错排列，不堆在末尾。

### 4.6 `src/interaction-bridge.ts` — 双向审批与用户提问桥接

处理 `CodexAppServerClient` 路由过来的 `ServerRequest`：

1. **`item/tool/requestUserInput`**（`ToolRequestUserInputParams` → `ToolRequestUserInputResponse`）：
   - 先把问题列表镜像成一条 `ask_user_question` 工具调用（进入 DSH 聊天记录）；
   - 将每个 `ToolRequestUserInputQuestion` 转换为 DSH `AskUserQuestionItem`（保留 `id`、`header`、`question`、`options`）；
   - 调用 `ctx.userQuestions.ask({ questions, agent, signal })` 等待用户在 Web 端提交；
   - 将 DSH 的 `AskUserQuestionAnswer` 转换回 `{ answers: Record<questionId, { answers: string[] }> }` 回复给 Codex，同时落盘 `ask_user_question` 的 `tool/result`；
   - 若用户取消或通道不可用，返回空 `answers: {}` 并在 `tool/result` 记录取消状态，不让进程挂死。

2. **`item/commandExecution/requestApproval` / `item/fileChange/requestApproval` / `item/permissions/requestApproval`**：
   - 仅当 Codex 将审批下发到客户端时触发（如 `permissionMode: 'on-request'`，或 `approve-for-me` 模式下遇到需要人工升级确认的操作）；
   - 通过 `ctx.userQuestions.ask(...)` 构造单题审批卡片：
     - `header`: `'Command approval'` / `'File change approval'` / `'Permission approval'`
     - `question`: 展示待执行命令 / 目录 / 原因（`reason`）
     - `options`: 根据 `availableDecisions` 动态映射为 `Allow once`（`accept`）、`Allow for session`（`acceptForSession`）、`Decline`（`decline`）、`Cancel turn`（`cancel`）；
   - 用户选择后将对应 `decision` 通过 JSON-RPC Response 原路返给 Codex。
   - 若 `userQuestions` 通道不可用（如 headless 或连接断开），安全回退为 `decline`（或 `cancel`）并记录诊断信息。

### 4.7 `src/plan-mode.ts` — Plan Mode 双向桥接

直接复刻 [agent-loop-cursor/src/plan-mode.ts](file:///Users/ranlongyu/Code/agent/cursor-dsh-agent/packages/core/agent-loop-cursor/src/plan-mode.ts) 的 DSH 侧闭环，并结合 Codex 原生 `collaborationMode`：

1. **状态投影**：注册只读 `codexPlanStateProjectionDefinition`（折叠 `plan/mode` 事件得到 `{ active: boolean }`），无论 `@deepseek-ai/dsh-plan-mode` 挂载在根级还是 Preset 隔离域都能准确读取。
2. **发送阶段（进入/退出 Plan）**：
   - 当 `planState().active === true` 时，`turn/start` 携带：
     ```ts
     collaborationMode: {
       mode: 'plan',
       settings: {
         model: resolvedModelId,
         reasoning_effort: resolvedEffort ?? null,
         developer_instructions: null, // 使用 Codex 内置 Plan 指令
       },
     }
     ```
   - 当 `planState().active === false` 时，若上一轮是 Plan 模式，显式传 `collaborationMode: { mode: 'default', settings: { model, reasoning_effort, developer_instructions: null } }` 切回正常模式。
3. **计划产出与审批闭环**：
   - 当本轮在 Plan Mode 下完成且采集到 `planText`（来自 `{ type: 'plan', text }` 或 `item/plan/delta` 汇总）：
     1. 经 `normalizePlanMarkdown(planText)` 保证以 `# ` 一级标题开头（满足 `ui-plan` 预览面板要求）；
     2. 合成一条 `exit_plan_mode` 工具调用（`args: { plan }`）写入 Session log，触发右侧边栏实时 Plan 预览；
     3. 调用 `askPlanReview(...)` 弹出 Web 端「Approve / Keep planning」审查卡片；
     4. 若用户点击 **Approve**：写入 `plan/mode { active: false }`、落盘 `exit_plan_mode` 成功结果，并自动向 inbox 排入 `createPlanApprovedNotice()` 立即在下一步以 `default` 模式开始执行；
     5. 若用户点击 **Keep planning**（可带反馈）：保持 `plan/mode` 为 `true`，落盘 `exit_plan_mode` 修订结果，并排入 `createPlanRevisionNotice(feedback)` 继续修改计划。

### 4.8 `src/model-catalog.ts` — 虚拟 `codex-app-server` 模型目录

- 独立导出子插件：`@deepseek-ai/dsh-agent-loop-codex/model-catalog`（`name = 'llm-codex-catalog'`、`inject = ['llm']`）。
- 动态发现：通过共享或懒连的 `codex app-server` 调用 `model/list`（支持 `nextCursor` 分页拉全），过滤 `hidden === true`：
  - `id`: `model.model`（或 `model.id`）
  - `name`: `model.displayName`
  - `description`: `model.description`
  - `inputModalities`: 映射 `model.inputModalities`（默认 `['text', 'image']`，让 Web 端开放图片粘贴/上传按钮！）
  - `reasoning`: 映射 `model.supportedReasoningEfforts` 与 `model.defaultReasoningEffort`（补全 `ultra` → `'Ultra'`、`xhigh` → `'Extra High'` 等可读标签），直接驱动 Web 端思考强度下拉选择器！
  - `contextWindow`: 从模型元数据或配置兜底值读取（默认 `200_000`；当后续 `thread/tokenUsage/updated` 返回真实 `modelContextWindow` 时可动态刷新缓存）。
- `stream()` 显式抛 `LlmError('... driven by dsh-agent-loop-codex ...', 'UNSUPPORTED_OPTION')`，阻断任何误走裸 LLM 的路径。

### 4.9 `src/recovery.ts` — 错误分类、重试与原位上下文压缩

基于 [subagent-codex/src/wire.ts](file:///Users/ranlongyu/Code/agent/cursor-dsh-agent/packages/subagent/subagent-codex/src/wire.ts) 已核实的 `codexErrorInfo` 枚举做完整分类：

| `codexErrorInfo` | DSH `LlmFailure.code` | 恢复策略 |
| :--- | :--- | :--- |
| `contextWindowExceeded` | `CONTEXT_WINDOW_EXCEEDED` | **自动原位压缩**：若未超过 `maxCompactRecoveries`，调用 `thread/compact/start({ threadId })`，等待 `thread/compacted`（或完成信号）后重跑当前轮次，并写一条可观察提示 |
| `serverOverloaded` / `internalServerError` | `SERVER` | 若未超过 `maxTransientRetries` 且尚未向用户输出部分结果，指数退避后自动重试 |
| `httpConnectionFailed` / `responseStreamConnectionFailed` / `responseStreamDisconnected` / `responseTooManyFailedAttempts` | `TRANSPORT` | 同上，按 `maxTransientRetries` 退避重试 |
| `unauthorized` | `AUTH` | 不重试，提示检查 `codex login` 或凭据状态 |
| `usageLimitExceeded` / `sessionBudgetExceeded` | `RATE_LIMIT` | 不重试，直接结构化展示额度限制信息 |
| `sandboxError` / `cyberPolicy` / `misalignmentPolicyViolation` | `CONTENT_REFUSED` / `ACCESS_DENIED` | 不重试，明确返回沙箱或策略拒绝原因 |
| `activeTurnNotSteerable` | `INVALID_REQUEST` | 降级把该条消息保留在 DSH inbox，等当前 turn 结束后自动开启下一 turn |

### 4.10 `src/agent.ts` — 多模态输入、优雅取消与 `turn/steer`

- **多模态 `UserInput` 构建**：
  - `text` 块 → `{ type: 'text', text, text_elements: [] }`
  - `image` 块 → 从 `AttachmentStore` 读取并按 `promptImageTarget` 压缩后写入会话临时目录文件（turn 结束后安全清理或复用持久化附件路径），传入 `{ type: 'localImage', path }`
  - `file` 块 → `fileHandleText(block.attachment, hostPath)` 拼入 `text`
- **取消（`cancel()`）**：
  - 优先对活跃 `threadId` + `turnId` 发送 `turn/interrupt`；等待 `turn/completed(status: 'interrupted')`（附带短超时兜底，超时后本地 settle abort，绝不卡死 UI 停止按钮）。
- **中途插话（`turn/steer`）**：
  - 当 `enableTurnSteer === true` 且 agent 处于 `running` 态、且用户通过 Web 端发出新消息时，若已拿到 `activeTurnId`，调用 `turn/steer({ threadId, expectedTurnId: activeTurnId, input })` 实时注入；若返回 `activeTurnNotSteerable` 则无缝回退到原有 inbox 排队机制，等当前 turn 结束后自动执行。

---

## 5. Bundle 装配与 Monorepo 注册清单

### 5.1 `packages/bundle/codex-base/cordis.patch.yml`

与 [comagic-base/cordis.patch.yml](file:///Users/ranlongyu/Code/agent/cursor-dsh-agent/packages/bundle/comagic-base/cordis.patch.yml) 对齐，禁用所有 DeepSeek 裸 LLM 与账号行，替换为 Codex 目录与循环：

```yaml
- id: agent-loop
  disabled: true
- id: cli-account
  disabled: true
- id: deepseek-account
  disabled: true
- id: deepseek-auth
  disabled: true
- id: deepseek-llm-api-extensions
  disabled: true
- id: llm-deepseek
  disabled: true
- id: llm-deepseek-account
  disabled: true
- id: llm-pi-ai
  disabled: true
- id: llm-retry
  disabled: true
- id: plugin-package-inventory-deepseek
  disabled: true
- id: session-log-deepseek
  disabled: true
- id: session-telemetry-otel
  disabled: true
- id: session-title-llm
  disabled: true
- id: compaction-basic
  disabled: true
- id: command-compact
  disabled: true
- id: web-search-deepseek
  disabled: true
- id: web-deepseek-api
  disabled: true

- id: agent-default-model
  config:
    provider: codex-app-server
    model: gpt-6.3-astra

- insert:
    - id: llm-codex-catalog
      name: '@deepseek-ai/dsh-agent-loop-codex/model-catalog'
      config:
        provider: codex-app-server
        displayName: Codex App Server
        command: codex
        dynamicDiscovery: true
        discoveryCacheTtlMs: 300000
        models:
          - id: gpt-6.3-astra
            name: GPT-6.3 Astra
            description: Routed through local Codex app-server
            contextWindow: 200000
            defaultReasoningEffort: high
            reasoningEfforts:
              - id: low
                name: Low
              - id: medium
                name: Medium
              - id: high
                name: High
              - id: xhigh
                name: Extra High
              - id: ultra
                name: Ultra

    - id: agent-loop-codex
      name: '@deepseek-ai/dsh-agent-loop-codex'
      config:
        provider: codex-app-server
        command: codex
        defaultModel: gpt-6.3-astra
        defaultReasoningEffort: high
        reasoningSummary: auto
        permissionMode: approve-for-me
        sandbox: workspace-write
        enableTurnSteer: true
        stallTimeoutMs: 600000
        disposeGraceMs: 3000
        bootstrapHistoryMaxChars: 8000
        recovery:
          maxTransientRetries: 1
          maxCompactRecoveries: 1
          retryBaseDelayMs: 1500
        promptImageTarget:
          maxDimension: 1024
          maxBytes: 256000
          targetBytes: 150000
```

### 5.2 `packages/bundle/codex-web/cordis.patch.yml` & `presets/codex.patch.yml`

- `cordis.patch.yml`：
  - 禁用 `ui-settings-account`、`ui-account-notifications`、`ui-settings-agent-loop`、`deepseek-chat-import` 以及 `preset-standard` / `preset-chat` / `preset-ptc` / `preset-minimal` / `preset-cordis`；
  - 设置 `agent-preset-registry.config.default = 'codex'`；
  - 插入 `network-proxy`（`@deepseek-ai/dsh-client-ui-settings-network-proxy`，`probeUrl: https://api.openai.com`）。
- `presets/codex.patch.yml`：
  - 插入 `preset-codex`（`order: 0`）：
    - `skill-filesystem`：
      - `projectSkillDirs`: `[.codex/skills, .agents/skills, .claude/skills]`
      - `customSkillDirs`: `[~/.codex/skills, ~/.agents/skills, ~/.claude/skills]`
    - `planning` 隔离组（`isolate: { planMode: true }`）挂载 `@deepseek-ai/dsh-plan-mode`，激活 Web 端 `/plan` 命令、Plan 芯片、右侧 Plan 预览与 Plan 审批卡片。

### 5.3 Monorepo 同步注册触点（对照 commit `00e1df6b8e`）

| 文件 | 变更内容 |
| :--- | :--- |
| `packages/util/official-bundles/src/bundles.ts` | `PROFILE_TEMPLATES` 增加 `'codex-web'`（以及可选 `'codex-headless'`） |
| `packages/util/official-bundles/src/plugin-manager.ts` | `HIDDEN_BUNDLES` 加入 `@deepseek-ai/dsh-codex-base`、`@deepseek-ai/dsh-codex-web` |
| `packages/util/official-bundles/tests/official-bundles.spec.ts` | 同步 `'codex-web'` 模板断言 |
| `apps/cli/package.json` | 添加 `@deepseek-ai/dsh-agent-loop-codex`、`@deepseek-ai/dsh-codex-base`、`@deepseek-ai/dsh-codex-web` 三个 `workspace:*` 依赖 |
| `tsconfig.base.json` / `tsconfig.host.json` | 登记 paths（由 `pnpm run gen-tsconfig-paths` 自动生成）与 Host references |
| `packages/extensions/cordis-host-runner/src/api-catalog.ts` | 注册 `codexAgentLoop` 服务目录条目 |
| `scripts/gen-cordis-catalog.ts` | `SERVICE_PAGE` 加入 `codexAgentLoop: 'core.md'`；`SERVICE_WALK_EXEMPTIONS` 加入 `codexAppServerBackend` 与 `codexModelDiscovery` |
| `scripts/gen-doc-graphs.ts` | 同步文档图谱包列表 |
| `packages/core/README*.md`、`packages/bundle/README*.md`、`docs/` | 更新包索引并运行生成器同步配置目录与架构图 |

---

## 6. 分阶段实施路线与验收门禁（Stage 1 → Stage 6）

### 仓库编码红线（全程遵守）
- ESM `.ts` 相对导入；禁止新增 `as unknown` / `<unknown>`；禁止嵌套三元；禁止顶层 `await`；空 `catch` 命名错误参数且限单语句并附注释；所有导出补齐 JSDoc（含 `@param` / `@returns`）；所有副作用走 `ctx.effect()` / `ctx.on()`；文件以单个 `\n` 结尾。

### Stage 1：脚手架与 Workspace 注册
- 创建 `packages/core/agent-loop-codex`、`packages/bundle/codex-base`、`packages/bundle/codex-web` 的 `package.json`、`tsconfig.json`、8 语种 `locale/*.json` 与中英 README；
- 更新 `apps/cli/package.json`、`tsconfig.host.json`、`official-bundles`，运行 `pnpm install && pnpm run gen-tsconfig-paths`。
- **DoD**：`pnpm run verify-tsconfig-paths` 通过。

### Stage 2：协议通信层与基础模块
- 实现 `config.ts`、`codex-client.ts`（常驻多路复用 + 自愈）、`session-binding.ts`、`model-catalog.ts`、`recovery.ts`。
- **DoD**：`codex-client.spec.ts`、`session-binding.spec.ts`、`model-catalog.spec.ts`、`recovery.spec.ts` 全部通过。

### Stage 3：事件镜像、原生工具卡片与交互/Plan 桥接
- 实现 `event-mapper.ts`（含 `bash` / `edit` / `write` 卡片格式对齐与大图脱敏）、`interaction-bridge.ts`（`requestUserInput` + 审批桥接）、`plan-mode.ts`（`collaborationMode: plan` + `askPlanReview`）。
- **DoD**：`event-mapper.spec.ts`、`interaction-bridge.spec.ts`、`plan-mode.spec.ts` 全部通过。

### Stage 4：主循环驱动与 Bundle 装配
- 实现 `inbox.ts`、`assistant-stream.ts`、`agent.ts`（含图片 `localImage` 压缩投影、`turn/interrupt`、`turn/steer`）、`index.ts`；
- 完善 `codex-base` / `codex-web` 补丁文件与 `api-catalog.ts` / `gen-cordis-catalog.ts` / `gen-doc-graphs.ts`。
- **DoD**：`agent-loop-codex.spec.ts` 与 `official-bundles.spec.ts` 全部通过。

### Stage 5：仓库级静态检查与构建
- 依次执行受影响面校验：
  ```sh
  pnpm exec vitest run packages/core/agent-loop-codex/tests/ packages/util/official-bundles/tests/
  pnpm run build:artifacts && pnpm run build:check
  pnpm run typecheck && pnpm run lint && pnpm run duplication
  pnpm run hygiene
  ```
- **DoD**：零错误、零新增 `as unknown`、零未登记依赖或 JSDoc 缺口。

### Stage 6：真实 `codex-web` 端到端冒烟验证
- 启动命令：`pnpm dsh --profile codex-web`（无需 `DEEPSEEK_API_KEY`）；
- 手动验收清单：
  1. 模型选择器动态展示本机 Codex 模型与思考强度（含 `ultra`）；
  2. 多轮对话命中同一 `codexThreadId`，第二轮响应无冷启动延迟；
  3. 触发 shell 命令与改文件时，Web 端渲染为原生 `TerminalBlock` 与 `DiffBlock` 卡片；
  4. 粘贴一张图片发送，Codex 正确识图回复；
  5. 切换 `/plan` 产出方案，右侧出现 Plan 预览且弹出 Approve / Keep planning 卡片，点击 Approve 后自动切回默认模式执行；
  6. 触发中途停止（`turn/interrupt`）能秒级干净停下，下一轮继续正常对话；
  7. 重启 `dsh` 后打开旧会话，通过 `thread/resume` 无缝续接上下文。

---

## 7. 二期可选演进（不阻塞本期）

1. **`ui-settings-codex` 与 `codex-auth`**：将 `account/read`、`account/login/start`、`account/rateLimits/read` 做成设置页卡片，支持在浏览器里直接查看 ChatGPT/API 登录态与额度消耗。
2. **`ui-codex-fast`**：参考 `ui-cursor-fast`，在输入框模型菜单内暴露 `serviceTier` 速度档位开关。
3. **三引擎公共外壳抽取**：待 `codex-web` 稳定后，将 `agent-loop-cursor` / `agent-loop-comagic` / `agent-loop-codex` 共享的 `FactoryOwnership`、`inbox`、`assistant-stream`、原子文件绑定抽为内部基础包，减少跨包 `jscpd` 重复维护。
