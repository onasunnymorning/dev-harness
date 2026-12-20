# ADR 0027 · Discover pull requests by source branch and verify the target

Implemented and awaiting review. Extends [ADR 0012](0012-pull-request-reconciliation.md)
and [ADR 0026](0026-pull-request-readiness.md).

## Context

Each work item has a deterministic source branch for the approved plan
revision. A maintainer can change the target of its PR. Filtering by the
approved target hid the existing PR after such a change. With a recorded
creation intent, recovery reported an unresolved write. Without that intent,
the harness could create a second PR from the same source branch.

## Decision

The delivery Activity looks up all PR states for the source branch in the
fixture repository. It checks every page within the existing three-page
limit. An incomplete lookup or multiple PRs for the same source blocks
delivery, even if one result has the expected target.

Reuse a PR only when the operation marker matches, the target is the approved
branch, the PR is open and unmerged, and both commit hashes match. A stacked
child must still target its immediate parent when another branch points to
the same commit. A changed target outside the harness namespace can be
reported without authorizing writes to it.

Only a complete lookup with no match and no prior intent permits creation.
Keep the original operation IDs, locks, and write-ahead records. Recovery
after an interrupted create uses the same lookup. Confirmed simulated merges
continue to reconcile separately through their receipts.

## Consequences

On a target mismatch the blocked report identifies the PR, work item or
integration, expected target, and observed target. The harness leaves the
existing PR intact. Restoring its approved target and revisions permits
reuse on the next reconciliation. A deliberate topology change requires a
revised plan and approval. The harness never retargets a PR automatically.

Discovery checks the state visible during reconciliation. It cannot prevent
concurrent edits on GitHub. The final PR still has separate readiness and
merge checks. Verification uses disposable Git repositories, Temporal and
the loopback GitHub API.
