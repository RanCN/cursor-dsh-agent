---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-27-codex-recovery-source

[English](2026-12-27-codex-recovery-source.md) | 中文

## 概述

为 Codex exec 遇到 SIGKILL 时的回合内续跑通知新增仅作归因的 codex-recovery 用户消息来源种类。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-27-codex-recovery-source
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-21-cursor-recovery-source"
    after: "e3365fbed26b58cd14ea51223cabe8ed1fffa10e6e4d11ed5fe21b7e675af9da"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-21-cursor-recovery-source"
    after: "9923e98f891721700d08c09fb3d946be301cd0deeb34a16660a764e88f64e464"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-21-cursor-recovery-source"
    after: "3644291a8ea49a3aea7e3399b214d15c8a9040e1e08622f7c5a13044ef3abdb7"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-21-cursor-recovery-source"
    after: "1e14cf28a6d1bf8562915cb6847fc77ddc3bacc1fc1830b3071205da01b03db1"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

由于新增种类属于增量扩展，已有记录仍然有效。Session 读取方已接受任意非空 source kind 字符串并保留未知归因元数据，因此旧版读取方会保留恢复通知正文与 JSON source 字段。新版读取方兼容缺少该种类的历史消息。缺少 codex-recovery 时保持原有行为。

<a id="verification"></a>
## 验证

pnpm exec vitest run packages/core/agent-loop-codex/tests/：7 个测试文件（35 项测试）全部通过，包含 codex exec 触发 SIGKILL 自动续跑时写入持久化 codex-recovery 通知的用例。

<a id="dev-note"></a>
## 开发备注

无。
