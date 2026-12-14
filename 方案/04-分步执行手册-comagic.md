# 04 分步执行手册（面向 `comagic`）

本手册将整个改造拆分为 **Stage 0 → Stage 6** 七个严格有序的阶段。每个阶段包含**前置检查、具体操作、必须遵守的仓库红线、以及阶段验收标准（DoD）**。

> **执行原则**：严禁跳阶段；严禁修改上游 `packages/core/agent-loop`、`packages/core/agent`、`packages/core/session` 的业务逻辑；每一个阶段必须先通过本阶段验收命令再进入下一阶段。

---

## ⚠️ DSH 仓库开发红线（执行全程必守）

来自仓库根 `AGENTS.md` 与静态检查脚本，违反会导致 `lint` / `constraints` / `hygiene` 失败：

1. **Node & pnpm**：必须使用 Node `^24.22.3 || >=26.13.1` 与 `pnpm@11.28.5`。
2. **ESM 与 `.ts` 后缀**：全仓 `"type": "module"`；包内相对导入**必须**带 `.ts` 后缀（如 `import { ... } from './config.ts'`）；跨包导入用包名（如 `@deepseek-ai/dsh-agent`）。
3. **禁止新增 `as unknown` / `<unknown>`**：`scripts/verify-no-unknown-casts.ts` 会拦截任何新增向 `unknown` 的断言（若确需窄化请用类型守卫或 Zod 解析）。
4. **禁止嵌套三元表达式**：`scripts/verify-no-nested-ternary.ts` 会拦截。
5. **禁止无注释的空 `catch`**：`scripts/verify-empty-catch.ts` 要求空 `catch` 命名错误参数（如 `catch (_error: unknown)`）并写清注释，且 `try` 内只有一条语句。
6. **禁止顶层 `await`**：`scripts/verify-no-top-level-await.ts` 会拦截。
7. **禁止使用敏感词 `prove` 与 `nance`**（注释/文档中）：`scripts/verify-concrete-terms.ts` 会检查。
8. **导出 JSDoc 规范**：`scripts/verify-export-jsdoc.ts` 要求每个模块和导出函数具备简洁 JSDoc（函数导出需写 `@param` / `@returns`）。
9. **文件末尾单换行符**：所有修改/新建文件必须以单个 `\n` 结尾（`git diff --check` 校验）。
10. **Cordis 副作用可逆**：所有服务/事件/工厂注册必须通过 `ctx.effect()` / `ctx.on()`，卸载时干净回收。
11. **错误类型化**：业务可预期错误使用 `@deepseek-ai/dsh-llm` 的 `HarnessError` / `LlmError`。
12. **不硬编码可调参数**：配置项全部进 Schemastery `Config`，通过显式 `resolve()` 归一化。
13. **严禁提交真实密钥**：`CURSOR_API_KEY` 只能通过环境变量或本地未跟踪的 `.env` / `$DSH_HOME/.credentials.yaml` 提供。

---

## Stage 0：环境准备与 `@cursor/sdk` 真实类型校准

### 1. 检查并准备运行环境
```sh
node -v   # 确认 >= 24.22.3（若仍是 22.x，先用 nvm / fnm / mise 切到 Node 24+）
pnpm -v   # 确认 11.28.5（若未安装可执行 corepack enable && corepack prepare pnpm@11.28.5 --activate）
git status
```
执行初始依赖安装并确认基线健康：
```sh
pnpm install
```

### 2. 探查 `@cursor/sdk` 最新版本与真实类型定义
1. 查询 npm 上 `@cursor/sdk` 的最新稳定版本与依赖结构：
   ```sh
   pnpm view @cursor/sdk version dependencies optionalDependencies peerDependencies
   ```
2. 创建骨架目录 `packages/core/agent-loop-cursor/` 并先写入最小 `package.json`（含 `"@cursor/sdk": "<exact-or-caret-version>"`），运行 `pnpm install`。
   - 若 pnpm 触发 `allowBuilds` 或 `minimumReleaseAgeExclude` 拦截，审查对应包名与版本后，参照 `pnpm-workspace.yaml` 现有注释风格登记到 `pnpm-workspace.yaml` 中，重新 `pnpm install` 直到成功。
