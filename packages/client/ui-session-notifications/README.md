---
description: "System notifications when a Session finishes or waits for the user while the window is in the background."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-session-notifications

English | [中文](README.zh.md)

## Summary

Use **Notify when a session finishes or needs you** in **Settings → General → Notifications** to raise a system notification when a Session turn ends, or when that Session starts waiting for a plan review, question, or approval, and the window is not showing that Session in a focused main view. Clicking the notification returns to the application and opens the Session. The preference is stored on the Host. Web keeps the switch off until the user enables it and grants browser permission. Desktop treats a missing user override as on.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

The Web bundle mounts this plugin. `cursor-web` inherits that row. The Host `enabled` field defaults to `false`. The browser switch writes that field through the shared configuration form. On Desktop, the switch appears on until the user stores an override, because the Desktop shell can show a native notification without a page permission prompt.

A notification title is the Session display title. The body is one of: task finished, task failed, plan ready for review, waiting for your answer, or waiting for approval. The notification does not include model reply text.

The first status-table snapshot after the plugin starts does not notify, so a reload does not replay earlier completions. A Session the visible, focused main view is showing does not notify. Turning the switch off stops later notifications and does not replay transitions that happened while it was off.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The Client watches `ctx.uiSession.sessionStatus`. It notifies when a Session's `running` value changes from `true` to `false`, or when a new `pendingInteraction` key appears. It does not use `completionUnread` rising edges, because leaving a Session after watching it finish would otherwise notify a completion the user already saw.

Delivery uses `window.dshDesktop.notifications` when the Desktop preload exposes it, and the browser `Notification` API otherwise. Desktop main owns the native notification, taskbar flash, and Dock bounce, and sends the clicked Session identity back to the page. The page opens that Session through `ctx.uiWorkspace.openSession`.

The watcher installs only while `remoteAccess` allows `sessionStatus/follow`, so a LiveShare viewer does not raise these notifications.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Session status](../ui-session-status/README.md) — running state, pending interactions, and reading reminders.
- [Workspace browser](../ui-workspace/README.md) — opening a Session from a notification click.
- [Desktop application](../../../apps/desktop/README.md) — native notification delivery.

-----

<a id="model-experience"></a>
## Model Experience

None, as Session notifications add no tools, prompts, or Session events.

#### KV Cache effect

None; notification delivery does not assemble model requests.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Closed page or quit application** — notifications require a live page. Closing the browser tab or quitting Desktop stops delivery.
- **Host restart** — reading state resets with the Host; this plugin does not persist missed completions.
- **Cursor tool approvals** — Cursor-native tool approvals do not enter the DSH pending-interaction table, so they do not raise these notifications.
- **Failure classification race** — `completionFailed` can arrive after `running` becomes false. The notification then uses the finished copy.
- **No sound, title badge, or favicon badge** — delivery is a system notification only.

<a id="dev-note"></a>
### Dev Note

None.
