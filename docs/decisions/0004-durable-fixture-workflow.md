# ADR 0004 · Durable fixture workflow

Accepted for E02.

Run one FeatureWorkflow per submitted plan revision using a stable workflow ID. Schedule one ready WorkItemWorkflow at a time after approval. Workflow time, dependency order, repair budgets, and control decisions are deterministic. Activities own filesystem and Git operations and the mock subprocess. Temporal holds live state, and the E01 store holds evidence referenced by the workflows.

The plan approval Update verifies the feature, revision, and canonical hash. The simulated merge approval Update also verifies the integration SHA, base SHA, and report hash. The completion Activity reads both fixture refs again before recording completion. A mismatch blocks the run while preserving its report. The demo supplies the local approval actor and displays the binding before accepting typed approval. It uses the trusted single user boundary described in ADR 0003.

Pause holds work at the next Activity boundary, and resume continues from that point. An Activity already in progress can reach its checkpoint. The active time budget covers work Activities and report generation, including Activity retries. It excludes approval and pause waits. Cancellation propagates from the parent to the child and to the heartbeating Activity, which waits for its subprocess to exit. The cancelled result is recorded before the parent closes.

E02 implements single delivery in a disposable fixture. It uses the existing Temporal client and pins the activity, common, worker, and workflow packages to the same version. Typechecking skips dependency declarations in the two E02 projects because the Temporal declarations conflict with exact optional property checking. Application code keeps that check enabled.
