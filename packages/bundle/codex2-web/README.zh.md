---
description: "按轮 codex exec 的 Web 覆盖层：通过短生命周期 codex exec --json 子进程驱动 Codex，不启动常驻 app-server 进程。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-codex2-web

[English](README.md) | 中文

## 摘要

`dsh-codex2-web` 是叠加在 `@deepseek-ai/dsh-web-app` 与 `@deepseek-ai/dsh-codex-base` 之上的补丁层。它将 `agent-loop-codex` 切换为 `transport: exec`，禁用 `codex-quota` 与动态 `model/list` 探测从而完全不启动常驻 `codex app-server` 进程，同时隐藏 DeepSeek 账号与导入界面、增加探测 `https://api.openai.com` 的网络代理设置页，并将默认 preset 设为 `codex2`。原生终端与差异卡片、本地 `/` 技能补全、工作区变更、文件、终端与文档预览均保持可用。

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

`codex2-web` profile 按顺序叠加 `dsh-base`、`dsh-web-app`、`dsh-codex-base` 与本 bundle。每轮用户输入仅启动一个短生命周期的 `codex exec --json`（或 `codex exec resume <threadId> --json`）子进程，回合结束后进程立即退出。

`codex2` preset 挂载了 `@deepseek-ai/dsh-skill-filesystem`（扫描项目与用户级的 `.codex/skills`、`.agents/skills` 与 `.claude/skills`，不挂载 `@deepseek-ai/dsh-tool-skill`），在由 Codex 负责模型侧技能发现的同时保留 Web 端 `/` 技能补全与预览。

-----

<a id="understand-the-implementation"></a>
## 了解实现

<details>
<summary>实现内部细节 — 点击展开</summary>

本 bundle 无运行时模块，核心内容位于 `cordis.patch.yml` 与 `presets/codex2.patch.yml`。

| 行 ID | 效果 |
|---|---|
| `agent-loop-codex` | 覆盖为 `transport: exec`、`enableTurnSteer: false`、`maxCompactRecoveries: 0` 与 `maxExecSigkillContinuations: 2`。 |
| `codex-quota` | 禁用，避免为额度轮询启动常驻 `codex app-server` 进程。 |
| `llm-codex-catalog` | 覆盖为 `dynamicDiscovery: false` 并使用静态 Codex 模型列表。 |
| `ui-settings-account` | 禁用：设置页不显示 DeepSeek 账号卡片。 |
| `ui-account-notifications` | 禁用：不显示 DeepSeek 账号通知。 |
| `ui-settings-agent-loop` | 禁用：不显示当前 profile 未挂载的默认循环设置卡片。 |
| `deepseek-chat-import` | 禁用：隐藏 DeepSeek 对话导入入口。 |
| `agent-preset-registry` | 保持启用并将 `default` 设为 `codex2`。 |
| `network-proxy` | 插入网络代理设置页并探测 `https://api.openai.com`。 |
| `preset-codex2` | 插入 `codex2` preset 声明，挂载 `skill-filesystem`。 |

</details>

-----

<a id="further-exploration"></a>
## 延伸阅读

- [codex-base bundle](../codex-base/README.zh.md) — 本层覆盖的循环与模型目录基础行。
- [codex-web bundle](../codex-web/README.zh.md) — 同级的常驻 `codex app-server` Web 覆盖层。
- [web-app bundle](../web-app/README.zh.md) — 本层部分禁用的 Web 基础行。
- [official bundles](../../util/official-bundles/README.zh.md) — 内置 profile 模板定义。

-----

<a id="model-experience"></a>
## 模型体验

### Codex2 preset

#### 模型可见内容

本 preset 中没有任何插件注入 DSH 工具或 DSH 技能目录：`preset-codex2` 仅挂载 `skill-filesystem`（不带 `tool-skill`），让 Web 端 `/` 补全列出本地技能而由 `codex exec` 负责模型侧技能发现。

#### Token 影响

零 DSH preset Token。

#### KV Cache 影响

该 preset 不增加任何请求前缀，因此既不创建也不失效 Codex 缓存条目。

## 已知限制与延后工作

<a id="known-limitations-and-deferred-work"></a>

- **不支持回合内反向 RPC** — `codex exec --json` 为非交互式执行；运行中 `turn/steer` 插话、Web 审批弹窗、原生 `collaborationMode: plan` 与 `thread/compact/start` 需使用 `codex-web`（`app-server`）profile。
- **不含侧边栏额度卡片** — 禁用了 `codex-quota`，确保本 profile 绝不拉起常驻 `codex app-server` 进程。
- **静态模型选择器** — `llm-codex-catalog` 关闭了 `model/list` 探测；未列出的模型 id 仍可通过配置指定。

<a id="dev-note"></a>
### 开发备忘

<details>
<summary>维护者工作上下文 — 点击展开</summary>

`codex2-web` 复用 `@deepseek-ai/dsh-codex-base`，仅覆盖传输模式、目录探测开关、额度远端与默认 preset，使完整的 `codex-web`（`app-server`）profile 得以并行保留。

</details>
