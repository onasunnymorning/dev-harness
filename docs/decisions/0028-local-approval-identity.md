# ADR 0028 · Local approval identity and decision authorization

Implemented and awaiting review. Extends [ADR 0003](0003-local-storage.md),
[ADR 0009](0009-plan-revisions-and-approval.md) and
[ADR 0025](0025-durable-blocked-decisions.md).

## Context

The CLI supplied the local username, but direct Temporal Updates could
submit another name alongside valid evidence. E02 already checked blocked
decisions against the plan approver. The remaining gates needed the same
rule and a trusted source for the initial identity.

## Decision

One local account owns the approved revision. The CLI and Activities read
the operating system username. Workflows use identity from Activity results
so that replay has no dependency on the host account. The shared actor
check requires exact equality and the existing decision username format.
No case folding, trimming, or fallback to a submitted name is allowed.

- E02 records the worker account during preparation. Plan approval must
  match it. Merge approvals and blocked decisions must also match the plan
  approver. Activities verify the recorded approval before writing a new
  completion or decision.
- E04 keeps the original approval immutable. Repeated approval and execution
  require the local account to match its actor. A different user can inspect
  history, but must obtain a new approved revision to execute.
- E06 carries the verified approver into the delivery result. Before each
  new simulated merge submission, including an authorized retry, the
  Activity checks the delivery and approval against the stored plan approver
  under the operation lock. Existing receipts can still be reconciled after
  the base has advanced.
- E08 loads the approver before work begins. It checks merge approvals and
  every escalation choice, including retry. The retry Activity checks the
  recorded decision against the merge approval and delivery. New reports
  verify their decision and merge actors against the original approval.

The actor check complements the existing feature, revision, plan, policy,
head, base and evidence checks. A rejected Update consumes no pending gate.

## History and recovery

Identity fields are additive Activity results. The workflow command sequence
is unchanged. Update validators gate new submissions while replay preserves
the parsing and ordering of previously accepted payloads. No new Temporal
patch marker is needed. A pending history that lacks the trusted identity
required by its gate cannot take a new approval or decision through that
gate. Preserve the archived evidence and start a fresh approved revision.

## Trust boundary

This provides consistency within a single trusted local account. Anyone
able to send arbitrary Temporal requests can supply the same username.
Protect the local service, worker, task queues and harness home. Keep agents
isolated from those resources. Independent authentication, delegation and
multi-user access control remain outside the MVP.
