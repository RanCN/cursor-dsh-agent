# Agent Note: Session background notifications watch status transitions

Status: implemented

English | [中文](2026-12-20-session-background-notifications.zh.md)

## Problem

A Session can finish, fail, or wait for a plan review or question while the user is in another application. The Web client already records unread completions and pending interactions in the sidebar, but a background window, hidden Desktop window, or unfocused tab produced no system reminder. `cursor-web` uses `@deepseek-ai/dsh-agent-loop-cursor`, which already emits the same `turn/end` and `agent/status` lifecycle as the default loop, so the missing piece was delivery, not a Cursor-loop change.

## Decision

[`@deepseek-ai/dsh-client-ui-session-notifications`](../../../../packages/client/ui-session-notifications/README.md) watches `ctx.uiSession.sessionStatus` and raises a system notification when a Session's `running` value changes from `true` to `false`, or when a new `pendingInteraction` key appears, unless the visible focused main view is showing that Session. The first snapshot after start does not notify. Delivery uses the browser `Notification` API, or Desktop IPC when `window.dshDesktop.notifications` is present. Clicking a notification opens the Session through `ctx.uiWorkspace.openSession`.

The Host `enabled` field defaults to `false` so a Web page does not request notification permission at boot. Desktop treats a missing user override as on. The plugin does not change `agent-loop-cursor`.

## Alternatives considered

**Notify on `completionUnread` rising edges.** Watching a Session finish suppresses the unread flag until the view leaves. A later blur would then look like a new unread completion and notify a result the user already saw.

**Add a Cursor-loop completion event.** The Cursor driver already publishes the shared Agent lifecycle. A second completion channel would duplicate `turn/end` and `agent/status` without improving background delivery.

**Default Web notifications on.** Browser permission prompts require a user gesture. Defaulting the switch on would either fail silently or prompt at boot.

## Consequences

Users can leave a running Session and still learn that it finished or needs them, provided the page remains open. Closed tabs, quit Desktop, Host restart, and Cursor-native tool approvals remain outside this delivery path. Failure copy can lag one status update when `completionFailed` arrives after `running` becomes false.
