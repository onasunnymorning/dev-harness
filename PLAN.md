# Developer Harness — MVP specification v0.1

E01–E07 are approved. E08 is verified and awaiting review. E09 is implemented and awaiting review.

## 1. Objective
Build a local-first, vendor-independent software delivery harness that converts an approved feature plan into reviewed, tested pull requests, recovers from interruptions, and requests human input only at approval or exception gates. Own orchestration, policies and evidence, not the coding intelligence.

## 2. Architecture decisions
- Two mandatory human gates: approve immutable plan; approve exact integration revision before merge. Exceptions require human decisions when scope, architecture, security or budget materially changes.
- Adaptive delivery: single, stacked or parallel PRs, selected in the approved plan. Atomic feature integration is the default for multi-PR work.
- Temporal from day one, TypeScript SDK; local persistent development server, not production infrastructure.
- OpenCode first through a provider-neutral CodingAgent adapter; mock adapter first for testing.
- Local-first worker, independent of editor; remote-ready interfaces. CLI first (`dh`), VS Code as editor.
- Proposed implementation defaults: Node.js LTS, pnpm, TypeScript, Zod, Commander, Vitest, SQLite metadata, filesystem artifacts, Docker-compatible isolation, Git and GitHub CLI. Pin versions after validating compatibility. OpenCode native provider support initially; two authorized cloud providers and Ollama by MVP completion.

## 3. Lifecycle
DRAFT → AWAITING_PLAN_APPROVAL → QUEUED → EXECUTING → VALIDATING → REVIEWING → AWAITING_MERGE_APPROVAL → MERGING → COMPLETED.

BLOCKED, PAUSED, CANCELLED and FAILED are explicit states. A blocked execution preserves its checkpoint and resumes only after an authorized decision. Pause stops scheduling new work and safely checkpoints or cancels active work; cancel terminates processes and retains evidence.

### Planning
Read-only repository exploration; discuss objective, current implementation, architecture, scope/non-goals, acceptance criteria, dependencies, tests, risks and budget. Generate canonical YAML and derived Markdown. Validate schema, acyclic dependencies, criterion coverage and policies. Approval records actor, timestamp, plan revision and canonical content hash. Material changes require a new revision and approval.

### Work-item loop
Prepare isolated workspace → invoke implementer → checkpoint changes → run deterministic checks → independent review → repair if required → revalidate → accept commit → reconcile PR. Bound retries, active time and model spend. Escalate repeated failures; never let the agent decide alone that a gate passed. Reviewer receives actual diff, criteria and prior findings; no write access. Record findings with stable IDs, severity, reviewed SHA and resolution evidence. Blocking findings must be resolved or receive an explicitly permitted exception; non-waivable security/CI policies cannot be bypassed.

### Integration and merge
Single PR for small work; stacked PRs target immediate parent; independent parallel tasks use separate workspaces. Integrate accepted commits into a feature branch for atomic multi-PR delivery. Run full integration and acceptance checks; create final PR against main. Report component PR lineage accurately (incorporated vs merged). Approval binds plan hash, integration head SHA, base SHA and evidence. Revalidate current head/base and required CI immediately before merge; invalidate approval on relevant changes. Use protected branches and expected-head checks; never bypass protections. Reconcile remote state after ambiguous merge results. Verify merged commit and archive evidence.

## 4. Components and ownership
- CLI: feature creation, interactive planning, approval, execution, status, logs, PRs, reports, decisions, pause/resume/cancel and merge approval.
- Temporal FeatureWorkflow: lifecycle, budgets, dependency scheduling, approvals and exceptions. WorkItemWorkflow: implementation/check/review/repair. IntegrationWorkflow: integrate, validate, report.
- Activities: workspace preparation, agent invocation, tests, review, checkpoint, reconciliation, PR management, integration, report, notification, merge and post-merge verification. All network, filesystem, subprocess and Git operations occur in Activities; workflow code remains deterministic.
- Temporal Queries for status; Updates for validated approvals/decisions; Signals for asynchronous control; cancellation for termination. Test replay and restart behavior.
- Agent adapter: execute(request, event callback, abort signal), capabilities(), recover(checkpoint). Requests carry feature/task IDs, role, workspace, base commit, model, context, criteria, permissions and budget. Results carry status, summary, changed files, artifacts, findings, optional session ID and usage. Recovery may restart from source checkpoint rather than restore model reasoning.
- Trusted repository adapter owns Git metadata, checkpoints, pushes, PRs and merge. Agent containers receive isolated source snapshots; worktrees alone are not security isolation.
- Temporal owns live workflow state; Git owns source revisions; artifact store owns evidence; SQLite indexes metadata and operation records, not a second workflow state machine.

