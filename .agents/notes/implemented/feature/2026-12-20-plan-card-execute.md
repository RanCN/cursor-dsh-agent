# Agent Note: Latest plan cards can approve a submitted plan

Status: implemented

English | [中文](2026-12-20-plan-card-execute.zh.md)

## Problem

Plan review lives on the pending `exit_plan_mode` wait. After the user dismisses that review, asks for changes, or the turn ends, the persistent Markdown card only opens the document. Approving the revised plan then required leaving plan mode and sending another message.

## Decision

While plan mode is the effective target, the latest submitted plan card and its sidebar preview show Execute beside Open. Execute runs `/plan approve`. That command settles a waiting review as Approve through the process-local registry in `dsh-user-questions`, or leaves plan mode and queues the implementation notice. The `plan` projection records `latestCallId` so only that invocation is executable. Historical cards stay read-only. Requesting changes still dismisses the review without calling `exit_plan_mode`, and chat can still revise the previous plan. Cursor Plan Mode reviews every new `exit_plan_mode` or `createPlan` submission, and dismissing a review cancels the Cursor run so the turn ends successfully while plan mode stays active.

## Alternatives considered

**Keep approval only on the pending review panel.** After Request changes or dismissal the panel is gone, so the revised card still cannot start implementation.

**Make the plan Markdown editable.** The submitted document is the reviewed artifact. Editing it in the card would create a second plan the model never submitted.

**Allow Execute on every historical card.** Older submissions are superseded. Approving them would implement a plan the latest review replaced.

## Consequences

Users can approve the latest unapproved plan from the card after the review closes. `/plan approve` is a reserved `/plan` argument and rejects attachments. Clients that still read `{ active, pending }` must also accept `latestCallId`. A waiting review and the command share one in-process registry, so a Host restart drops the wait and leaves `/plan approve` to approve from the logged submission.
