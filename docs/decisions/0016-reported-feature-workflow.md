# ADR 0016 — Reported feature workflow

Status: Accepted for E08

E08 adds a separate Temporal workflow keyed by feature and approved plan
revision. It loads the current E04 plan and policy, routes implementation
through the E07 agent, and passes real candidates through E05 checks and
revision-bound review. E06 consumes the resulting acceptance artifact and
revalidates the base, integration SHA, exact evidence, and required checks
before a simulated merge. Earlier fixture workflow types remain available for
regression and replay.

The end-to-end fixture handles one work item against a private Git repository.
Its JSON Lines CLI runs a protected check covering both valid rows and
malformed input. The agent can change the implementation file. The trusted Git
adapter checks the candidate tree against the approved base, including the
contents of the CLI and required test. The independent OpenCode review uses a
read-only offline fixture and binds findings to the checked SHA. Ollama supplies
real implementation tool calls. A loopback service supplies GitHub behavior
and advances only the disposable fixture's protected ref.

The workflow measures active elapsed time around execution Activities using
Temporal's deterministic clock and limits each Activity scope to the remaining
allowance. Active time includes retries and recovery while an execution
Activity is outstanding. Approval, decisions, explicit pauses at boundaries,
and report publication are outside that allowance. The Ollama relay also
checks its per-attempt and feature model limits before dispatch. E07 continues
to account for requests, token usage, and spend. The feature timer and model
ledger are two views of the same run, so the report displays them separately.

An escalation identifies the current report and exact plan binding. A retry
is eligible for a recoverable candidate or check failure with another repair
cycle available. Replan closes the run pending a new approved revision. Cancel
preserves the evidence already published. Merge approval is a distinct
workflow update and retains E06's exact-revision checks and external write
reconciliation.