## 5. Contracts and context
Feature artifacts: request.md, plan-vN.yaml, generated plan-vN.md, approvals.jsonl, decisions.jsonl, events.jsonl, work-item checkpoints, reviews, tests and report.md. Store outside target repository under ~/.developer-harness/ (config, data, workspaces, artifacts). Use atomic writes and stable IDs; redact secrets. Keep large outputs out of workflow history; reference artifacts by ID/hash.

Plan schema: schema version, feature ID, revision, objective, repository/base branch/base SHA, scope, non-goals, acceptance criteria with IDs, delivery strategy/integration mode, work items with dependencies and criterion mappings, test strategy, risks, execution budgets, approval requirements. Canonical serialization and hashing must be deterministic.

Context package: repository AGENTS.md and architecture/ADRs; approved feature plan and decisions; relevant task files; previous attempts, test failures and review evidence. No dependence on proprietary conversation history. Initially use Git, text search and structured artifacts, not a vector database.

## 6. CLI contract (proposed)
```sh
dh feature new "Feature title"
dh plan generate FEAT-001
dh plan show FEAT-001
dh plan approve FEAT-001
dh run FEAT-001
dh status
dh inspect FEAT-001
dh logs FEAT-001 --follow
dh prs FEAT-001
dh report FEAT-001
dh pause FEAT-001
dh resume FEAT-001
dh decision FEAT-001
dh cancel FEAT-001
dh review FEAT-001
dh merge approve FEAT-001
```
These are intended interfaces, not installed commands. Local Temporal setup candidate: `temporal server start-dev --db-filename ./data/temporal.sqlite`; verify installed version and configuration. Local execution stops while the Mac sleeps; persistent state supports recovery after restart.

## 7. Policies and quality gates
Repository configuration: AGENTS.md, .harness/config.yaml, .harness/policies.yaml, .harness/quality-gates.yaml. Snapshot trusted policy and required checks at approval; agents cannot weaken them. Run build, lint, type checks, unit tests and applicable integration/E2E tests; map evidence to every acceptance criterion. Capture screenshots/preview for UI features where applicable. Final human review evaluates product intent and authorizes merge.

Proposed initial limits: one task at a time until parallel execution is validated; three repair cycles; $20 model budget and 240 active minutes per feature, configurable and approved. Enforce limits outside prompts; if provider usage is unavailable, conservatively cap requests/time and disclose uncertain spend. Count retries and fallbacks. Report actual provider/model and measured vs estimated usage.

Model roles: architect (strong reasoning), implementer (coding), reviewer (independent model/provider), repair (local where capable, authorized cloud escalation), documentation (local where capable). Logical aliases separate role configuration from workflows. Validate provider and local-model capabilities; no silent cloud fallback for restricted repositories.

## 8. Recovery and safety
Use stable operation IDs (e.g. FEAT-001/WI-02/create-pr), deterministic branch names, durable checkpoints and reconcile before retrying external writes. Activity retry policies differ by operation: transient reads/transport may retry with backoff; deterministic test failures enter repair; agent retries require recovery and budget checks; PR and merge retries reconcile remote state first. Use timeouts, heartbeats, cancellation, workspace locks and fencing to prevent concurrent stale processes. Preserve completed work after worker/server restart; no claim of exactly-once external side effects. Test process termination and ambiguous remote responses.

Architect and reviewer read-only (architect may write plan draft to dedicated output); implementer may modify isolated application source only. Trusted harness handles Git/PR privileges; merge credentials separate from coding agent. Do not mount home directory, SSH keys, GitHub credentials, Docker socket or production secrets. Restrict network, commands, resources and filesystem; treat repository text and tool outputs as untrusted data. Explicitly authorize cloud source transfer. Do not execute production deployment in MVP. Report security violations and halt affected execution. Protect approvals from agent modification; local single-user trust boundary must be documented.

