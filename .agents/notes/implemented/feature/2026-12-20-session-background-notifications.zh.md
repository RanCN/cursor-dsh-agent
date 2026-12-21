# Agent Note: 会话后台通知监视状态过渡

Status: implemented

[English](2026-12-20-session-background-notifications.md) | 中文

## 问题

用户在其他应用中时，会话可能已经完成、失败，或正在等待计划确认或提问。Web 客户端已经在侧栏记录未读完成和待交互请求，但后台窗口、隐藏的 Desktop 窗口或失焦标签页不会发出系统提醒。`cursor-web` 使用 `@deepseek-ai/dsh-agent-loop-cursor`，它已经发出与默认循环相同的 `turn/end` 和 `agent/status` 生命周期，因此缺的是送达，而不是修改 Cursor 循环。

## 决策

[`@deepseek-ai/dsh-client-ui-session-notifications`](../../../../packages/client/ui-session-notifications/README.zh.md) 监视 `ctx.uiSession.sessionStatus`，当某个会话的 `running` 从 `true` 变为 `false`，或出现新的 `pendingInteraction` key，且可见且聚焦的主视图没有显示该会话时，发出系统通知。启动后的第一份快照不会通知。送达使用浏览器 `Notification` API；当存在 `window.dshDesktop.notifications` 时改走 Desktop IPC。点击通知通过 `ctx.uiWorkspace.openSession` 打开该会话。

宿主 `enabled` 字段默认为 `false`，避免 Web 页面在启动时请求通知权限。Desktop 在用户尚未写入覆盖值时视为开启。本插件不修改 `agent-loop-cursor`。

## 考虑过的替代方案

**按 `completionUnread` 上升沿通知。** 用户看着会话完成时，未读标记会被抑制，直到离开该视图。之后失焦会看起来像一次新的未读完成，从而为用户已经看过的结果再通知一次。

**增加 Cursor 循环完成事件。** Cursor 驱动已经发布共享的 Agent 生命周期。第二条完成通道会重复 `turn/end` 和 `agent/status`，并不能改善后台送达。

**默认打开 Web 通知。** 浏览器权限提示需要用户手势。默认打开开关要么静默失败，要么在启动时弹出提示。

## 后果

用户可以离开正在运行的会话，并在页面仍打开时得知它已完成或需要处理。已关闭的标签页、已退出的 Desktop、宿主重启以及 Cursor 原生工具审批仍不在这条送达路径内。当 `completionFailed` 在 `running` 变为 false 之后才到达时，失败文案可能落后一次状态更新。
