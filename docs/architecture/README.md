# Architecture

This page shows how Developer Harness is built. For the problem it solves and the overall flow, start with the [overview](../README.md). The links to ADRs explain why each part works the way it does.

![System drawing. A developer uses the dh command line, which controls a Temporal workflow. A trusted worker runs activities that start offline containers, relay model calls, deliver to a mock GitHub API and store evidence in the harness home.](system.svg)

The drawing follows `ReportedFeatureWorkflow`, the end-to-end execution added in E08. Its three kinds of area matter most:

- **Trusted (blue).** The CLI, Temporal, the worker and the harness home run under your account. Only this side makes decisions, writes to Git and holds credentials.
- **Untrusted (amber).** Agents and the code they write run in offline containers. Whatever comes out is treated as data until the harness has verified it.
- **Services (gray).** Models and the delivery target. Only the worker talks to them, and the MVP accepts only addresses on this machine.

**On this page:** [Components](#components) · [Execution states](#execution-states) · [Approvals and evidence](#approvals-and-evidence) · [Containers](#containers) · [Model calls](#model-calls) · [Failure and recovery](#failure-and-recovery) · [Delivery strategies](#delivery-strategies) · [Storage](#storage) · [Packages](#packages)

## Components

| Component | Responsibility | Code | Decisions |
|---|---|---|---|
| **CLI** | Takes your commands, runs planning, and starts or controls executions through Temporal | [`apps/cli`](../../apps/cli/src) | [0017](../decisions/0017-execution-reports-and-inbox.md), [0028](../decisions/0028-local-approval-identity.md) |
| **Planning** | Collects context, validates the plan against policy, publishes revisions and records approval | [`packages/planning`](../../packages/planning/src) | [0008](../decisions/0008-read-only-architect.md), [0009](../decisions/0009-plan-revisions-and-approval.md) |
| **Temporal server** | Stores the live state of every execution, so it survives restarts | [`scripts/temporal-dev.sh`](../../scripts/temporal-dev.sh) | [0001](../decisions/0001-workspace-and-temporal.md) |
| **Feature workflow** | Orders the stages and enforces gates, repair limits and active time. Contains no IO | [`e08-workflow.ts`](../../apps/worker/src/e08-workflow.ts) | [0016](../decisions/0016-reported-feature-workflow.md), [0019](../decisions/0019-e08-policy-failure-reasons.md) |
| **Activities** | Do all IO: Git, containers, model calls, pull requests and storage | [`e08-activities.ts`](../../apps/worker/src/e08-activities.ts) | [0004](../decisions/0004-durable-fixture-workflow.md), [0005](../decisions/0005-fixture-operation-recovery.md) |
| **Agents** | Run OpenCode in a container behind the `CodingAgent` interface | [`packages/agents`](../../packages/agents/src) | [0006](../decisions/0006-offline-opencode-container.md), [0007](../decisions/0007-agent-checkpoints-and-usage.md) |
| **Providers** | Pick the approved model route, relay calls and account for their cost | [`packages/providers`](../../packages/providers/src) | [0014](../decisions/0014-approved-model-routing.md), [0015](../decisions/0015-model-call-reservations.md) |
| **Quality** | Runs required checks, validates review findings and accepts candidates | [`packages/quality`](../../packages/quality/src) | [0010](../decisions/0010-approved-quality-gates.md), [0011](../decisions/0011-independent-fixture-review.md), [0018](../decisions/0018-isolated-quality-verifier.md) |
| **Delivery** | Publishes branches and pull requests, integrates, checks again and merges | [`packages/delivery`](../../packages/delivery/src) | [0012](../decisions/0012-pull-request-reconciliation.md), [0013](../decisions/0013-integration-approval-and-merge.md) |
| **Reporting** | Writes an immutable report for each transition and builds the local inbox from them | [`packages/reporting`](../../packages/reporting/src) | [0017](../decisions/0017-execution-reports-and-inbox.md), [0020](../decisions/0020-redact-diagnostic-evidence.md) |
| **Storage** | Keeps evidence and metadata in the harness home | [`packages/storage`](../../packages/storage/src) | [0003](../decisions/0003-local-storage.md) |

## Execution states

An execution starts only from an approved plan. `dh status` shows its current state.

```mermaid
stateDiagram-v2
    [*] --> EXECUTING: dh run
    EXECUTING --> VALIDATING: Candidate ready
    VALIDATING --> EXECUTING: Check failed, repair
    VALIDATING --> REVIEWING: Checks passed
    REVIEWING --> EXECUTING: Blocking finding, repair
    REVIEWING --> DELIVERING: Review clear, candidate accepted
    DELIVERING --> AWAITING_MERGE_APPROVAL: Integration checked, PR ready
    AWAITING_MERGE_APPROVAL --> MERGING: dh merge approve
    MERGING --> COMPLETED: Merge confirmed
    COMPLETED --> [*]
```

Three more states can interrupt this path:

- **`PAUSED`**: `dh pause` takes effect before the next stage starts. Time spent paused does not count as active time.
- **`BLOCKED`**: the harness cannot continue on its own. The report gives the reason and the choices.
  - `retry` is offered only when another attempt is safe and allowed.
  - `replan` ends this execution. It stays `BLOCKED`, and you continue with a new plan revision.
  - `cancel` ends it as `CANCELLED`.
- **`CANCELLED`**: work stopped and the evidence was kept. If the merge had already landed, the execution ends as `COMPLETED` instead.

An unexpected failure to write a report is not hidden behind a state. It fails the Temporal workflow.

Decisions: [0016](../decisions/0016-reported-feature-workflow.md), [0019](../decisions/0019-e08-policy-failure-reasons.md), [0021](../decisions/0021-confirmed-merge-retry.md), [0031](../decisions/0031-interrupted-merge-reconciliation.md). For pause and blocking in the E02 workflow, see [0024](../decisions/0024-pause-safe-child-workflow-startup.md) and [0025](../decisions/0025-durable-blocked-decisions.md).

## Approvals and evidence

Each step records the hashes or commits of the step before it. The merge approval at the end therefore covers the whole chain, back to the plan you approved. Purple steps are yours.

```mermaid
flowchart TD
    approval["<b>Plan approval</b><br/>plan hash + policy hash"]:::human
    candidate["<b>Candidate</b><br/>commit on the approved base"]
    evidence["<b>Checks and review</b><br/>tied to the candidate commit"]
    acceptance["<b>Acceptance</b><br/>every criterion mapped to evidence"]
    integration["<b>Integration report</b><br/>base + integration commit + checks + PR"]
    merge["<b>Merge approval</b><br/>hash of the integration report"]:::human
    completion["<b>Completion</b><br/>merge receipt"]

    approval --> candidate --> evidence --> acceptance --> integration --> merge --> completion

    classDef default fill:#f8fafc,stroke:#64748b,color:#0f172a
    classDef human fill:#ddd6fe,stroke:#7c3aed,stroke-width:2px,color:#0f172a
```

- **Changes invalidate approval.** The harness reads the plan, policy and base again before important steps. A mismatch stops the run.
- **Checks run twice.** A pass on the candidate does not count for the integrated commit, so every required check runs again there.
- **Check files are protected.** A candidate that changes an approved check or its declared helpers is rejected.
- **The approver must match.** Merge approvals and decisions must come from the account that approved the plan. This is a consistency check on one trusted account, not authentication.

Decisions: [0002](../decisions/0002-plan-approval-binding.md), [0009](../decisions/0009-plan-revisions-and-approval.md), [0013](../decisions/0013-integration-approval-and-merge.md), [0018](../decisions/0018-isolated-quality-verifier.md), [0028](../decisions/0028-local-approval-identity.md), [0030](../decisions/0030-canonical-plan-compatibility.md)

## Containers

All containers use the same image and restrictions: no network, no host mounts, a read-only file system, an unprivileged user, and limits on memory, CPU and processes. The harness passes files in as data and limits what it reads back. Docker's socket stays on the host side.

| Container | Receives | May do | Returns |
|---|---|---|---|
| **Architect** | Your draft and selected committed files | Nothing beyond answering. All tools are denied | A draft plan |
| **Coding agent** | A copy of the source, the objective and repair feedback | Read `src/` and edit the approved files | Changed files |
| **Reviewer** | The diff, criteria, check results and earlier findings | Nothing beyond answering. All tools are denied | Structured findings |
| **Verifier** | Only the approved check and its declared helpers | Ask the harness to read or run candidate code | A verdict |
| **Candidate** | The code under test and unchanged helpers, never the check itself | Run one script or function | Output and exit code |

Splitting the verifier from the candidate stops code under test from faking a pass: it cannot reach the process that decides the verdict.

```mermaid
sequenceDiagram
    participant H as Harness (host)
    participant V as Verifier container
    participant C as Candidate container
    H->>H: Compare check files with the approved base
    H->>V: Start with the approved check
    loop For each observation
        V->>H: Run this script with this input
        H->>C: Start a new container with the candidate
        C-->>H: Output and exit code
        H-->>V: Pass the result back as data
    end
    V-->>H: Verdict
    H->>H: Compare the verdict with the exit code, then store evidence
```

Decisions: [0006](../decisions/0006-offline-opencode-container.md), [0008](../decisions/0008-read-only-architect.md), [0018](../decisions/0018-isolated-quality-verifier.md), [0033](../decisions/0033-check-execution-limits.md)

## Model calls

The coding agent has no network, so it cannot call a model directly. It sends each request to a relay inside its container, which passes it to the worker over standard input and output.

Before sending a request on, the worker:

1. Confirms that the plan approval still holds.
2. Checks the model, request size and tools against the approved route.
3. Reserves the request and its highest possible cost in the model ledger.
4. Adds credentials where the route needs them. They never enter the container.

Afterwards it replaces the reservation with the reported usage. If the outcome of a paid call is unknown, the reservation stays and further paid calls stop. Another route is used only if the policy lists it and allows fallback, and cloud routes need separate approval for each repository.

Decisions: [0014](../decisions/0014-approved-model-routing.md), [0015](../decisions/0015-model-call-reservations.md), [0022](../decisions/0022-definitive-model-call-rejections.md), [0032](../decisions/0032-unpaid-attempt-restart.md)

## Failure and recovery

A lost response does not mean that nothing happened. For pull requests and merges, the harness records its intent first. After an interruption, it looks at the remote state instead of sending the request again.

```mermaid
sequenceDiagram
    participant W as Worker
    participant S as Evidence store
    participant G as GitHub mock
    W->>G: Does this pull request already exist?
    G-->>W: No
    W->>S: Record the intent
    W->>G: Create the pull request
    G--xW: Response lost, or worker stops
    Note over W: Temporal retries the activity
    W->>S: Is there an earlier intent?
    S-->>W: Yes
    W->>G: Does this pull request already exist?
    alt Found and matches
        G-->>W: Use the existing pull request
    else Outcome still unknown
        W->>W: Block. Never send it a second time
    end
```

| Failure | Response |
|---|---|
| Worker or Temporal restarts | The workflow continues from its recorded history. Finished work is reused |
| A check fails or a finding blocks | Repair, up to the approved limit, then block |
| A check times out or cannot run on a candidate | Block and ask, with a retry if the repair limit allows it |
| A temporary read error during delivery | Up to three attempts, then block |
| The outcome of a write is unknown | Read the remote state. Never submit again without proof that the first write was rejected |
| Plan, policy, branch or pull request changed | Block at once, without a retry |
| An old agent process may still be running | Remove its container and confirm that it is gone before starting another |

Decisions: [0005](../decisions/0005-fixture-operation-recovery.md), [0007](../decisions/0007-agent-checkpoints-and-usage.md), [0012](../decisions/0012-pull-request-reconciliation.md), [0021](../decisions/0021-confirmed-merge-retry.md), [0027](../decisions/0027-pull-request-topology.md), [0029](../decisions/0029-bounded-delivery-retries.md), [0031](../decisions/0031-interrupted-merge-reconciliation.md)

## Delivery strategies

The approved plan chooses how work items become pull requests. Delivery supports all three strategies. The end-to-end workflow currently runs only `single`, with one work item.

| Strategy | Pull requests | Work items |
|---|---|---|
| `single` | One final pull request | May depend on each other |
| `stacked` | One per item, each targeting its parent, plus the final one | At most one direct parent each |
| `parallel` | One per item, each targeting `main`, plus the final one | Must be independent |

Only the final pull request is marked ready and merged. The others stay drafts and are reported as incorporated.

Decisions: [0012](../decisions/0012-pull-request-reconciliation.md), [0023](../decisions/0023-shared-delivery-strategy-validation.md), [0026](../decisions/0026-pull-request-readiness.md), [0027](../decisions/0027-pull-request-topology.md)

## Storage

Each kind of state has one owner. Temporal owns live progress, Git owns source, and the harness home owns evidence. Harness data never goes into a target repository.

| Path in the harness home | Contents |
|---|---|
| `config/planning-policy.json` | Trusted policy, written by you. Built-in defaults apply without it |
| `artifacts/blobs/` | Immutable evidence, stored by content hash |
| `data/metadata.sqlite` | Repositories, features, plan revisions and the evidence index |
| `data/model-operations.sqlite` | Model ledger: attempts, calls and spend |
| `data/temporal.sqlite` | Temporal's own database |
| `workspaces/`, `delivery-locks/` | Locks that keep two processes from doing the same work |

Back up `artifacts/` and `data/metadata.sqlite` together, because the database maps names to the stored files. See ADR [0003](../decisions/0003-local-storage.md).

## Packages

An arrow means "depends on". Dependencies that already follow from another arrow are left out.

```mermaid
flowchart TD
    cli["apps/cli"]:::app --> reporting
    worker["apps/worker"]:::app --> reporting
    worker --> providers
    worker --> orchestration
    reporting --> delivery --> quality --> planning
    providers --> planning --> agents --> storage --> contracts
    orchestration --> storage

    classDef default fill:#f8fafc,stroke:#64748b,color:#0f172a
    classDef app fill:#dbeafe,stroke:#60a5fa,color:#0f172a
```

`contracts` holds the shared schemas and has no IO, which lets workflow code use it. `orchestration` contains the first durable workflow from E02, which uses a mock agent.

The worker app has one entry point per epic. The earlier ones remain as demos and regression tests.

| Epic | Workflow | What it proves |
|---|---|---|
| E02 | [`FeatureWorkflow`, `WorkItemWorkflow`](../../packages/orchestration/src/workflows.ts) | Gates, repair and recovery with a mock agent |
| E03 | [`OfflineOpenCodeWorkflow`](../../apps/worker/src/e03-workflow.ts) | A real agent process in an isolated container |
| E05 | [`QualityWorkItemWorkflow`](../../apps/worker/src/e05-workflow.ts) | Checks, review and repair |
| E06 | [`FixtureDeliveryWorkflow`](../../apps/worker/src/e06-workflow.ts) | Pull requests, integration and merge |
| E07 | [`RoutedModelWorkflow`](../../apps/worker/src/e07-workflow.ts) | Model routing and cost accounting |
| E08 | [`ReportedFeatureWorkflow`](../../apps/worker/src/e08-workflow.ts) | All stages in one reported execution |

## Keeping this page current

The diagrams on this page are [Mermaid](https://mermaid.js.org/) text. The system drawing is a hand-written SVG, [`system.svg`](system.svg). When an ADR changes a component, a state or a trust boundary, update the matching section here and the [decision index](../decisions/README.md).
