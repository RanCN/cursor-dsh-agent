# Cursor-DSH-Agent 改造方案总览

本目录存放基于 `deepseek-harness`（`v0.3.0-rc.2`）源码 Monorepo，**不改动上游核心内核代码**、严格遵循 DSH **「Everything is a plugin」** 理念、通过插件化替换 `agent-loop` 接入官方 `@cursor/sdk`（**仅使用 `CURSOR_API_KEY`，零 `DEEPSEEK_API_KEY` 依赖**）的完整设计与执行文档。

> 本文档套件面向后续执行开发任务的 Agent（如 `comagic`）与项目维护者编写，所有源码路径、服务名、事件名与构建约束均已基于当前仓库实际代码核实。

---

## 1. 核心目标与设计原则

1. **纯 `CURSOR_API_KEY` 驱动**：不依赖 DeepSeek API、DeepSeek 账号登录或其他第三方裸 LLM API Key；不采用逆向私包/订阅 PKCE 方案（规避 ToS 与封号风险）。
2. **源码级 DIY + 插件化替换**：
   - 保留完整 `deepseek-harness` Monorepo 源码，拥有 Profile、Preset、Web UI 与构建链路的 100% 定制权；
   - **不魔改** `packages/core/agent-loop` 或 `packages/core/agent` 等上游核心包，而是新增独立插件包 `@deepseek-ai/dsh-agent-loop-cursor`，对接 `ctx.agents.setFactory(AgentFactory)` 接缝；
   - 通过新增叠加 Bundle（`@deepseek-ai/dsh-cursor-base`、`@deepseek-ai/dsh-cursor-web`）与专属 Profile（`cursor-headless`、`cursor-web`）装配运行，确保后续同步上游更新几乎无冲突。
3. **复用 DSH 全套基础设施**：完整保留 Web UI（`dsh web`）、Headless CLI、append-only 会话日志（`SESSION_FORMAT_VERSION = 4`）、实时流式输出（`agent/assistant-stream`）、工具调用可视化卡片、工作区/多会话管理与插件体系。

---

## 2. 文档目录与阅读顺序

| 序号 | 文件 | 定位 | 适用对象 |
| :--- | :--- | :--- | :--- |
| 00 | [00-README.md](./00-README.md) | 总览、前置条件与交接入口 | 人 / `comagic` |
| 01 | [01-架构改造方案.md](./01-架构改造方案.md) | 现状代码审计、目标架构图、DSH 与 `@cursor/sdk` 职责边界、二期扩展规划 | 架构评审 / `comagic` |
| 02 | [02-核心插件详细设计.md](./02-核心插件详细设计.md) | `@deepseek-ai/dsh-agent-loop-cursor` 逐文件设计、数据结构、事件映射表与伪代码契约 | `comagic` 核心编码参考 |
| 03 | [03-Profile装配与UI改造方案.md](./03-Profile装配与UI改造方案.md) | Bundle 补丁、`official-bundles` 注册、Preset、供应链配置与 Web UI DIY 改造 | `comagic` 装配与 UI 参考 |
| 04 | [04-分步执行手册-comagic.md](./04-分步执行手册-comagic.md) | Stage 0 → Stage 6 保姆级执行步骤、DSH 静态门禁红线与逐阶段 DoD | `comagic` 逐条执行 |
| 05 | [05-测试验证与排错指南.md](./05-测试验证与排错指南.md) | 单元测试矩阵、无 DeepSeek Key 端到端验收清单与常见排错手册 | `comagic` 测试与验收 |
| 06 | [06-延迟排查与常驻热池优化方案.md](./06-延迟排查与常驻热池优化方案.md) | 16s 延迟毫秒级排查报告、`CursorAgentPlatform` 常驻热池架构与 `fastMode` 优化方案 | 架构优化 / `comagic` |

---

## 3. 环境前置要求（务必先确认）

| 项目 | 仓库要求（来源：`package.json`） | 说明 |
| :--- | :--- | :--- |
| **Node.js** | `^24.22.3 \|\| >=26.13.1` | 低于 Node 24 会导致 workspace 脚本或内置 API（如 `node:sqlite` / `Promise.withResolvers` / `AbortSignal.any`）不兼容 |
| **包管理器** | `pnpm@11.28.5` | 仓库强依赖 pnpm workspace 与 `pnpm-workspace.yaml` 供应链策略，禁止用 npm/yarn 替代安装 |
| **Cursor 凭证** | 环境变量 `CURSOR_API_KEY` | 官方 `@cursor/sdk` 鉴权凭证，严禁提交进 Git 仓库 |
| **网络访问** | 可访问 npm registry 与 Cursor API | 仅在安装 `@cursor/sdk` 与跑真实端到端冒烟时需要；单元测试全程 Mock，无需外网和额度 |

---

## 4. 交给 `comagic` 执行时的推荐提示词

```text
请先依次完整阅读仓库内 `方案/` 目录下的 6 份文档（00 到 05），再严格按照 `方案/04-分步执行手册-comagic.md` 从 Stage 0 开始按阶段执行。
要求：
1. Stage 0 必须先安装 `@cursor/sdk` 并核对 `node_modules/@cursor/sdk` 真实 `.d.ts` 类型定义，如与设计文档示例有字段差异，以真实类型为准并在代码和 `方案/` 文档中同步修订；
2. 严格遵守 `AGENTS.md` 与 `方案/04-分步执行手册-comagic.md` 中的 DSH 仓库门禁红线；
3. 不要修改上游 `packages/core/agent-loop` 的业务逻辑，坚持插件化替换；
4. 每完成一个 Stage 必须跑完该阶段的验收命令，全部通过后再进入下一 Stage。
```
