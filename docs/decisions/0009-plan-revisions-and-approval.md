# ADR 0009 · Plan revisions and approval

Accepted for E04.

Add feature and plan revision metadata to the existing SQLite index. Feature allocation skips IDs already used by earlier artifacts. A write transaction publishes the next immutable revision and its canonical YAML, derived Markdown, and policy snapshot references together. The blob store may retain unreferenced blobs after an interrupted write. Readers can only see a published revision after commit.

The current plan is the highest committed revision. An explicit operation ID makes a retry return the already published revision when its input matches. An independent writer that opened the same predecessor must reopen the latest revision before publishing. Committed revision numbers and their artifact references stay immutable.

Approval compares the reviewed revision, plan hash, and policy hash to the current revision under the same SQLite write lock as publication. It rereads the Git base and trusted policy before recording the local actor and timestamp. A newer revision invalidates the prior approval for current selection while preserving the prior record. Approval history is exported as JSON Lines from immutable per-revision records, avoiding a mutable second approval log. Execution can reuse the existing plan approval contract and retains responsibility for checking the bound state at its own gate.
