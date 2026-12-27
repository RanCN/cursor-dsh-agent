---
description: "Comagic 的 Web 覆盖层：隐藏 DeepSeek 账号、通知、导入与默认驱动器设置界面，并安装 comagic agent preset。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-comagic-web

[English](README.md) | 中文

## 概述

`dsh-comagic-web` 是叠加在 `@deepseek-ai/dsh-web-app` 与 `@deepseek-ai/dsh-comagic-base` 之上的 patch 层。它禁用 DeepSeek 账号设置卡、账号通知、默认 agent 驱动器设置卡与 DeepSeek 对话导入，然后把 Web preset 注册表的默认值设为 `comagic` preset。其余 Web 能力——对话、模型选择器、工具卡片、工作区改动、文件、终端与文档预览——都保持挂载。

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

`comagic-web` profile 按顺序列出 `dsh-base`、`dsh-web-app`、`dsh-comagic-base` 与本 bundle。该层只寻址 Web bundle 声明的行。用户 patch 可以重新启用任意隐藏行或选择其他 preset。

`comagic` preset 只挂载 Web 桥接行：`@deepseek-ai/dsh-skill-filesystem`（配置了 `.claude/skills` 的项目与用户根，且不挂 `@deepseek-ai/dsh-tool-skill`），以便 `/` 技能补全与预览列出本地技能。Comagic 仍负责其运行的系统提示、工具、审批与上下文管理，因此 DSH persona、文件系统、shell 或压缩行保持省略。这一期组合不挂载 Plan 模式。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节 — 点击展开</summary>

该组合包没有运行时模块；其实质是 `cordis.patch.yml` 加上 `presets/comagic.patch.yml`。

| 行 | 效果 |
|---|---|
| `ui-settings-account` | 禁用：设置中不出现 DeepSeek 账号卡。 |
| `ui-account-notifications` | 禁用：不出现 DeepSeek 账号通知。 |
| `ui-settings-agent-loop` | 禁用：不为该 profile 未挂载的默认驱动器提供设置卡。 |
| `deepseek-chat-import` | 禁用：不出现 DeepSeek 对话导入。 |
| `agent-preset-registry` | 保持启用，且 `default: comagic`。 |
| `preset-comagic` | 插入的声明，挂载用于 Web `/` 技能补全的 `skill-filesystem`。 |

模型选择器继续使用 `comagic-base` 挂载的 `comagic-cli` 目录，因此无需 DeepSeek provider 也能看到 Comagic 模型。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [comagic-base 组合包](../comagic-base/README.zh.md) — 本层所依赖的驱动器与目录行。
- [web-app 组合包](../web-app/README.zh.md) — 本层部分禁用的 Web 行。
- [agent-preset 包](../../preset/agent-preset/README.zh.md) — `preset-comagic` 使用的声明格式。
- [官方组合包](../../util/official-bundles/README.zh.md) — 随附的 profile 模板。

-----

<a id="model-experience"></a>
## 模型体验

### Comagic preset

#### 模型看到什么

没有 DSH preset 插件向模型贡献 DSH 工具或 DSH 技能目录：`preset-comagic` 挂载不含 `tool-skill` 的 `skill-filesystem`，以便 Web `/` 补全列出项目与用户技能，同时由 Comagic 负责面向模型的技能发现。每次 Comagic 运行收到 Comagic 驱动器组装的提示以及 Comagic 自己的 harness 提示。

#### Token 影响

DSH preset token 为零。

#### KV Cache 影响

该 preset 不添加请求前缀，因此既不创建也不使 Comagic 缓存条目失效。

## 已知限制与暂缓事项

<a id="known-limitations-and-deferred-work"></a>

- **Web 行在别处仍保持挂载** — 被禁用的行仍由 `dsh-web-app` 声明；挂载 Web bundle 但不挂本层的自定义 profile 会保留它们。
- **没有 Comagic 的 DSH 设置页** — 本层隐藏账号与驱动器卡片，但不增加 Comagic 设置页；登录仍由 `comagic login` 负责。
- **preset 中没有 DSH 工具** — 向 `preset-comagic` 添加 DSH 工具或 `tool-skill`，要么被 Comagic 运行忽略，要么与 Comagic 自己的技能目录重复。
- **没有 Plan preset** — 该组合不挂载 `dsh-plan-mode`，也不传入 `--agent plan`。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文 — 点击展开</summary>

preset 声明之所以存在，只是因为 `agent-preset-registry` 的默认值必须指向一个已注册 preset。不要在这里添加 `@deepseek-ai/dsh-persona` 并期望 Comagic 使用它。

</details>
