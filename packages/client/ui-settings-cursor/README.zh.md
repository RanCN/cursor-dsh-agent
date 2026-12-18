---
description: "dsh Web 客户端的 Cursor Models 卡登录扩展与首次运行 Cursor 凭据引导。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-settings-cursor

[English](README.md) | 中文

## 概述

在 `cursor-web` profile 中使用本包，以便用户在 Web UI 启动后登录 Cursor 或粘贴 Cursor API Key。Models 卡会显示登录状态、登录、取消和退出。首次运行引导在既没有已保存密钥、也没有未过期登录时提供同样两条路径。浏览器永远拿不到铸出的密钥。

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

仅在同时挂载 Cursor 登录 Host 行与 Models 页的 Web 组合中挂载本插件。库存 `web-app` 不会加载它。

```yaml
- id: ui-settings-cursor
  name: '@deepseek-ai/dsh-client-ui-settings-cursor'
```

首次运行对话出现在欢迎说明和 DeepSeek 步骤之后。保存 `CURSOR_API_KEY` 或完成 Cursor 登录会结束该步骤。稍后配置则把 Models 页留作完成设置的位置。

-----

<a id="understand-the-implementation"></a>
## 理解实现

Host 半侧是空的 Loader 行。浏览器半侧以 `llm-cursor-catalog` 注册 `settings.models.provider-card`，并以顺序 `1` 注册 `settings.onboarding`。登录在点击时预开空白标签页，再把它导航到 `cursor.login` 流给出的 URL。弹窗被拦截时展示可复制的 URL。API Key 写入走 `credentials.set`。登录状态来自 `cursor.status`，其中从不包含铸出的密钥。

-----

<a id="further-exploration"></a>
## 进一步探索

- [Models 设置](../ui-settings-models/README.zh.md) — 本插件扩展的提供方卡片与 API Key 字段。
- [Cursor 驱动器](../../core/agent-loop-cursor/README.zh.md) — 凭据解析与 Cursor 登录 Host Remote。
- [cursor-web 组合包](../../bundle/cursor-web/README.zh.md) — 挂载本插件的 profile。

-----

<a id="model-experience"></a>
## 模型体验

无。本包是浏览器侧 UI 插件层，不注册任何面向模型的内容。

#### KV Cache 影响

无。本包既不组装也不发送提供方请求。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **Models 页绿点仍按密钥判断** — 只登录、不粘贴 Key 的用户仍可能看到缺密钥标记，因为记录描述不含到期时间；卡片扩展会显示登录状态。
- **退出登录只作用于本地** — 退出会删除已保存的登录记录；若要让铸出的密钥失效，请到 Cursor 控制台吊销。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文 — 点击展开</summary>

本插件不得在运行时导入 `ui-settings-models` 的值。允许的边是 slot 注册与 type-only 导入。

</details>
