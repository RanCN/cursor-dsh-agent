---
description: "Comagic 优先的基础覆盖层：用 Comagic CLI 驱动器替代默认 agent 驱动器，并禁用需要 DeepSeek Key 或账号的行。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-comagic-base

[English](README.md) | 中文

## 概述

`dsh-comagic-base` 是叠加在 `@deepseek-ai/dsh-base` 之上的 patch 层。它禁用默认 agent 驱动器，以及所有需要 DeepSeek API Key、DeepSeek 账号或裸 `ctx.llm.stream()` 调用的基础行；把默认模型指向虚拟 `comagic-cli` 路由；并插入 Comagic 驱动器与其模型目录。在 `comagic-web` profile 中，把它叠在 base 与 Web bundle 之后。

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

随附模板声明如下顺序：

| Profile | 组合包 |
|---|---|
| `comagic-web` | `dsh-base`、`dsh-web-app`、`dsh-comagic-base`、`dsh-comagic-web` |

自定义 profile 可以列出相同的层。`dsh --profile comagic-web --dump-config` 显示组装后的行；Comagic 驱动器行是 `agent-loop-comagic`，目录行是 `llm-comagic-catalog`。patch 会整体替换 `config` 对象，因此调整驱动器的用户 patch 要重述它改动的每一个字段。

该层禁用 `agent-loop`、`cli-account`、`deepseek-account`、`deepseek-auth`、`deepseek-llm-api-extensions`、`llm-deepseek`、`llm-deepseek-account`、`llm-pi-ai`、`llm-retry`、`plugin-package-inventory-deepseek`、`session-log-deepseek`、`session-title-llm`、`compaction-basic`、`command-compact`、`web-search-deepseek` 与 `web-deepseek-api`。会话标题回退到截断的 `session-title` 行，上下文压缩由 Comagic 负责。`llm-pi-ai` 保持禁用，直到后续组合真正驱动 OpenAI 路由。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节 — 点击展开</summary>

该组合包没有运行时模块；其实质是 `cordis.patch.yml`。插入的行：

| 行 | 用途 |
|---|---|
| `llm-comagic-catalog` | 通过 `@deepseek-ai/dsh-agent-loop-comagic/model-catalog` 注册 `comagic-cli` provider 路由及其选择器模型。 |
| `agent-loop-comagic` | 注册 `ctx.comagicAgentLoop` 与唯一的 `ctx.agents` 工厂；每次运行拉起本机 `comagic` 可执行文件。 |

目录中的模型 id 是选择器元数据。列表之外的模型 id 仍可解析，因此可以在本组合包列出之前选择新的 Comagic 模型。Comagic CLI 在运行时校验该 id。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [comagic-web 组合包](../comagic-web/README.zh.md) — 隐藏 DeepSeek 界面的 Web 覆盖层。
- [agent-loop-comagic 包](../../core/agent-loop-comagic/README.zh.md) — 本层挂载的驱动器。
- [base 组合包](../base/README.zh.md) — 本层覆盖的行。
- [官方组合包](../../util/official-bundles/README.zh.md) — 随附的 profile 模板。

-----

<a id="model-experience"></a>
## 模型体验

### 替换 agent 驱动器

#### 模型看到什么

该 profile 把每一步发给 Comagic，提示由已接纳的用户消息构成。默认驱动器的系统提示、DSH 工具 schema 与压缩提示都不存在，改为使用 Comagic 自己的 harness 提示与工具；运行它们的行是 `agent-loop-comagic`。

#### Token 影响

DSH 提示 token 为零；请求内容与上下文窗口由 Comagic 负责。

#### KV Cache 影响

每次 Comagic 运行都是独立的 CLI 进程。本层不复用 DSH 请求前缀；只有在绑定被重建时才会开始新的 Comagic 会话。

## 已知限制与暂缓事项

<a id="known-limitations-and-deferred-work"></a>

- **基础行仍保持挂载** — 只禁用列出的行；其余基础插件保持挂载，但对 Comagic 运行不活动。未来若有调用 `ctx.llm.stream()` 的基础行，也必须在这里禁用。
- **目录仅供参考** — 选择器条目不限制发给 Comagic 的模型 id。
- **没有 DSH 系统提示** — 后续层注册的 persona、说明文件与技能行不会进入 Comagic 提示。
- **默认开启 `--auto`** — Build 轮次传入 `--auto`，会自动批准 Comagic 未明确拒绝的权限询问。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文 — 点击展开</summary>

`verify-cordis-config` 要求每个插入的裸包名都出现在本包的 `dependencies` 中。添加子路径行时保留 `@deepseek-ai/dsh-agent-loop-comagic`。

</details>
