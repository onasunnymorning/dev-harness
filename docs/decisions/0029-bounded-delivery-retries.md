# ADR 0029 · Bounded retries for temporary delivery failures

Implemented and awaiting review. Extends [ADR 0012](0012-pull-request-reconciliation.md),
[ADR 0013](0013-integration-approval-and-merge.md) and
[ADR 0021](0021-confirmed-merge-retry.md).

## Context

E06 returned a completed `BLOCKED` result whenever delivery or simulated
merge caught an error. Temporal therefore had no opportunity to retry a
temporary outage. E08 could ask the operator to replan after a single
failed PR lookup, even when the reviewed checkpoint was still valid.

## Decision

Temporal owns the retry schedule. The E06 and E08 workers supply the
current Activity attempt to delivery. Each invocation of `deliver` or
`finish` has at most three attempts in total. The existing exponential
backoff is capped at three seconds. Heartbeats, cancellation, Activity
timeouts and the E08 active-time limit still apply. Worker loss also
consumes an attempt. Waiting for a retry uses active time and consumes
no model request or repair cycle.

Only the following delivery failures qualify for automatic recovery.

- A PR lookup, PR read, merge receipt read or protected CI read returns
  HTTP 408, 429, 500, 502, 503 or 504. The adapter also recognizes its
  own read timeout and specific socket, connection and timeout codes.
  Caller cancellation takes precedence. A missing merge receipt (404)
  remains an observation that no receipt was found.
- Node SQLite reports `SQLITE_BUSY` or `SQLITE_LOCKED`, including extended
  results with those primary codes. Delivery limits synchronous metadata
  waits to 250 ms so a single lock wait fits inside the three-second
  heartbeat window. The operation lock still fails immediately on contention.
- An integration check reports `timeout` or `infrastructure`. These outcomes
  say nothing about the code, so the harness does not archive them. Only
  `passed` and `failed` results are stored and reused. A result archived
  with one of these statuses by an earlier version still blocks.

Classification uses status and error codes. The retry diagnostic contains
the operation and a fixed category or code. Response bodies, nested causes
and exception text cannot request retries. Invalid approvals, changed PR
targets or refs, failed checks, bad evidence, permission failures and
unclassified errors block immediately. Parallel delivery drains every
component and gives a permanent failure priority over a temporary one.

## Recovery and evidence

An intermediate failure raises a retryable Activity error without creating
a blocked report or inbox decision. The final attempt records the failure
with the available checkpoints, checks or merge approval. E08 offers
replan and cancel. If the required block cannot be persisted, the worker
raises an explicit non-retryable failure and the workflow fails. The last
durable report remains available.

Every attempt uses the original operation IDs and reconciles the recorded
intents. A lost write response permits observation of the PR, readiness or
merge receipt. An unresolved intent prevents another submission. The only
second merge dispatch still requires a confirmed rejection and the
operator's decision on its exact report. That dispatch has its own intent.
The read retry policy gives no additional write authorization.

The loopback API and disposable Git fixture exercise these guarantees.
Live GitHub behavior remains unverified.