3. **关键动作**：直接读取 `packages/core/agent-loop-cursor/node_modules/@cursor/sdk/` 下的 `.d.ts` 类型文件（特别是 `Agent`、`Run`、`SDKMessage`、create/resume/send/cancel 参数、local/cloud/mcpServers/settingSources 类型），逐项核对 `方案/02-核心插件详细设计.md` 第 2.2 与 2.4 节中的假设：
   - 记下 `Agent.create(...)` 获取 `agentId` 的精确方式；
   - 记下 `Agent.resume(...)` 的精确入参签名；
   - 记下 `run.stream()` 产出的 `SDKMessage` 联合类型每个分支的精确字段名（特别确认 `assistant` 文本是增量 delta 还是累计文本，`tool_call` 的开始/结束/结果字段名是什么）；
   - 记下取消一次运行的方法名（`run.cancel()` / `run.abort()` / `AbortSignal`）。
   - 如有与 `方案/02-核心插件详细设计.md` 草案不一致处，在编码时以真实 `.d.ts` 为准，并同步在 `方案/02-核心插件详细设计.md` 补充实际版本校准备注。

### Stage 0 验收标准（DoD）
- `node -v` 满足 `package.json#engines.node`；
- `pnpm install` 成功无报错；
- 已读完并确认 `node_modules/@cursor/sdk` 的全部核心类型签名。

---

## Stage 1：搭好 `@deepseek-ai/dsh-agent-loop-cursor` 包脚手架与 Workspace 注册

### 1. 创建文件清单
参照 `packages/core/agent-loop/` 与 `docs/cookbook/adding-a-package.md` 创建：
- `packages/core/agent-loop-cursor/package.json`（按 `方案/02-核心插件详细设计.md` 第 1.1 节）
- `packages/core/agent-loop-cursor/tsconfig.json`（参照 `packages/core/agent-loop/tsconfig.json`）
- `packages/core/agent-loop-cursor/locale/en.json`、`zh.json`（以及按 `adding-a-package.md` 第 5 节检查 `pnpm run check:i18n` 是否要求其他 locale 文件；若门禁要求 8 语种则一并补齐）
- `packages/core/agent-loop-cursor/README.md`（按 `adding-a-package.md` 第 4 节包含 `## Model Experience` 与 `## Known Limitations and Deferred Work`）

### 2. 注册到根配置与文档索引
- 在根 `tsconfig.host.json` 的 `references` 数组中加入 `{ "path": "./packages/core/agent-loop-cursor" }`；
- 在 `packages/core/README.md`（及 `README.zh.md` 如存在对应表）中登记 `agent-loop-cursor`；
- 运行路径生成器：
  ```sh
  pnpm install
  pnpm run gen-tsconfig-paths
  ```

### Stage 1 验收标准（DoD）
- `pnpm run verify-tsconfig-paths` 通过；
- `pnpm --filter @deepseek-ai/dsh-agent-loop-cursor exec tsc --noEmit`（在最小占位 `src/index.ts` 下）无报错。

---

## Stage 2：实现基础模块（Config / CursorSdkClient / SessionBinding / EventMapper / ModelCatalog）

按依赖自底向上顺序实现（每个文件严格符合 `方案/02-核心插件详细设计.md` 与仓库编码红线）：

1. **`src/config.ts`**：
   - Schemastery `Config` schema（全部可调项可配置，无硬编码常量）；
   - `resolveCursorConfig()` 显式默认值归并与加载期 fail-loud 校验（`isCredentialRefName`、`cloudRepos` 非空校验等）。
2. **`src/cursor-client.ts`**：
   - 定义 `CursorSdkBackend` / `CursorAgentHandle` / `CursorRunHandle` 窄接口；
   - 实现 `resolveCursorApiKey(ctx, apiKeyEnv)`（优先 `ctx.get('credentials')?.resolve(credentialRef(apiKeyEnv))`，否则 `process.env[apiKeyEnv]`，并用 `normalizeApiKey()` 校验，缺/非法抛 `LlmError(..., 'AUTH')`）；
   - 实现默认 `OfficialCursorSdkBackend`，将 Stage 0 核实的真实 `@cursor/sdk` API 封装在单文件内；
   - 支持 `stallTimeoutMs` 看门狗保护（避免网络静默死挂）。
