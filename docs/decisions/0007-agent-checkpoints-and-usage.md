# ADR 0007 · Agent checkpoint recovery and usage

Accepted for E03.

Use a host SQLite write lock per workspace. A second owner fails while the lock is held. The OS releases the lock after a worker crash. A stable Docker name and workspace label let the next owner find its predecessor. It verifies ownership and confirms the old container is gone before proceeding. Operations that start or remove containers use the exact Docker container ID. A lost lock alone is insufficient evidence that the old agent process stopped.

Bind an operation to its workspace, feature, plan revision, item, and attempt. Record an immutable digest of the request and reject a different input with the same operation identity. After isolation cleanup and independent output validation, persist one immutable checkpoint with the source snapshot and result. Retry returns the existing accepted checkpoint. A new operation can recover a checkpoint from the same workspace and base SHA. Workflow history carries the checkpoint reference and bounded fixture request data.

Keep normalized step, tool, and error events in per-execution evidence. The offline provider enforces the request limit, and the adapter enforces the elapsed timeout and bounds the input and output. Fixture totals count provider-reported usage from every admitted request, including background requests absent from the visible OpenCode stream. Partial or unavailable usage is unknown. The request cap applies to each physical fixture execution and Temporal bounds Activity retries separately. The fixture has no billable calls.
