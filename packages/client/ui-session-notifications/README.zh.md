---
description: "窗口在后台时，会话完成或需要用户处理时发出系统通知。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-session-notifications

[English](README.md) | 中文

## 概述

使用**设置 → 通用 → 通知**中的**会话完成或需要你处理时通知我**，在会话回合结束，或该会话开始等待计划确认、提问或批准，且窗口没有在聚焦的主视图中显示该会话时，发出系统通知。点击通知会回到应用并打开该会话。该偏好保存在宿主上。Web 在用户打开开关并授予浏览器权限之前保持关闭。Desktop 在用户尚未写入覆盖值时视为开启。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

Web bundle 挂载本插件。`cursor-web` 继承该行。宿主 `enabled` 字段默认为 `false`。浏览器开关通过共享配置表单写入该字段。在 Desktop 上，开关在用户写入覆盖值之前显示为开启，因为 Desktop 壳无需页面权限提示即可显示原生通知。

通知标题是会话显示标题。正文为以下之一：任务已完成、任务失败、计划待确认、等待你的回答、等待批准。通知不包含模型回复正文。

插件启动后的第一份状态表快照不会通知，因此刷新页面不会重放更早的完成。可见且聚焦的主视图正在显示的会话不会通知。关闭开关会停止后续通知，也不会重放关闭期间发生的状态变化。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节 — 点击展开</summary>

客户端监视 `ctx.uiSession.sessionStatus`。当某个会话的 `running` 从 `true` 变为 `false`，或出现新的 `pendingInteraction` key 时发出通知。它不使用 `completionUnread` 的上升沿，否则用户看完会话再离开时，会为已经看过的完成再通知一次。

当 Desktop preload 暴露 `window.dshDesktop.notifications` 时走该接口，否则使用浏览器 `Notification` API。Desktop 主进程拥有原生通知、任务栏闪烁和 Dock 弹跳，并把被点击的会话标识发回页面。页面通过 `ctx.uiWorkspace.openSession` 打开该会话。

监视器仅在 `remoteAccess` 允许 `sessionStatus/follow` 时安装，因此 LiveShare 查看者不会发出这些通知。

</details>

-----

<a id="further-exploration"></a>
## 进一步阅读

- [会话状态](../ui-session-status/README.zh.md) — 运行状态、待交互请求和阅读提醒。
- [工作区浏览器](../ui-workspace/README.zh.md) — 从通知点击打开会话。
- [Desktop 应用](../../../apps/desktop/README.zh.md) — 原生通知送达。

-----

<a id="model-experience"></a>
## 模型体验

无，因为会话通知不增加工具、提示词或会话事件。

#### KV Cache 影响

无；通知送达不组装模型请求。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- **页面已关闭或应用已退出** — 通知需要仍在运行的页面。关闭浏览器标签或退出 Desktop 会停止送达。
- **宿主重启** — 阅读状态随宿主重置；本插件不持久化错过的完成。
- **Cursor 工具审批** — Cursor 原生工具审批不进入 DSH 待交互表，因此不会发出这些通知。
- **失败分类竞态** — `completionFailed` 可能在 `running` 变为 false 之后才到达。此时通知使用完成文案。
- **无声音、标题角标或图标角标** — 送达仅为系统通知。

<a id="dev-note"></a>
### 开发备注

无。
