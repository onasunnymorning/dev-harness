# ADR 0031 · Reconcile an interrupted merge before reporting a stop

Implemented and awaiting review. Extends [ADR 0013](0013-integration-approval-and-merge.md)
and [ADR 0016](0016-reported-feature-workflow.md).

## Context

A user can cancel, or the active-time limit can expire, after the server
applied a simulated merge but before the Activity returned. E08 then
reported `CANCELLED` or `BLOCKED` while `main` already contained the merge.

## Decision

When E08 stops after it started the merge Activity, it first runs
`reconcileMerge`. This Activity is outside the cancellation and active-time
scopes and has the usual three delivery attempts. It only reads. It has three outcomes.

- `NOT_MERGED`: no merge intent was recorded, or the server confirmed the
  rejection of the last attempt. The stop is reported as before.
- `COMPLETED`: the receipt matches the approval and `main` contains the
  merged SHA. The harness archives the normal completion evidence and the
  execution ends `COMPLETED`, even if the user asked to cancel.
- `UNCONFIRMED`: an intent exists without a receipt after a short wait.
  The stop reason says that the merge outcome is unconfirmed. The same
  applies when the reconciliation itself fails.

The workflow uses the patch marker `e08-interrupted-merge`, so recorded
histories replay unchanged. The standalone E06 workflow is unchanged.