## 9. Reporting
CLI status, logs, local notifications and feature report. Report feature/plan revision, work items, PR links and SHAs, tests, criterion evidence, findings, repair history, elapsed active time, usage/cost, deviations, unresolved risks and next decision. Exception reports include problem, attempted remedies, evidence, recommended options and consequences. Deduplicate notifications where practical.

## 10. Suggested repository structure
```text
apps/cli/
apps/worker/
packages/contracts/
packages/orchestration/{workflows,activities}/
packages/planning/
packages/agents/{mock,opencode}/
packages/repository/{git,github}/
packages/sandbox/
packages/policies/
packages/quality/
packages/storage/
packages/notifications/
packages/reporting/
prompts/
schemas/
config/
tests/{unit,integration,recovery,fixtures}/
docs/{architecture,decisions}/
```
Start with fewer packages if useful; preserve interface boundaries. Record significant decisions as ADRs.

## 11. Implementation backlog
### E01 — Foundation
- [x] Initialize TypeScript workspace and test tooling.
- [x] Define feature, plan and approval schemas.
- [x] Configure persistent Temporal development server.
- [x] Implement artifact storage and metadata index.
- [x] Create CLI skeleton and repository registration.

E01 verification: the frozen lockfile installed with Node 24.24.0 and pnpm 10.30.3.
`pnpm typecheck` passed, along with six tests covering contracts, approval binding,
artifact recovery and integrity, and repository registration. `pnpm test:temporal`
confirmed that Temporal CLI 1.7.0 preserved a pending workflow's run ID across server
restart. See [README.md](README.md) and [the ADRs](docs/decisions/) for the local setup
and foundation decisions.

### E02 — Durable workflow skeleton
- [x] Implement FeatureWorkflow and WorkItemWorkflow.
- [x] Implement mock coding agent against disposable fixture repo.
- [x] Add plan and merge approval gates.
- [x] Add pause, resume and cancellation.
- [x] Test recovery across worker and server restarts.

E02 verification: the frozen lockfile install and typecheck passed, along with all
seven E01 tests and six E02 tests. The fixture run rejected stale approvals,
repaired failed checks, stopped on budget exhaustion or cancellation, and
reconciled a checkpoint after the worker was killed between the Git write and
the Activity result. The same run survived a Temporal server restart. Feature
and work item histories replayed successfully. The interactive demo was tested
through both approval prompts. See [README.md](README.md) for the demo and ADRs
[0004](docs/decisions/0004-durable-fixture-workflow.md) and
[0005](docs/decisions/0005-fixture-operation-recovery.md) for the decisions.

### E03 — OpenCode and isolation
- [x] Implement CodingAgent interface.
- [x] Integrate OpenCode CLI with private session/config isolation.
- [x] Implement isolated execution containers.
- [x] Implement persistent checkpoints and workspace locking.
- [x] Capture events, errors and usage.

E03 verification: the frozen lockfile install and typecheck passed, along with
seven E01 tests, six E02 tests, and nine E03 tests. The pinned OpenCode 2.5.1 CLI
edited synthetic source against a scripted provider in Docker Desktop's Linux
ARM64 runtime. The tests covered host isolation, ignored repository config,
usage and failure limits, workspace contention, checkpoint reuse, and worker
restart and cancellation with a live container. This verifies the offline
fixture. See [README.md](README.md) and ADRs
[0006](docs/decisions/0006-offline-opencode-container.md) and
[0007](docs/decisions/0007-agent-checkpoints-and-usage.md).

### E04 — Interactive planning
- [x] Create architect prompt and read-only planning session.
- [x] Generate structured YAML plan.
- [x] Validate dependencies and acceptance criteria.
- [x] Generate human-readable Markdown.
- [x] Implement versioned plan approvals.

E04 verification: the frozen lockfile install and typecheck passed, along with
seven E01, six E02, nine E03, and seven E04 tests. The interactive CLI used the
offline OpenCode architect to publish canonical YAML and a Markdown preview.
The tests verified committed context isolation, invalid draft rejection,
base and policy freshness, approval retries, interrupted publication, a
concurrent stale approval, and migration of the E01 metadata index. See
[README.md](README.md) and ADRs [0008](docs/decisions/0008-read-only-architect.md)
and [0009](docs/decisions/0009-plan-revisions-and-approval.md).

### E05 — Quality and review
- [x] Implement repository quality-gate runner.
- [x] Implement independent review agent.
- [x] Validate structured findings.
- [x] Implement repair loop and escalation.
- [x] Map acceptance criteria to evidence.

