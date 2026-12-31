---
description: "Codex 的 Web 覆盖层：隐藏 DeepSeek 账号、通知、导入与默认循环设置界面，并安装 codex agent preset。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-codex-web

[English](README.md) | 中文

## 摘要

`dsh-codex-web` 是叠加在 `@deepseek-ai/dsh-web-app` 与 `@deepseek-ai/dsh-codex-base` 之上的补丁层。它禁用 DeepSeek 账号设置卡片、账号通知、默认代理循环设置卡片与 DeepSeek 对话导入器，新增探测 `https://api.openai.com` 的网络代理设置项，并将 Web preset 注册表默认值设为 `codex`。其余所有 Web 能力——对话、模型与思考强度选择器、原生终端与差异卡片、Plan 预览、工作区变更、文件、终端与文档预览——均保持启用。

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

`codex-web` profile 按顺序叠加 `dsh-base`、`dsh-web-app`、`dsh-codex-base` 与本 bundle。本层仅修改 Web bundle 声明的行；用户补丁可重新启用被隐藏的行或切换其他 preset。

`codex` preset 挂载了两类 Web 桥接行：其一是 `@deepseek-ai/dsh-skill-filesystem`（扫描项目与用户级的 `.codex/skills`、`.agents/skills` 与 `.claude/skills`，不挂载 `@deepseek-ai/dsh-tool-skill`），使 `/` 技能补全与预览可用；其二是隔离的 `@deepseek-ai/dsh-plan-mode` 组，保持 `/plan`、输入框 Plan 芯片、右侧 Plan 预览与 Plan 审批卡片完整可用，由 `dsh-agent-loop-codex` 桥接到 Codex 原生协作模式。

-----

<a id="understand-the-implementation"></a>
## 了解实现

<details>
<summary>实现内部细节 — 点击展开</summary>

本 bundle 无运行时模块，核心内容位于 `cordis.patch.yml` 与 `presets/codex.patch.yml`。

| 行 ID | 效果 |
|---|---|
| `ui-settings-account` | 禁用：设置页不显示 DeepSeek 账号卡片。 |
| `ui-account-notifications` | 禁用：不显示 DeepSeek 账号通知。 |
| `ui-settings-agent-loop` | 禁用：不显示当前 profile 未挂载的默认循环设置卡片。 |
| `deepseek-chat-import` | 禁用：隐藏 DeepSeek 对话导入入口。 |
| `agent-preset-registry` | 保持启用并将 `default` 设为 `codex`。 |
| `network-proxy` | 插入网络代理设置页并探测 `https://api.openai.com`。 |
| `preset-codex` | 插入 `codex` preset 声明，挂载 `skill-filesystem` 与隔离的 `plan-mode`。 |

模型选择器继续使用 `codex-base` 挂载的 `codex-app-server` 目录，在无 DeepSeek provider 的前提下展示动态模型、思考强度与图片输入能力。

</details>

-----

<a id="further-exploration"></a>
## 延伸阅读

- [codex-base bundle](../codex-base/README.zh.md) — 本层依赖的循环与模型目录行。
- [web-app bundle](../web-app/README.zh.md) — 本层部分禁用的 Web 基础行。
- [agent-preset 包](../../preset/agent-preset/README.zh.md) — `preset-codex` 所用的声明格式。
- [official bundles](../../util/official-bundles/README.zh.md) — 内置 profile 模板定义。

-----

<a id="model-experience"></a>
## 模型体验

### Codex preset

#### 模型可见内容

本 preset 中没有任何插件注入 DSH 工具或 DSH 技能目录：`preset-codex` 仅挂载 `skill-filesystem`（不带 `tool-skill`），让 Web 端 `/` 补全列出本地技能而由 Codex 负责模型侧技能发现。隔离的 `plan-mode` 行仅维护日志中的 `plan/mode` 状态，由 `agent-loop-codex` 映射为 Codex 原生 `collaborationMode: "plan"`。

#### Token 影响

零 DSH preset Token。

#### KV Cache 影响

该 preset 不增加任何请求前缀，因此既不创建也不失效 Codex 缓存条目。

## 已知限制与延后工作

<a id="known-limitations-and-deferred-work"></a>

- **其他组合中的 Web 行不受影响** — 被禁用的行仍由 `dsh-web-app` 声明，未挂载本层的自定义 profile 仍会保留它们。
- **暂无专属 Codex 登录卡片** — 本层隐藏了 DeepSeek 账号卡片，认证依赖本机 `codex login`；独立 Codex 设置卡片延后提供。
- **preset 中不含 DSH 工具** — 向 `preset-codex` 添加 DSH 工具或 `tool-skill` 会被 Codex 忽略或造成技能目录重复。

<a id="dev-note"></a>
### 开发备忘

<details>
<summary>维护者工作上下文 — 点击展开</summary>

`preset-codex` 参照 `cursor-web` 将 `plan-mode` 隔离在 `cordis:group` 中，从而在不引入 DSH 默认工具循环的前提下写入 `plan/mode` 事件。

</details>
