---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-21-cursor-recovery-source

English | [中文](2026-12-21-cursor-recovery-source.zh.md)

## Summary

Adds the attribution-only cursor-recovery user-message source kind for durable Cursor in-turn recovery notices.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Existing records remain valid because the new kind is additive. Session readers already accept any non-empty source kind string and preserve unknown attribution metadata, so older readers keep the recovery notice text and JSON source fields. New readers preserve historical messages that lack this kind. Absence of cursor-recovery keeps prior behavior.

<a id="verification"></a>
## Verification

pnpm run test packages/core/agent-loop-cursor/tests/recovery.spec.ts: 9 tests passed, including a durable cursor-recovery notice logged on checkpoint recovery.

<a id="dev-note"></a>
## Dev Note

None.