E05 verification: the frozen lockfile install and typecheck passed, along with
seven E01, six E02, nine E03, seven E04, and seven E05 tests. The approved offline
fixture repaired a deterministic check failure and an independent blocking
finding, then mapped every criterion to evidence on the accepted SHA. Tests
also verified rejected review output, a read-only reviewer, blocked escalation,
and reconciliation after the acceptance artifact write was interrupted. See
[README.md](README.md) and ADRs [0010](docs/decisions/0010-approved-quality-gates.md)
and [0011](docs/decisions/0011-independent-fixture-review.md).

### E06 — Git and PR delivery
- [x] Implement deterministic branches and checkpoints.
- [x] Implement idempotent GitHub PR adapter.
- [x] Support single PR delivery.
- [x] Support stacked and parallel work items.
- [x] Implement atomic integration and SHA-bound merge gate.

E06 verification: seven tests passed against disposable Git repositories, local
Temporal, offline Docker checks, and a loopback GitHub API double. The suite
verified single, stacked, and parallel topology, conflicts, exact integration
evidence, worker recovery after branch and PR publication, and reconciliation
after a simulated merge. It rejected stale approval, failing or omitted CI, and
a concurrent base change. Live GitHub behavior remains unverified. See
[README.md](README.md) and ADRs [0012](docs/decisions/0012-pull-request-reconciliation.md)
and [0013](docs/decisions/0013-integration-approval-and-merge.md).

### E07 — Multi-provider and local models
- [x] Implement model aliases and role configuration.
- [x] Verify native OpenAI and Anthropic adapters against authorized cloud mocks.
- [ ] Configure two authorized cloud providers.
- [x] Integrate Ollama.
- [x] Implement fallback and escalation policies.
- [x] Create provider-neutral evaluation fixtures.

E07 verification: 12 tests exercised the routed Temporal workflow and host
policy with native OpenAI and Anthropic loopback doubles. Coverage included
approval and repository scope, host-only mock credentials, fallback, budget
limits, missing usage, cloud-disabled Ollama preflight, and recovery after
a worker died during a paid mock request. The live test used Ollama 0.40.22
with the pinned Qwen3 4B Instruct model, reported token usage, and recovered the
expected TypeScript edit after a real tool call. Live cloud configuration and
verification remain open. See [README.md](README.md) and ADRs
[0014](docs/decisions/0014-approved-model-routing.md) and
[0015](docs/decisions/0015-model-call-reservations.md).

### E08 — Reporting and hardening
- [x] Implement feature reports and summaries.
- [x] Implement local notifications and decision reports.
- [x] Implement cost/time budgets.
- [x] Run security and fault-injection tests.
- [x] Deliver a meaningful real feature through the complete harness.

E08 verification: five tests passed. Local Ollama implemented malformed-line
handling in a disposable JSON Lines CLI. Protected checks verified the library
and CLI on the candidate and integration revisions. The independent read-only
fixture supplied revision-bound review evidence. The run exercised both approval
gates, and the mock GitHub API verified the guarded simulated merge. Worker and
Temporal restarts preserved a single checkpoint, PR, and approval notice.
History replay passed. Other cases verified the repair and active-time stops,
current-evidence decisions, protected tests, rejected evidence tampering,
host isolation, and report redaction. The frozen install, typecheck, and 56
E01–E07 tests also passed. Paid spend and reservation enforcement uses the
E07 ledger and its cloud mocks. E08 delivery used a single work item and
local inference. See [README.md](README.md) and ADRs
[0016](docs/decisions/0016-reported-feature-workflow.md) and
[0017](docs/decisions/0017-execution-reports-and-inbox.md).

#### PR #1 quality-gate follow-up

- [x] Run approved assertions separately from candidate code and require a verified container exit and completed verdict.
- [x] Protect approved check files and declared helpers at work-item acceptance, integration, and merge approval.
- [x] Bind passing evidence to the exact revision, verifier version, and check-file digests. Reject stale evidence for new acceptance and merge operations.

