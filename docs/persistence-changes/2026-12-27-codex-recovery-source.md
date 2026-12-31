---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-27-codex-recovery-source

English | [中文](2026-12-27-codex-recovery-source.zh.md)

## Summary

Adds the attribution-only codex-recovery user-message source kind for durable Codex exec SIGKILL continuation notices.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Existing records remain valid because the new kind is additive. Session readers already accept any non-empty source kind string and preserve unknown attribution metadata, so older readers keep the recovery notice text and JSON source fields. New readers preserve historical messages that lack this kind. Absence of codex-recovery keeps prior behavior.

<a id="verification"></a>
## Verification

pnpm exec vitest run packages/core/agent-loop-codex/tests/: 7 test files (35 tests) passed, including durable codex-recovery notices logged on codex exec SIGKILL in-turn continuation.

<a id="dev-note"></a>
## Dev Note

None.
