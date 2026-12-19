# ADR 0013 · Integration evidence and simulated merge

Accepted for E06.

Run every approved required check against the final integration SHA in offline Docker. The immutable integration report links the accepted checkpoints, PRs, and criterion evidence to the plan and policy hashes, the base SHA, and the integration SHA. The Temporal approval Update accepts the exact tuple recorded in that report.

Before submitting the simulated merge, verify the current plan and policy, head and base refs, draft status, branch protection, and current CI. The fixture service checks protection and CI again and atomically verifies and updates the disposable Git refs. Component PRs remain open and are reported as incorporated. The final PR is the one recorded as merged.

Persist merge intent and reconcile an ambiguous response by reading the mock receipt and PR state. Archive completion only when the protected fixture base contains the exact approved resulting revision. The GitHub adapter has no live merge path. GitHub's documented expected SHA addresses the head, and this fixture does not establish a live expected-base guarantee or validate GitHub branch protection behavior.