3. **`src/session-binding.ts`**：
   - 实现 `CursorSessionBindingStore`：优先挂载 `ctx.get('storageDomain')`（domain `'cursor_agent_sessions'`），缺失时支持内存 / `bindingFallbackPath` 原子 JSON 文件；
   - 实现按 `dshSessionId` 的串行互斥锁与 `getOrCreateAgent()`（含 `Agent.resume()` 失效时基于 `session.deriveMessages()` 摘要重建的自愈逻辑，以及 `modelSwitchPolicy` 处理）。
4. **`src/event-mapper.ts`**：
   - 纯函数/状态机，把真实 `SDKMessage` 流转换为标准 `StreamChunk` 序列（`block-start` / `reasoning-delta` / `text-delta` / `block-end` / `usage` / `finish`）和工具调用镜像事件（`onToolCall` / `onToolResult`）；
   - 实现累计文本防重复差分（若 `@cursor/sdk` 返回累计文本）、未闭合块自动收尾、悬空 `pendingTools` 错误补齐。
5. **`src/model-catalog.ts`**：
   - 独立子插件（导出 `name`, `inject`, `Config`, `apply`），继承 `LlmAdapter` 向 `ctx.llm` 注册 `cursor-sdk` 路由；
   - `listModels()` / `getModel()` 返回配置清单与未知 ID 兜底元数据；
   - `stream()` 显式抛出 `LlmError(..., 'UNSUPPORTED_OPERATION')`。

### Stage 2 验收标准（DoD）
- 为 `event-mapper`、`session-binding`、`cursor-client`、`model-catalog` 写完单元测试并全部通过：
  ```sh
  pnpm exec vitest run packages/core/agent-loop-cursor/tests/
  ```

---

## Stage 3：实现 `CursorLoopAgent`、`CursorInbox` 与 `CursorAgentLoop` 主服务

1. **`src/assistant-stream.ts`**：
   - 复用 `@deepseek-ai/dsh-llm` 的 `AssistantStreamAccumulator` 与 `BlockAssembler`，发出标准 `AssistantStreamFrame`（`start` / `chunk` / `end`），确保 `session-controller` 的 `SessionAssistantStreamAccumulator` 与 `headless` 的 `streamReasoning` 原生兼容。
2. **`src/inbox.ts`**：
   - 实现 `inboxProjectionDefinition`（`key: 'inbox'`, `stateVersion: 3`，与 `packages/core/agent-loop/src/inbox.ts` 保持同一持久化事件与 wire schema 契约）及 `CursorLoopInbox`（完整实现 `@deepseek-ai/dsh-agent#Inbox`）。
3. **`src/agent.ts`**：
   - 实现 `CursorLoopAgent implements Agent`，完整实现：
     - `model`（直接复用 `new AgentModel(...)`）、`inbox`、`status`、`ctx`、`scope`；
     - `send` / `followup` / `steer` / `inject` / `cancel` / `whenIdle` / `runMaintenance`；
     - 完整 Turn / Step 事件落盘序列：`turn/start` → `agent/pre-step` → `step/start` → `user/message` → `request/header` → `request/context` → `agent/assistant-stream` + `tool/call` / `tool/result` → `assistant/message`（或中断/失败态）→ `step/end` → `agent/turn-stopping` → `turn/end`；
     - `AbortSignal` 实时传播到 `CursorRunHandle.cancel()`，中断时落盘已输出前缀（`interrupted: true`）并补齐悬空 `tool/result`。
4. **`src/index.ts`**：
   - 实现 `CursorAgentLoop extends Service`（`super(ctx, 'cursorAgentLoop')`）；
   - `static inject = ['agents', 'sessions', 'sessionProjections', 'sessionData']`；
   - `[Service.init]()` 注册 `ownership.dispose()`、`modelSelectionProjectionDefinition`、`inboxProjectionDefinition`、`ctx.agents.setFactory(this.factory)`；
   - `createAgent` / `resume` / `createFromData` 完整复用 `AgentLoop` 的事务初始化与逆序排空 teardown 契约。

