---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-21-cursor-recovery-source

[English](2026-12-21-cursor-recovery-source.md) | 中文

## 概述

为 Cursor 回合内恢复通知新增仅作归因的 cursor-recovery 用户消息来源种类。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-21-cursor-recovery-source
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-11-25-latest-reminder-source"
    after: "11a33aa0ce4490a84efa6d7b980a21fde53e743eb1e32b59692d946724210025"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-25-latest-reminder-source"
    after: "d6847cd753a55b08141ea77fb430e58aa5613e131b2475aff4fc354465a4cda5"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-25-latest-reminder-source"
    after: "aa600ab024143b8793334155b1ea0a72a56d2da9b4a51bbbbe8fd53e9da4c10d"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-25-latest-reminder-source"
    after: "abb1bbf29d69c135a148e578f4fbea3e2120928b8c5f747e2280dd93bd1f5c14"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

已有记录仍然有效，因为该种类是增量添加。Session 读取方已经接受任意非空 source.kind 字符串并保留未知归因元数据，因此旧读取方仍能保留恢复通知正文和 JSON 来源字段。新读取方会保留不含该种类的历史消息。缺少 cursor-recovery 时保持原有行为。

<a id="verification"></a>
## 验证

pnpm run test packages/core/agent-loop-cursor/tests/recovery.spec.ts：9 个测试通过，其中包括检查点恢复时写入持久化 cursor-recovery 通知。

<a id="dev-note"></a>
## 开发备注

无。
