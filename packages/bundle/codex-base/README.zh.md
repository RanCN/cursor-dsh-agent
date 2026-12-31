---
description: "Codex 优先的基础覆盖层：用 Codex app-server 驱动器替代默认代理循环，并禁用需要 DeepSeek 密钥或账号的行。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-codex-base

[English](README.md) | 中文

## 摘要

`dsh-codex-base` 是叠加在 `@deepseek-ai/dsh-base` 之上的补丁层。它禁用默认代理循环及所有需要 DeepSeek API Key、DeepSeek 账号或裸 `ctx.llm.stream()` 调用的基础行，将默认模型指向虚拟 `codex-app-server` 路由，并插入 Codex 代理循环与其动态模型目录。在 `codex-web` profile 中位于基础与 Web bundle 之后挂载。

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

内置模板声明的叠加顺序如下：

| Profile | Bundles |
|---|---|
| `codex-web` | `dsh-base`, `dsh-web-app`, `dsh-codex-base`, `dsh-codex-web` |

自定义 profile 也可按相同顺序列出这些层。运行 `dsh --profile codex-web --dump-config` 可查看最终装配结果；Codex 循环行为 `agent-loop-codex`，目录行为 `llm-codex-catalog`。补丁会整体替换 `config` 对象，因此覆写配置时需声明全部变动字段。

本层禁用 `agent-loop`、`cli-account`、`deepseek-account`、`deepseek-auth`、`deepseek-llm-api-extensions`、`llm-deepseek`、`llm-deepseek-account`、`llm-pi-ai`、`llm-retry`、`plugin-package-inventory-deepseek`、`session-log-deepseek`、`session-telemetry-otel`、`session-title-llm`、`compaction-basic`、`command-compact`、`web-search-deepseek` 与 `web-deepseek-api`。会话标题回退到截断式 `session-title`，上下文压缩由 Codex 自身接管。

-----

<a id="understand-the-implementation"></a>
## 了解实现

<details>
<summary>实现内部细节 — 点击展开</summary>

本 bundle 无运行时模块，核心内容在 `cordis.patch.yml`。插入的行如下：

| 行 ID | 用途 |
|---|---|
| `llm-codex-catalog` | 通过 `@deepseek-ai/dsh-agent-loop-codex/model-catalog` 注册 `codex-app-server` provider 路由与动态选择器模型。 |
| `agent-loop-codex` | 注册 `ctx.codexAgentLoop` 与唯一的 `ctx.agents` 工厂；管理单个常驻 `codex app-server --stdio` 进程。 |

静态目录中的模型 ID 仅为兜底元数据。当 `codex` 可用时，动态 `model/list` 结果会覆盖静态列表，未列出的模型 ID 仍可正常解析。

</details>

-----

<a id="further-exploration"></a>
## 延伸阅读

- [codex-web bundle](../codex-web/README.zh.md) — 隐藏 DeepSeek 入口并安装 `codex` preset 的 Web 覆盖层。
- [agent-loop-codex 包](../../core/agent-loop-codex/README.zh.md) — 本层挂载的驱动器。
- [base bundle](../base/README.zh.md) — 本层覆盖的基础行。
- [official bundles](../../util/official-bundles/README.zh.md) — 内置 profile 模板定义。

-----

<a id="model-experience"></a>
## 模型体验

### 代理驱动替换

#### 模型可见内容

该 profile 将每个步骤的准入用户消息组装为有序 `UserInput` 发送给 Codex app-server。默认循环的系统提示词、DSH 工具 schema 与压缩提示均不生效，改由 `agent-loop-codex` 驱动 Codex 自身的提示词与工具集。

#### Token 影响

零 DSH 提示词 Token；请求内容与上下文窗口由 Codex 管理。

#### KV Cache 影响

持久化 Codex 线程在同一 Session 的多轮对话间保持上游前缀缓存有效，直至发生线程重绑或压缩。

## 已知限制与延后工作

<a id="known-limitations-and-deferred-work"></a>

- **其余基础行保持挂载** — 仅禁用所列行；其余基础插件保持挂载但不在 Codex 运行时激活。若未来基础层新增调用 `ctx.llm.stream()` 的行，也需在此禁用。
- **目录仅作展示参考** — 选择器条目不会限制实际发往 Codex 的模型 ID。
- **不注入 DSH 系统提示词** — 后续层注册的 persona 与指令行不会进入 Codex 提示词。
- **默认权限模式** — `permissionMode` 默认为 `approve-for-me`（`workspace-write` 沙箱 + Codex 自动评审）。

<a id="dev-note"></a>
### 开发备忘

<details>
<summary>维护者工作上下文 — 点击展开</summary>

`verify-cordis-config` 要求每个插入的裸包名都声明在本包的 `dependencies` 中。新增子路径行时请保留 `@deepseek-ai/dsh-agent-loop-codex`。

</details>
