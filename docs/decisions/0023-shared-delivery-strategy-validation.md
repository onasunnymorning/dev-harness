# ADR 0023 · Shared delivery strategy validation

Implemented and awaiting review. This extends [ADR 0009](0009-plan-revisions-and-approval.md) and [ADR 0012](0012-pull-request-reconciliation.md).

Planning previously checked the dependency graph and policy separately. An acyclic plan could still require a child PR with two bases or a parallel component that depended on a sibling. Delivery would discover the mismatch after approval and implementation.

The shared contracts package now checks the delivery strategy against the work items. Planning runs this deterministic check on interview input, the architect's proposal, approval, and execution. Delivery repeats it before ordering the checkpoints. Trusted policy can further restrict the supported strategies.

- A single PR can incorporate multiple dependent work items. Delivery verifies the actual Git ancestry of their reviewed checkpoints.
- Each stacked item can have at most one immediate parent because its PR has one base.
- Parallel items must be independent because their PRs start from the common base.
- Stacked and parallel delivery require atomic integration, even when the trusted policy permits a less restrictive mode.

The validator runs outside the versioned plan schema. This lets the harness read historical revisions and verify their original hashes and approvals. An incompatible revision can be inspected and corrected through a new revision with fresh approval. The harness never rewrites the approved strategy or dependencies.