### Stage 3 验收标准（DoD）
- `packages/core/agent-loop-cursor/tests/agent-loop-cursor.spec.ts` 全部通过（Mock `CursorSdkBackend` 覆盖完整单轮对话、流式输出、Thinking、工具镜像、多轮 Resume、中途 Cancel、`steer`、`followup`、缺 Key 报错、Resume 失效自愈）。

---

## Stage 4：新增 `cursor-base` 与 `cursor-web` Bundle 并注册 Profile

1. 创建 `packages/bundle/cursor-base/`（按 `方案/03-Profile装配与UI改造方案.md` 第 1.1 节）：
   - `package.json`、`cordis.patch.yml`、`README.md`、`locale/*.json`。
2. 创建 `packages/bundle/cursor-web/`（按 `方案/03-Profile装配与UI改造方案.md` 第 1.2 节）：
   - `package.json`、`cordis.patch.yml`、`presets/cursor.patch.yml`、`README.md`、`locale/*.json`。
3. 更新 `packages/bundle/README.md` 登记这两个新 Bundle。
4. 更新 `packages/util/official-bundles/src/bundles.ts`：
   - 在 `PROFILE_TEMPLATES` 中加入 `cursor-headless` 与 `cursor-web`。
5. 更新 `apps/cli/package.json`：
   - 在 `dependencies` 中加入 `@deepseek-ai/dsh-agent-loop-cursor`、`@deepseek-ai/dsh-cursor-base`、`@deepseek-ai/dsh-cursor-web`（`"workspace:*"`）。
6. 刷新 Workspace 与生成脚本：
   ```sh
   pnpm install
   pnpm run gen-tsconfig-paths
   pnpm run verify-cordis-config
   ```
   若仓库中 `verify-official-bundle-catalog` / `gen-official-bundle-catalog` / `verify-config-catalog` / `gen-config-catalog` / `verify-package-paths` / `verify-product-use` 提示需要更新生成文件或分类表，按脚本输出逐一同步更新。

### Stage 4 验收标准（DoD）
- 在**不设置 `DEEPSEEK_API_KEY`** 下，配置 dump 干净通过且确认 `agent-loop` 已禁用、`agent-loop-cursor` 与 `llm-cursor-catalog` 已挂载、`agent-default-model` 为 `cursor-sdk`：
  ```sh
  unset DEEPSEEK_API_KEY
  pnpm dsh --profile cursor-headless --dump-config
  pnpm dsh --profile cursor-web --dump-config
  ```

---

## Stage 5：静态门禁、构建与自动化测试

按以下顺序执行仓库验证门禁并修复所有报错：

```sh
# 1. Workspace 约束与包元数据检查
pnpm run constraints
pnpm run verify-package-paths
pnpm run verify-package-meta
pnpm run verify-cordis-config
pnpm run verify-tsconfig-paths

# 2. 类型检查、Lint 与代码重复检查
pnpm run typecheck
pnpm run lint
pnpm run duplication

# 3. 单元测试（先跑新增包，再跑关联包）
pnpm exec vitest run packages/core/agent-loop-cursor
pnpm exec vitest run packages/util/official-bundles

# 4. 构建产物与二次校验
pnpm run build:artifacts
pnpm run build:check
```

> **提示**：如某些面向 DeepSeek 官方发布的专属校验（例如 `verify-official-bundle-catalog` 或 `verify-default-product-isolation`）因为新增了 `cursor-*` 私有自定义 Profile 而产生策略提示，请仔细读该脚本注释，决定是同步运行其 `gen-*` 生成器，还是在私有定制分支做最小显式登记，不要暴力注释掉整个校验脚本。

### Stage 5 验收标准（DoD）
- 新增包单元测试 100% 通过；
- `typecheck`、`lint`、`verify-cordis-config`、`build:artifacts`、`build:check` 全部绿灯；
- `git diff --check` 无格式或尾行空缺错误。

