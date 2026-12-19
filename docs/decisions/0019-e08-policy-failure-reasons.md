# ADR 0019 · Stop E08 execution on policy violations

Implemented and awaiting review. This extends the escalation behavior in [ADR 0016](0016-reported-feature-workflow.md).

The worker owns decisions about candidate scope and current approval. When an E08 Activity detects a protected-file change, an unexpected candidate parent, or an invalidated plan approval, it raises a non-retryable Temporal application failure. The failure carries a stable type and a fixed message. A change to the approved policy or base has its own type. The workflow blocks the current revision and offers replan or cancel against the exact decision report. A failed model response also triggers an approval recheck because the policy may have changed while the request was in flight.

The workflow recognizes those types on the Activity failure and renders a fixed public reason through the existing status, reports, logs, and decision evidence. It uses the existing generic stage reason for unknown exceptions and keeps the configured three-attempt Activity policy. Cancellation and active-time exhaustion retain their separate handling. Previously recorded evidence stays available, and a failure to publish the report still surfaces as a workflow failure.

The new branch depends on failure types emitted by the updated Activities. Earlier histories continue to use the report path associated with their recorded outcomes. The report schema and decision binding are reused.
