# ADR 0012 · Delivery branches and pull request reconciliation

Accepted for E06.

Delivery reads the E04-approved plan and policy and verifies the hashes of the E05-format acceptance, check, and review artifacts. A disposable fixture supplies those checkpoint records for multi-item tests. Git commands run in Activities. Deterministic branch names bind the feature, revision, and work item. A compare-and-set creates a local branch once and recognizes the same resulting SHA after a worker restart.

A single delivery creates one final pull request. A stack targets each component at its immediate parent, and an independent parallel delivery publishes branch and PR operations concurrently from distinct checkpoint refs. Multiple PRs use atomic integration in this fixture. Unsupported dependency shapes stop before publication. Git builds the integration tree in deterministic order, preserving accepted commit ancestry. A conflict records the retained checkpoints and stops before a final PR.

The GitHub adapter uses create and lookup request shapes against a loopback API double. It binds the head, base, repository, and operation marker and persists intent before posting. A per-operation lock serializes writers. After a lost response or a worker restart, lookup may recover the original PR. An unresolved intent blocks another create request, including when the crash may have occurred before dispatch.
