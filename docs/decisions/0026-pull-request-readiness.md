# ADR 0026 · Verify final pull request readiness before merge approval

Implemented and awaiting review. Extends [ADR 0012](0012-pull-request-reconciliation.md)
and [ADR 0013](0013-integration-approval-and-merge.md).

## Context

The harness created draft PRs and rejected drafts at merge time. The GitHub
fixture silently marked a PR ready when a test supplied CI results. That hid
the missing transition and let the approval report describe a draft.

## Decision

Keep draft creation for every strategy. After the approved integration checks
pass, the delivery Activity creates or finds the final PR against `main`.
Only that PR becomes ready for review. Stacked and parallel component PRs
stay drafts and their commits are reported as incorporated.

The GitHub adapter uses `markPullRequestReadyForReview` with the PR node ID.
It checks the repository, PR number, node ID, operation marker, open and
unmerged state, branch names and both SHAs on a fresh read. It rechecks the
plan, policy and published refs before dispatch and when confirming readiness.
The mutation has no atomic head or base SHA precondition. A concurrent change
can leave a PR ready on the server, but a mismatched read stops approval.

Readiness has a separate operation ID and lock. The journal binds the approved
revision to the exact PR and records intent before dispatch. The mutation ID
correlates responses. Recovery relies on reading the PR. A lost response or
worker crash can be reconciled by observing the matching ready PR. An
unresolved intent prevents another submission. HTTP and GraphQL errors block
delivery without exposing the response body.

The journal also records successful observation when the PR was already ready.
If it returns to draft, delivery stops without reversing that decision.
Only a verified ready snapshot enters the immutable integration report whose
hash the human approves. CI results are independent of readiness.

## Consequences

Merge still checks current draft status, revision, branch protection and
required CI on every authorized submission. Existing merge receipts remain
recoverable. A pending report that recorded a draft cannot authorize a new
merge. Keep that evidence and approve a new plan revision for fresh delivery.
The workflow and approval formats are unchanged.

Verification uses disposable Git repositories and a loopback GitHub API.
Live permissions, notifications and GitHub race behavior remain unverified.
