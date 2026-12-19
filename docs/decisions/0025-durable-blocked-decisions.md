# ADR 0025 · Durable blocked decisions and failure propagation

Implemented and awaiting review. This extends [ADR 0004](0004-durable-fixture-workflow.md) and [ADR 0005](0005-fixture-operation-recovery.md).

E02 previously closed a feature with a `BLOCKED` result both when an operator needed to intervene and when an unexpected error escaped. Temporal recorded both as completed executions.

Repair exhaustion, the harness's typed active-time limit, and a change to the reviewed base or integration head now require a decision. An Activity publishes the immutable exception report first. It records the plan binding, limits, active time, accepted checkpoints, available checks or integration evidence, and choices. The feature then exposes the report reference and reason through its status query and waits in `BLOCKED`. The wait consumes no active-work budget. Resume signals cannot resolve a block.

The `resolveFeatureBlock` Temporal Update accepts one decision matching the feature, revision, plan hash, report name and digest, and plan approver. Actor matching relies on the [trusted local user](0003-local-storage.md) and provides no independent authentication. Replanning closes this revision as `REPLAN_REQUIRED` and requires a new approval for a new revision. A cancel decision closes it as `CANCELLED`. Neither choice grants extra budget or authorizes delivery. Native Temporal cancellation retains the cancellation path.

The accepted decision and workflow timestamp are recorded in a separate terminal artifact after the Activity verifies the report. A lost Activity response can be retried with the same immutable content. The Temporal history retains the decision even if the artifact write fails.

Activity retries remain bounded. Unexpected failures, including failures to publish the report or record the decision, propagate as Temporal failures. A worker interruption can still recover through replay. The `e02-blocked-decisions` patch preserves the recorded commands for older histories that closed with a blocked result.
