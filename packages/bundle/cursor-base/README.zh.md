---
description: "Cursor 优先的基础覆盖层：用 Cursor SDK 驱动器替代默认 agent 驱动器，并禁用需要 DeepSeek Key 或账号的行。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-cursor-base

[English](README.md) | 中文

## 概述

`dsh-cursor-base` 是叠加在 `@deepseek-ai/dsh-base` 之上的 patch 层。它禁用默认 agent 驱动器，以及所有需要 DeepSeek API Key、DeepSeek 账号或裸 `ctx.llm.stream()` 调用的基础行；把默认模型指向虚拟 `cursor-sdk` 路由；并插入 Cursor 驱动器与其模型目录。两个 Cursor profile 都应挂载它；`cursor-headless` 与 `cursor-web` 模板把它叠在 base 与模式 bundle 之后。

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

内置模板声明了叠加顺序：

| Profile | Bundle |
|---|---|
| `cursor-headless` | `dsh-base`、`dsh-headless`、`dsh-cursor-base` |
| `cursor-web` | `dsh-base`、`dsh-web-app`、`dsh-cursor-base`、`dsh-cursor-web` |

自定义 profile 可以列出同样的层。`dsh --profile cursor-headless --dump-config` 展示组装后的行；Cursor 驱动器行为 `agent-loop-cursor`，目录行为 `llm-cursor-catalog`。patch 会整块替换 `config`，因此调整驱动器参数的用户 patch 必须重述它修改的全部字段。

该层禁用 `agent-loop`、`cli-account`、`deepseek-account`、`deepseek-auth`、`deepseek-llm-api-extensions`、`llm-deepseek`、`llm-deepseek-account`、`llm-pi-ai`、`llm-retry`、`plugin-package-inventory-deepseek`、`session-log-deepseek`、`session-title-llm`、`compaction-basic`、`command-compact`、`web-search-deepseek` 与 `web-deepseek-api`。会话标题回退到截断式 `session-title` 行，上下文压缩由 Cursor 负责。`llm-pi-ai` 保持禁用，直到后续组合真正驱动 OpenAI 路由。

-----

<a id="understand-the-implementation"></a>
## 理解实现

本包没有运行时模块，实质是 `cordis.patch.yml`。插入的行：

| 行 | 用途 |
|---|---|
| `llm-cursor-catalog` | 通过 `@deepseek-ai/dsh-agent-loop-cursor/model-catalog` 注册 `cursor-sdk` provider 路由及其选择器模型。 |
| `cursor-auth` | 通过 `@deepseek-ai/dsh-agent-loop-cursor/auth` 注册 Cursor 登录 flow 与 `cursor` Remote。`credentials` 或 `authorization` 被禁用时该行保持 pending。 |
| `agent-loop-cursor` | 注册 `ctx.cursorAgentLoop` 与 `ctx.agents` 唯一的工厂；每次运行解析已保存密钥、登录记录或 `CURSOR_API_KEY`。 |

目录中的模型 id 是选择器元数据。列表之外的模型 id 仍可解析，因此新 Cursor 模型可以在此包列出之前被选择。Cursor SDK 在运行时校验 id。

-----

<a id="further-exploration"></a>
## 进一步探索

- [cursor-web bundle](../cursor-web/README.zh.md) — 隐藏 DeepSeek 界面的 Web 覆盖层。
- [agent-loop-cursor 包](../../core/agent-loop-cursor/README.zh.md) — 本层挂载的驱动器。
- [base bundle](../base/README.zh.md) — 本层覆盖的行。
- [official bundles](../../util/official-bundles/README.zh.md) — 内置 profile 模板。

-----

<a id="model-experience"></a>
## 模型体验

### 替换 agent 驱动器

#### 模型看到什么

profile 每一步都把由已准入用户消息组装的提示发送给 Cursor。默认驱动器的系统提示、DSH 工具 schema 与压缩提示都不存在，改由 Cursor 自己的提示与工具生效；执行它们的行是 `agent-loop-cursor`。

#### Token 影响

不产生 DSH 提示 token；请求内容与上下文窗口由 Cursor 管理。

#### KV Cache 影响

每次 Cursor 运行都是独立的 Cursor 请求。本层不复用 DSH 请求前缀，也不会改变 Cursor 缓存，只会在绑定重建时开始新的 agent。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **基础行仍被挂载** — 仅列出的行被禁用，其余基础插件在 Cursor 运行中保持挂载但不活跃。未来新增的调用 `ctx.llm.stream()` 的基础行也必须在此禁用。
- **目录仅作参考** — 选择器条目不限制发送给 Cursor 的模型 id。
- **没有 DSH 系统提示** — 后续层注册的 persona、指令文件与技能行不会进入 Cursor 提示。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文 — 点击展开</summary>

`verify-cordis-config` 要求每个插入的裸包名都出现在本包的 `dependencies` 中。新增子路径行时保留 `@deepseek-ai/dsh-agent-loop-cursor`。

</details>