---

## Stage 6：真实 `CURSOR_API_KEY` 端到端冒烟与收尾交付

按 `方案/05-测试验证与排错指南.md` 第 3 节执行：
1. `unset DEEPSEEK_API_KEY` + 传入真实 `CURSOR_API_KEY` 跑通 `cursor-headless` 只读任务；
2. 跑通 `cursor-headless --session-id <id>` 二次恢复（验证命中 `Agent.resume()`）；
3. 启动 `pnpm dsh --profile cursor-web`，验证 Web UI 零 DeepSeek Key 正常加载、模型下拉框显示 Cursor 模型、实时流式回复与 Thinking、Cursor 工具调用卡片渲染、多轮 Resume、点击停止按钮中断恢复。
4. 若执行期间因真实 `@cursor/sdk` 版本差异对接口或模型 ID 做了调整，将最终实际生效的细节回写更新到本目录 `方案/` 文档中，输出清晰交付总结。

---

## 实施结果摘要（一期完成）

- Stage 0：Node `24.22.3` + `pnpm 11.28.5`；`@cursor/sdk@1.6.0` 安装成功且无 install/postinstall 脚本，无需改 `pnpm-workspace.yaml`。
- Stage 1–3：`packages/core/agent-loop-cursor` 全部模块落地，41 个单测/集成测试通过。
- Stage 4：`cursor-base`、`cursor-web` 落库；`--dump-config` 在无 `DEEPSEEK_API_KEY` 下确认 `agent-loop` 禁用、`agent-loop-cursor` 与 `llm-cursor-catalog` 启用、默认模型 `cursor-sdk/composer-2.5`、`preset-cursor` 存在。
- Stage 5：`constraints`、`verify-package-paths`、`verify-package-meta`、`verify-cordis-config`、`verify-tsconfig-paths`、`typecheck`、`lint`、`duplication`、`build:artifacts`、`build:check`、`test:docs`、`git diff --check` 全部通过。
- Stage 6：缺 Key 冒烟已验证——`cursor-headless` 直接报 `AUTH: CURSOR_API_KEY is not configured...`，不出现任何 DeepSeek Key 报错；`cursor-web` 在无 Key 下正常启动到 `http://127.0.0.1:3080`。真实 `CURSOR_API_KEY` 端到端对话需在提供 Key 后按 `05-测试验证与排错指南.md` 第 3 节执行。

## Stage 6 实测结果（真实 `CURSOR_API_KEY`）

使用真实 Key 的端到端冒烟已完成：

1. `cursor-headless` 首轮只读任务成功返回，`--json` 输出包含 `sessionId`、`thinking`、`text`、`usage`、`turn_end (completed)` 与 `final`，进程在结束后正常退出（exit 0）。
2. 会话日志确认标准事件落盘：`turn/start → step/start → user/message → request/header → request/context → tool/call → tool/result → assistant/message → step/end → turn/end`。
3. `--session-id <id>` 二次恢复成功（turn 2），模型复述了上一轮结论，证明命中 `Agent.resume()`。
4. `cursor-web` 使用真实 Key 正常启动并返回带 token 的 Web 入口（HTTP 303 重定向到会话 Cookie，属正常流程）。

实测中修复并回归的三处问题：

- **流式文本重复换行**：真实 `@cursor/sdk` 的 `assistant` / `thinking` 事件按增量片段下发，而非累计快照。`event-mapper` 改为“前缀则取后缀，不是前缀则按片段追加”，并在工具事件处关闭内容块、重置片段状态，输出恢复正常。
- **进程结束挂起**：此前 headless 在 `final` 后不退出。现在 `CursorLoopAgent` 在 scope 卸载时关闭当前 `CursorAgentHandle`，agent 切换时关闭旧句柄；实测正常退出。
- **模型清单校准**：`Cursor.models.list()` 实测可用模型后，目录默认清单更新为 `composer-2.5`、`claude-sonnet-5-5`、`gpt-5.6-sol`（原草案中的 `claude-4-sonnet`、`gpt-5` 在该账号不可用）。
