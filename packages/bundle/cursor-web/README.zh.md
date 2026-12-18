---
description: "Cursor 的 Web 覆盖层：隐藏 DeepSeek 账号、通知、导入与默认驱动器设置界面，并安装 cursor agent preset。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-cursor-web

[English](README.md) | 中文

## 概述

`dsh-cursor-web` 是叠加在 `@deepseek-ai/dsh-web-app` 与 `@deepseek-ai/dsh-cursor-base` 之上的 patch 层。它禁用 DeepSeek 账号设置卡、账号通知、默认 agent 驱动器设置卡与 DeepSeek 对话导入，然后把 Web preset 注册表的默认值设为 `cursor` preset。它还挂载 Cursor 的 Models 卡登录扩展与首次运行凭据对话。其余 Web 能力——对话、模型选择器、工具卡片、工作区改动、文件、终端与文档预览——都保持挂载。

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

`cursor-web` profile 按顺序列出 `dsh-base`、`dsh-web-app`、`dsh-cursor-base` 与本 bundle。该层只寻址 Web bundle 声明的行，因此 `cursor-headless` 不会遇到未知目标。用户 patch 可以重新启用任意隐藏行或选择其他 preset。

`cursor` preset 只挂载面向 Web 桥接的行：`@deepseek-ai/dsh-skill-filesystem`（配置 `.cursor/skills` 与 `.claude/skills` 的项目根和用户根，不挂载 `@deepseek-ai/dsh-tool-skill`）让 `/` 技能补全和预览与 Cursor 本地技能目录保持一致，以及 `@deepseek-ai/dsh-plan-mode` 将 Web 计划界面桥接到 Cursor 原生计划模式。Cursor 仍负责其运行的系统提示、工具、审批与上下文管理，因此继续省略 DSH persona、文件系统、Shell 与压缩行。

-----

<a id="understand-the-implementation"></a>
## 理解实现

本包没有运行时模块，实质是 `cordis.patch.yml` 与 `presets/cursor.patch.yml`。

| 行 | 效果 |
|---|---|
| `ui-settings-account` | 禁用：设置页不再显示 DeepSeek 账号卡。 |
| `ui-account-notifications` | 禁用：不再显示 DeepSeek 账号通知。 |
| `ui-settings-agent-loop` | 禁用：不再显示本 profile 未挂载的默认驱动器设置卡。 |
| `deepseek-chat-import` | 禁用：不再提供 DeepSeek 对话导入。 |
| `agent-preset-registry` | 保持启用，默认值 `cursor`。 |
| `preset-cursor` | 插入的声明，挂载 `skill-filesystem`（供 Web `/` 技能补全）与 `plan-mode`（供 Web 计划界面）。 |
| `network-proxy` | 插入的声明，挂载 `@deepseek-ai/dsh-client-ui-settings-network-proxy`（`probeUrl: https://api2.cursor.sh`），用于出站 HTTP/HTTPS/HTTP2 代理设置。 |
| `ui-settings-cursor` | 插入的声明，挂载 `@deepseek-ai/dsh-client-ui-settings-cursor`，用于 Models 卡上的 Cursor 登录与首次运行引导。 |

模型选择器继续使用 `cursor-base` 挂载的 `cursor-sdk` 目录，因此无需 DeepSeek provider 即可显示 Cursor 模型。

-----

<a id="further-exploration"></a>
## 进一步探索

- [cursor-base bundle](../cursor-base/README.zh.md) — 本层依赖的驱动器与目录行。
- [web-app bundle](../web-app/README.zh.md) — 本层部分禁用的 Web 行。
- [agent-preset 包](../../preset/agent-preset/README.zh.md) — `preset-cursor` 使用的声明格式。
- [official bundles](../../util/official-bundles/README.zh.md) — 内置 profile 模板。

-----

<a id="model-experience"></a>
## 模型体验

### Cursor preset

#### 模型看到什么

没有任何 DSH preset 插件贡献 DSH 工具或 DSH 技能目录：`preset-cursor` 只挂载 `skill-filesystem` 而不挂载 `tool-skill`，使 Web `/` 补全能列出项目与用户技能，而面向模型的技能发现仍由 `@cursor/sdk` 负责；`plan-mode` 仅将记录的计划状态桥接到 Cursor 原生计划模式。每次 Cursor 运行只接收 Cursor 驱动器组装的提示与 Cursor 自己的框架提示。

#### Token 影响

不产生 DSH preset token。

#### KV Cache 影响

该 preset 不添加请求前缀，因此既不会创建也不会使 Cursor 缓存条目失效。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **Web 行仍在别处挂载** — 被禁用的行仍由 `dsh-web-app` 声明；未挂载本层的自定义 profile 会保留它们。
- **没有 Cursor 的 DSH 设置** — 本层隐藏账号与驱动器设置卡，但不新增 Cursor 设置页；`CURSOR_API_KEY`、运行时与模型列表来自 profile patch、环境或凭证文件。
- **preset 不挂载 DSH 工具** — 向 `preset-cursor` 添加 DSH 工具或 `tool-skill` 要么不会被 Cursor 运行使用，要么会与 Cursor 自身的技能目录重复。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文 — 点击展开</summary>

声明该 preset 只是为了让 `agent-preset-registry` 的默认值指向已注册的 preset。不要指望在此添加 `@deepseek-ai/dsh-persona` 就能让 Cursor 使用它。

</details>
