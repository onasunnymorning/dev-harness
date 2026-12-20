# Decision index

Architecture decision records (ADRs) explain why the harness works the way it does. This index groups them by topic. For the overall picture, see the [architecture](../architecture/README.md).

ADRs 0001 to 0017 are accepted. ADRs 0018 to 0033 are implemented and awaiting review. The "Builds on" column shows which earlier decision a record extends or updates, so read that one first.

**New here?** These five cover the core ideas: [0002](0002-plan-approval-binding.md) (approvals), [0004](0004-durable-fixture-workflow.md) (durable workflow), [0012](0012-pull-request-reconciliation.md) (safe external writes), [0016](0016-reported-feature-workflow.md) (the full run) and [0018](0018-isolated-quality-verifier.md) (trustworthy checks).

## Foundation and storage

| ADR | Decision | Builds on |
|---|---|---|
| [0001](0001-workspace-and-temporal.md) | Use a pnpm TypeScript workspace and a local Temporal server | |
| [0003](0003-local-storage.md) | Store immutable evidence by content hash, with a SQLite index | |

## Planning and approval

| ADR | Decision | Builds on |
|---|---|---|
| [0002](0002-plan-approval-binding.md) | Bind approval to the hash of a canonical plan | |
| [0008](0008-read-only-architect.md) | Give the architect committed context and no tools | |
| [0009](0009-plan-revisions-and-approval.md) | Publish immutable plan revisions and approve only the current one | |
| [0023](0023-shared-delivery-strategy-validation.md) | Check the delivery strategy before approval, not during delivery | 0009, 0012 |
| [0028](0028-local-approval-identity.md) | Require the same local account for every approval and decision | 0003, 0009, 0025 |
| [0030](0030-canonical-plan-compatibility.md) | Keep the canonical plan bytes stable across upgrades | 0002 |

## Workflow, decisions and reports

| ADR | Decision | Builds on |
|---|---|---|
| [0004](0004-durable-fixture-workflow.md) | Run each plan revision as a durable workflow, with IO in activities | |
| [0005](0005-fixture-operation-recovery.md) | Use stable identities so that retries find earlier results | |
| [0016](0016-reported-feature-workflow.md) | Connect all stages in one reported workflow with an active-time budget | |
| [0017](0017-execution-reports-and-inbox.md) | Publish an immutable report for each transition | |
| [0019](0019-e08-policy-failure-reasons.md) | Stop at once on policy violations and give a fixed reason | 0016 |
| [0024](0024-pause-safe-child-workflow-startup.md) | Let a pause take effect before a child workflow starts work | 0004 |
| [0025](0025-durable-blocked-decisions.md) | Keep blocked runs waiting for a decision, and surface real failures | 0004, 0005 |

## Agents and models

| ADR | Decision | Builds on |
|---|---|---|
| [0006](0006-offline-opencode-container.md) | Run OpenCode in an offline container behind a neutral interface | |
| [0007](0007-agent-checkpoints-and-usage.md) | Allow one agent per workspace and reuse its checkpoints | |
| [0014](0014-approved-model-routing.md) | Route models by approved alias, through a relay on the host | |
| [0015](0015-model-call-reservations.md) | Reserve requests, time and cost before each model call | |
| [0022](0022-definitive-model-call-rejections.md) | Release reserved spend only when a call provably cost nothing | 0015 |
| [0032](0032-unpaid-attempt-restart.md) | Restart interrupted attempts that cost nothing | 0015 |

## Quality and review

| ADR | Decision | Builds on |
|---|---|---|
| [0010](0010-approved-quality-gates.md) | Run the checks named in the approved policy and keep their evidence | |
| [0011](0011-independent-fixture-review.md) | Use a separate read-only reviewer and a limited number of repairs | |
| [0018](0018-isolated-quality-verifier.md) | Run check assertions in a container apart from the code under test | 0010 |
| [0020](0020-redact-diagnostic-evidence.md) | Mask text that looks like a credential in diagnostics | 0010, 0017 |
| [0033](0033-check-execution-limits.md) | Set limits for checks and plans, and share unchanged helper files | 0018 |

## Delivery and merge

| ADR | Decision | Builds on |
|---|---|---|
| [0012](0012-pull-request-reconciliation.md) | Record intent before writing, then reconcile with the remote state | |
| [0013](0013-integration-approval-and-merge.md) | Check the integrated commit again and bind merge approval to it | |
| [0021](0021-confirmed-merge-retry.md) | Allow one merge retry after a confirmed rejection | 0013 |
| [0026](0026-pull-request-readiness.md) | Mark only the final pull request ready, and verify it before approval | 0012, 0013 |
| [0027](0027-pull-request-topology.md) | Find pull requests by source branch and verify their target | 0012, 0026 |
| [0029](0029-bounded-delivery-retries.md) | Retry only known temporary delivery failures, up to three attempts | 0012, 0013, 0021 |
| [0031](0031-interrupted-merge-reconciliation.md) | Find out whether an interrupted merge landed before reporting a stop | 0013, 0016 |

## Adding a decision

Use the next free number and the file name pattern `NNNN-short-title.md`. State the status, the context, the decision and its consequences. Then add a row to this index, and update the [architecture](../architecture/README.md) if the decision changes it.