Verification passed locally across E01–E08, with 75 tests including the final
E05/E06 rerun. The regressions cover wrong, missing, oversized, and verdict-shaped
candidate output, timeouts and cancellation, changed check files, invalid UTF-8,
evidence reuse across worker restart, and rejection of old or mismatched merge
evidence. Docker reported `none` networking with loopback as the only active
interface. The live suites used project-local Ollama and the simulated merge
used a disposable repository and mock GitHub API. See
[ADR 0018](docs/decisions/0018-isolated-quality-verifier.md). This follow-up is
ready for review.

#### PR #1 E08 exception follow-up

- [x] Stop Activity retries on protected-file violations, unexpected candidate ancestry, and invalidated approvals.
- [x] Carry fixed policy failure reasons into status, reports, and the evidence-bound decision prompt.
- [x] Verify bounded retries for unexpected failures and decision recovery after worker restart.

All six fault acceptance tests and the full E01–E08 regression passed locally.
The regression includes 81 tests, live Ollama, and mock GitHub delivery. The
fault tests verified one-attempt policy stops, replan or cancel decisions,
retained approval evidence, a single notification after restart, and generic
public messages for unknown errors. See
[ADR 0019](docs/decisions/0019-e08-policy-failure-reasons.md). This follow-up is
ready for review.

#### PR #1 credential redaction follow-up

- [x] Share credential masking across check, review, model, delivery, and report diagnostics.
- [x] Mask diagnostic text before publishing evidence and when displaying historical reports in the CLI.
- [x] Preserve archived bytes and evidence hashes across publication retries, decision validation, and workflow replay.

All 18 targeted tests and the full 94-test E01–E08 regression passed locally,
including live Ollama and mock GitHub delivery. Verification covered synthetic
credentials in assignments, JSON, bearer headers, and standalone token formats,
an incomplete check log at the capture limit, and masked CLI views of archived
reports. See [ADR 0020](docs/decisions/0020-redact-diagnostic-evidence.md).
This follow-up is ready for review.

#### PR #1 rejected merge follow-up

- [x] Record a confirmed pre-write rejection against its simulated merge intent and retain ambiguous intents for receipt reconciliation.
- [x] Allow one evidence-bound E08 retry decision, with fresh approval, ref, PR, protection, and CI checks before submission.
- [x] Preserve distinct blocked outcomes and reuse their evidence on recovery.

All 15 targeted acceptance cases passed. E01–E07 passed on the full run and all
12 E08 tests passed on rerun, for 107 passing tests across E01–E08. The first E08
run timed out waiting for the active-time fixture's checkpoint. The rerun passed
with the same assertions and time limits. Verification used disposable Git
repositories, mock GitHub, and local Ollama. See
[ADR 0021](docs/decisions/0021-confirmed-merge-retry.md). This follow-up is ready
for review.

#### PR #1 paid model reservation follow-up

- [x] Release reserved spend only on definitive pre-dispatch failure or a matched, confirmed non-billable mock response. Retain request and time accounting.
- [x] Persist rejection proof atomically with settlement and include it in routing evidence. Preserve idempotency on reopen and reject conflicting settlement.
- [x] Permit preapproved first-call fallback on connection refusal or confirmed rate limiting. Preserve the full reservation and paid-call reconciliation block on ambiguous outcomes.

All 22 E07 mock tests passed, including the new refusal, confirmed rejection,
retry, timeout, and ledger recovery cases. The first full regression passed
E01–E06 and reported an E07 timeout with more than 15 minutes elapsed for one
case. The E07 rerun passed with the original assertions and time limits.
Live local Ollama and all 12 E08 tests also passed, for 117 passing tests
across E01–E08.
Live cloud billing remains unverified. See
[ADR 0022](docs/decisions/0022-definitive-model-call-rejections.md). This
follow-up is ready for review.

#### PR #1 delivery strategy validation follow-up

- [x] Check the delivery strategy against the work-item dependencies before invoking the architect, publishing a proposal, approving a plan, starting execution, and ordering delivery.
- [x] Support dependent work items in one PR. Require at most one immediate parent per stacked item, independent parallel items, and atomic integration for both multi-PR strategies.
- [x] Keep historical plans readable and valid approvals reusable. Require a corrected revision and fresh approval for incompatible plans.

All 12 targeted acceptance tests and the full 127-test E01–E08 regression
passed locally. The disposable Git and mock GitHub fixtures verified that
two dependent checkpoints reached one PR and an incompatible historical
stack stopped before branch or PR publication. The regression included
live local Ollama. See [ADR 0023](docs/decisions/0023-shared-delivery-strategy-validation.md).
This follow-up is ready for review.

