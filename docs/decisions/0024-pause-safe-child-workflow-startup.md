# ADR 0024 · Pause-safe child workflow startup

Implemented and awaiting review. This extends [ADR 0004](0004-durable-fixture-workflow.md).

Temporal can start a work item before the feature workflow receives the child handle. A pause processed during that interval used to reach the child only after it could schedule its first proposal.

New E02 parents mark each child as waiting for an initial instruction. Once the handle is available, the parent sends its current pause state and version through the existing control signal, including version zero for an uninterrupted start. The child registers its handlers and waits for that instruction before scheduling any Activity. A pause processed before this first authorization prevents the proposal from starting. Later pauses use the existing Activity boundaries, so a running Activity can reach its checkpoint.

The child accepts only newer versions. It acknowledges a pause with its item ID and version, and acknowledges a newer pause if the state changes while it is waiting. The parent reports a paused child only when the acknowledgement matches the current item and pause version. Waiting for permission or resume is cancellable and consumes no active-work budget.

The parent uses the Temporal patch marker `e02-pause-safe-child-start` at child creation. The child input records whether the handshake is required. This preserves replay of earlier parent and child histories and lets standalone work items start without a parent. Already-started legacy children retain their original startup behavior. The additional signal per new child trades one Temporal round trip for a definite authorization point.
