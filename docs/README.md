# Developer Harness overview

Developer Harness (`dh`) turns an approved feature plan into a reviewed, tested pull request. It runs coding agents for you, but it never takes their word for anything. Trusted code decides what runs, what passed and what may merge. You decide twice: once on the plan, and once on the exact result.

It runs on your own machine and is not tied to one model vendor or coding agent.

**Where to go next**

- [Architecture](architecture/README.md): the system drawing, the components and how they work together
- [Decision index](decisions/README.md): every ADR, grouped by topic
- [Setup and commands](../README.md): install, run and test the harness
- [MVP specification](../PLAN.md): scope, backlog and verification records

## The problem

Coding agents can write useful changes. Letting one work unattended raises questions that the agent cannot answer for itself:

- **Can I trust "done"?** An agent can report success when the tests fail, or change the tests until they pass.
- **What did I actually approve?** Plans, code and the base branch can all change between your approval and the merge.
- **What happens when something crashes?** A retry after a lost response can open a second pull request or pay for the same model call twice.
- **What can the agent reach?** On a normal machine that includes your SSH keys, credentials, network and Docker.
- **What will it cost?** Repair loops and fallback models can spend time and money without a limit.
- **Am I locked in?** Workflows built around one vendor's agent are hard to move.

## How the harness solves it

The central rule is that **agents propose and the harness decides**. Each problem has a matching mechanism.

| Problem | What the harness does | Decisions |
|---|---|---|
| Trusting "done" | Runs the approved checks itself, in a container separate from the code under test. A read-only reviewer then examines the exact commit. | [0010](decisions/0010-approved-quality-gates.md), [0011](decisions/0011-independent-fixture-review.md), [0018](decisions/0018-isolated-quality-verifier.md) |
| Approval that drifts | Ties each approval to hashes of the plan, policy, commits and evidence. If one of them changes, the approval no longer counts. | [0002](decisions/0002-plan-approval-binding.md), [0009](decisions/0009-plan-revisions-and-approval.md), [0013](decisions/0013-integration-approval-and-merge.md) |
| Crashes and retries | Keeps progress in Temporal. Records the intent before each external write, and checks the remote state before trying again. | [0004](decisions/0004-durable-fixture-workflow.md), [0012](decisions/0012-pull-request-reconciliation.md), [0031](decisions/0031-interrupted-merge-reconciliation.md) |
| Agent access | Gives agents a copy of the source in a container with no network, no host files and no credentials. | [0006](decisions/0006-offline-opencode-container.md), [0008](decisions/0008-read-only-architect.md), [0014](decisions/0014-approved-model-routing.md) |
| Runaway cost | Enforces limits on repairs, active time, model requests and spend outside the prompt. | [0015](decisions/0015-model-call-reservations.md), [0016](decisions/0016-reported-feature-workflow.md), [0022](decisions/0022-definitive-model-call-rejections.md) |
| Vendor lock-in | Hides agents behind one `CodingAgent` interface and models behind approved aliases. | [0006](decisions/0006-offline-opencode-container.md), [0014](decisions/0014-approved-model-routing.md) |

## From request to merge

Purple steps are yours. Everything else runs without you, unless the harness gets stuck and needs a decision.

```mermaid
flowchart TD
    request["You describe the feature"]:::human
    plan["Architect drafts a plan<br/>Harness validates and hashes it"]
    gate1["<b>Gate 1</b>: approve the plan?"]:::human
    build["Coding agent changes the code"]
    checks["Harness runs the required checks"]
    review["Independent review of the exact commit"]
    deliver["Integrate, check again<br/>and open the pull request"]
    gate2["<b>Gate 2</b>: approve this exact result?"]:::human
    merge["Verify everything again, then merge"]
    done["Completed, with the evidence archived"]
    blocked["Blocked: you choose<br/>retry, replan or cancel"]:::human

    request --> plan --> gate1
    gate1 -- "No: revise" --> plan
    gate1 -- Yes --> build --> checks
    checks -- "Failed: repair" --> build
    checks -- Passed --> review
    review -- "Finding: repair" --> build
    review -- Clear --> deliver --> gate2
    gate2 -- Yes --> merge --> done
    build -. "Limit reached or failure" .-> blocked
    deliver -. "Conflict or failed check" .-> blocked
    merge -. "Something changed" .-> blocked

    classDef default fill:#f8fafc,stroke:#64748b,color:#0f172a
    classDef human fill:#ddd6fe,stroke:#7c3aed,stroke-width:2px,color:#0f172a
```

1. **Plan.** `dh plan generate` interviews you, reads committed files from the base branch and publishes an immutable plan revision. The plan lists acceptance criteria, work items, budgets and the delivery strategy.
2. **Approve the plan.** `dh plan approve` records your approval of that exact revision and of the trusted policy behind it.
3. **Build and repair.** The agent proposes a change. The harness turns it into a commit, checks it and has it reviewed. Failures go back to the agent until the approved repair limit is reached.
4. **Deliver.** Accepted commits are integrated on a new branch, checked again there and published as a pull request.
5. **Approve the merge.** `dh merge approve` takes the hash of the integration evidence, so you approve one specific result.
6. **Merge.** The harness checks the approval, branches, pull request and CI once more before it merges, then archives the evidence.

If a run gets stuck, it keeps its work and waits for `dh decision`. You can also use `dh pause`, `dh resume` and `dh cancel`.

## What works today

This is an MVP. The mechanisms above are built and tested, but the full flow still runs against disposable fixtures.

| Area | Today | Not yet |
|---|---|---|
| End-to-end run | One work item, changing one file in a disposable JSON Lines project | Several work items in one reported run, or your own repositories |
| Delivery | Single, stacked and parallel pull requests, tested separately from the full run | Live GitHub. A mock API on this machine stands in for it |
| Models | Local Ollama for real code changes | Live OpenAI and Anthropic. Their formats are tested against mocks |
| Architect and reviewer | Real OpenCode process with scripted answers | Judgment from a live model |
| Users | One trusted local account | Separate users, roles and authentication |

[PLAN.md](../PLAN.md) has the full backlog and records what was verified for each epic, E01 to E08.

## Terms

| Term | Meaning |
|---|---|
| **Plan revision** | An immutable version of a feature plan. Any change creates a new revision that needs its own approval. |
| **Trusted policy** | Your limits, required checks and model routes, read from the harness home. A target repository cannot change it. |
| **Required check** | An approved Node script that tests a candidate and covers named acceptance criteria. |
| **Candidate** | The commit the harness builds from an agent's proposed change. |
| **Evidence** | Immutable records of checks, reviews, approvals and results, each identified by its SHA-256 hash. |
| **Integration** | The accepted commits combined on one branch. This is what you approve for merge. |
| **Harness home** | The folder for harness data, `~/.developer-harness` by default. |