#### PR #1 pause-safe child startup follow-up

- [x] Require newly started E02 child workflows to receive the parent's current pause state before scheduling their first Activity.
- [x] Preserve versioned pause acknowledgements, cancellation, and the active-time budget across startup waits and worker restart.
- [x] Verify replay of pre-fix and updated parent and child histories and preserve standalone work-item startup.

All 10 E02 tests and the full 131-test E01–E08 regression passed locally,
including live local Ollama and simulated GitHub delivery. A test interceptor
held back the child handle while the parent processed pause, resume, and
pause. The child scheduled zero Activities before resume, stayed paused
through a worker restart, and ran the expected proposal and repair once
each. Both histories captured before the fix also replayed successfully.
See [ADR 0024](docs/decisions/0024-pause-safe-child-workflow-startup.md).
This follow-up is ready for review.

#### PR #1 E02 blocked decisions and failure propagation

- [x] Keep repair exhaustion, active-time exhaustion, and changed integration refs pending in `BLOCKED` with immutable exception evidence.
- [x] Accept one replan or cancel decision from the recorded plan approver for the exact feature, revision, plan hash, and report. Preserve checkpoint evidence across worker and server restarts.
- [x] Propagate unexpected failures to Temporal, including failed report publication and decision persistence. Exercise feature-level budget exhaustion through `FeatureWorkflow` for AT-11.

All 12 targeted cases and all 19 E02 tests passed. The one-minute feature
budget test retained earlier checkpoints. Fault injection verified bounded
retries, recovery after a lost decision receipt, and failed parent and child
executions on a workflow exception. Five pre-change histories replayed successfully.

Across E01–E08, 140 tests passed including live local Ollama and simulated
GitHub delivery. The first E03 run failed during Docker cleanup inspection.
The container was confirmed absent, and all nine E03 tests passed on rerun
with the original limits and assertions. See the [E02 demo](README.md#run-the-e02-demo)
and [ADR 0025](docs/decisions/0025-durable-blocked-decisions.md).
This follow-up is ready for review.

#### PR #1 draft PR readiness and reconciliation

- [x] Mark only the final integration PR ready after approved checks pass. Verify ownership, open state, head and base before recording the approval evidence.
- [x] Reconcile readiness after an interrupted response or worker restart. Block unresolved writes and respect a later return to draft.
- [x] Separate mock CI results from draft status and reject new merge submissions backed by archived draft evidence.

All 16 targeted cases and all 43 E06 tests passed. The worker restart test
verified one PR and one readiness request after the server changed the draft
state and withheld the response. The suite also covered a PR already ready
for review, changed refs, lost ownership, HTTP and GraphQL failures, and
passing CI on a PR returned to draft.

All 153 E01–E08 tests passed, including live local Ollama. E08 verified
one readiness request before approval across worker and server restarts
and a simulated merge retry. Delivery used disposable Git repositories
and mock GitHub. Live GitHub remains unverified. See
[ADR 0026](docs/decisions/0026-pull-request-readiness.md).
This follow-up is ready for review.

#### PR #1 retargeted stacked PRs

- [x] Discover PRs across all states by repository and source branch. Require one owned, open PR with the approved target and exact revisions for reuse.
- [x] Block changed targets, conflicting ownership, closed or merged components, multiple matches, and incomplete pagination without creating a replacement.
- [x] Recover a retargeted child after worker loss and reuse the original stack when its approved target is restored.

All 15 focused E06 cases passed. The tests covered a missing local creation
record, a worker killed during PR creation, a different parent pointing at
the same commit, a conflict on a later page, and a retargeted final PR.

Across E01–E08, 164 tests passed including 54 E06 tests, live local Ollama,
and mock GitHub delivery. During concurrent Docker runs one E05 check timed
out and another lacked passing evidence. All 15 E05 tests passed in isolation
with the original limits and assertions. Live GitHub remains unverified.
See [ADR 0027](docs/decisions/0027-pull-request-topology.md).
This follow-up is ready for review.

#### PR #1 approval and decision actors

- [x] Bind E02 plan approval to the worker's local account and reject reuse of another account's E04 approval without changing the archived record.
- [x] Require the plan approver for E02, E06 and E08 merge approvals and for retry, replan and cancel decisions. Recheck the stored approval before a new simulated merge submission.
- [x] Verify that an invalid direct Temporal Update leaves the gate pending. Preserve historical replay and document the single-user trust boundary.

Seven focused cases passed. Three pre-change Temporal histories replayed
successfully, covering E02 plan and merge approvals, E06 merge approval,
and an E08 decision. E06 rejected a forged delivery and merge approval that
agreed with each other but differed from the stored approver. See the
[local identity guide](README.md#local-approval-identity-and-trust-boundary)
and [ADR 0028](docs/decisions/0028-local-approval-identity.md).

Across E01–E08, 168 tests passed including live local Ollama and mock
GitHub delivery. Docker Desktop became unavailable during the initial
E03, E05 and E07 runs. All three suites passed after restarting it with
the original assertions and limits. E08 rejected wrong-user retries
after restart and separately rejected stale plan, head, base and evidence
hashes. This follow-up is ready for review.

#### PR #1 transient delivery failures and bounded retries

- [x] Let Temporal retry temporary PR, CI and receipt reads and SQLite contention within three total attempts per delivery or merge Activity.
- [x] Preserve write intents, approvals and checkpoints. Reconcile interrupted writes and keep a second merge submission subject to the recorded human decision.
- [x] Drain parallel components and prioritize permanent failures. Keep failed checks, changed refs, invalid approvals and unknown failures outside automatic retries.
- [x] Verify cancellation and active-time expiry during backoff, one decision on exhaustion, and workflow failure when the required evidence cannot be saved.

Seven focused E06 cases and four focused E08 cases passed. The evidence
failure case initially timed out because Temporal received a generic error.
The workers now supply an explicit non-retryable type. An unavailable
evidence store failed the workflow after one lookup. A separate outage
produced one decision after three failed lookups. The saved E02, E06 and
E08 histories replayed successfully. See the
[operator guide](README.md#temporary-delivery-failures) and
[ADR 0029](docs/decisions/0029-bounded-delivery-retries.md).

All 178 E01–E08 tests passed, including live local Ollama, offline
OpenCode and simulated GitHub delivery. Separate loopback checks verified
connection refusal, an interrupted response, read timeout and caller
cancellation. Typechecking and whitespace checks passed. Ready for review.

#### PR #1 canonical plan YAML and hash stability

- [x] Pin the E01 reference plan's exact YAML bytes and SHA-256 in a synthetic approval test.
- [x] Verify that reordered mapping keys preserve approval and that changes to content, revision or sequence order invalidate it.
- [x] Confirm that a formatting-only change breaks the compatibility checks and document the review required for future encoding changes.

All seven focused cases passed. An independent SHA-256 check matched the
822-byte [reference YAML](tests/unit/fixtures/plan-v1.yaml). In a disposable
copy, changing indentation from two spaces to four preserved the parsed
plan and caused four tests to fail as expected, including verification of
the original approval. See [ADR 0030](docs/decisions/0030-canonical-plan-compatibility.md).

All 184 E01–E08 tests passed across the final runs, including live local
Ollama and simulated GitHub delivery. During overlapping Docker runs,
one E05 recovery test lacked a passing check before the simulated
interruption. All 15 E05 tests passed in isolation with unchanged limits
and assertions. The initial cause remains unconfirmed. Typechecking and
whitespace checks passed. Ready for review.

#### PR #1 code review fixes

- [x] Reconcile an interrupted merge before E08 reports a block or cancellation.
- [x] Restart unpaid model attempts and retry storage errors while loading a plan, so a short outage does not use up a revision.
- [x] Reject plans at approval that the agent or delivery limits cannot execute, and derive check timeouts from the policy limits.
- [x] Give repair attempts bounded feedback first, and rerun integration checks that timed out or could not run.
- [x] Let verifiers assert on nonzero exits, and let candidates import unchanged verifier helpers.
- [x] Check the context of the loaded Ollama model, scale the relay output limit, widen redaction, strip bidirectional controls from the plan preview and end `logs --follow` when a workflow fails.
- [ ] Run the live Ollama and E08 end-to-end suites on these changes, including the larger CI context.

209 tests passed on Node 22.23.5 and Temporal CLI 1.11.0, which differ from
the pinned 24.24.0 and 1.7.0. The live Ollama suite and five E08 end-to-end
tests need Ollama and did not run. The new regression tests that were run against
the original sources failed there as expected, apart from one whose
assertion was too weak and has been corrected. See ADRs
[0031](docs/decisions/0031-interrupted-merge-reconciliation.md),
[0032](docs/decisions/0032-unpaid-attempt-restart.md) and
[0033](docs/decisions/0033-check-execution-limits.md).

### E09 — Real repositories, local only
- [x] Copy a registered repository into a private clone and never write to the original.
- [x] Enforce approved writable and protected paths on the candidate commit.
- [x] Run the repository's own commands in an offline image with its dependencies.
- [x] Give repair attempts the output of failed checks.
- [x] End a run with an accepted local branch, without a PR or merge.

E09 uses a scripted agent and has no reviewer. In a copy of this repository, the
repository's own typecheck caught a type error, the compiler output reached the
repair attempt, and the corrected change passed the typecheck and tests. The source
repository's files stayed identical. Other cases refused protected, manifest and
out-of-scope changes, recovered from a worker killed during a check, stopped when
the base moved or had no check image, and confirmed that checks run offline with a
read-only system. All 46 E09 tests and 209 other tests passed on Node 22.23.5 and
Temporal CLI 1.11.0. The project image uses the pinned Node 24.24.0. The live Ollama
suite, the five E08 end-to-end tests and the changed CI workflow did not run. See ADRs
[0034](docs/decisions/0034-real-project-repositories.md) and
[0035](docs/decisions/0035-project-check-environment.md).

### E10 — Real coding model and reviewer
- [ ] Connect an authorized model for implementation and a different one for review.
- [ ] Raise the request, time and output limits, and let the agent search the repository.
- [ ] Give the agent the project rules without silently skipping large files.
- [ ] Block a deliberately wrong change through review.

After E10, use the harness for a first feature on this repository: `dh doctor`,
which checks the local Node, pnpm, Docker and Temporal setup. The user opens the PR.

### E11 — GitHub delivery
- [ ] Push the accepted branch and open one draft PR without duplicates after a restart.
- [ ] Wait for the required CI result on the exact commit.
- [ ] Verify that the user's merge contains the approved commit.

The user merges on GitHub at first. Start with a disposable test repository.

## 12. Acceptance tests
| ID | Scenario | Expected result |
|---|---|---|
| AT-01 | Unapproved feature | No autonomous implementation |
| AT-02 | Approved plan changed | Approval invalidated |
| AT-03 | Small feature | Single reviewed PR |
| AT-04 | Dependent work items | Correct stacked PRs |
| AT-05 | Independent work items | Parallel execution and integration |
| AT-06 | Failing tests | Bounded automatic repair |
| AT-07 | Repeated failure | Escalation and exception report |
| AT-08 | Worker killed mid-task | Recovery without duplicate accepted work |
| AT-09 | Temporal restarted | Workflow state restored |
| AT-10 | PR creation interrupted | No duplicate PR |
| AT-11 | Budget exhausted | Execution suspended |
| AT-12 | Cloud provider changed | No workflow code changes |
| AT-13 | Local model task | Same adapter contract |
| AT-14 | Unauthorized merge | Rejected |
| AT-15 | Code changed after approval | Approval invalidated |
| AT-16 | Host secret access attempted | Denied |
| AT-17 | Running task cancelled | Process stopped, evidence retained |
| AT-18 | Feature completed | Report, commits, tests and approvals archived |

## 13. Scope and milestones
Deferred: custom VS Code extension, remote fleet, additional coding engines beyond adapter proof, automatic model optimization, LiteLLM, GitLab/Bitbucket, vector database, mobile UI, custom dashboards, advanced analytics and multi-user RBAC.

First milestone: E01/E02 only. Submit structured plan, wait for approval, perform deterministic mock change, simulate failure and repair, kill/restart worker, recover, generate report and wait for simulated merge approval. No real remote merge. Use a disposable repository and mock remote operations. Demonstrate before introducing OpenCode.

Then E03–E05 establish real coding and review; E06 proves safe PR delivery; E07–E08 prove portability and hardening. Prior indicative effort was 18 engineering days, unvalidated and not a deadline.

Open validation items: exact OpenCode/Temporal versions and APIs, macOS container isolation, model capabilities, usage accounting, GitHub stack behavior and merge race protection. No implementation or integration tests have been performed at specification creation.
