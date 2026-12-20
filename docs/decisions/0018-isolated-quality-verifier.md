# ADR 0018 · Isolate required check assertions from candidate execution

Implemented and awaiting review. This updates the execution and evidence rules in [ADR 0010](0010-approved-quality-gates.md).

An approved check defines a Node entry point, arguments, timeout, criterion IDs, and any additional protected files. The plan binds the trusted policy and the base commit. The harness resolves the check bundle from that commit and verifies the exact bytes against the candidate and integration snapshots. A missing or changed file stops the gate. The text fixtures reject Git blobs that cannot round-trip as UTF-8. Declare any verifier helper or data file in `protectedPaths` so the harness can verify and load it.

The check exports a default function that runs in an offline verifier container. That container receives the approved check bundle. A host broker supplies bounded source text as data and runs requested Node scripts or module exports in disposable candidate containers. Candidate containers have separate process, network, and filesystem namespaces and never receive the check entry point. They do receive unchanged helper files from `protectedPaths`, because the candidate may import them too. See [ADR 0033](0033-check-execution-limits.md). Their stdout and stderr are captured as observations. The verifier asserts on those observations and sends a completion verdict over its own attachment. The host checks that verdict against the Docker exit state and rejects incomplete or inconsistent results. No target code runs on the host.

The approved assertions define what behavior the gate proves. They must treat candidate text, stdout, and stderr as data. The fixture interface supports source inspection and black-box Node checks. Tests that import candidate code directly into the assertion process need to use the broker instead.

The existing check deadline covers verification and candidate calls. Cancellation closes the attachment and removes both containers. Stable container names and the host workspace lock let a retry remove stale resources before starting over. Logs remain bounded and pass through the quality gate's redaction before persistence.

Check evidence records the verifier version and SHA-256 of each protected file. Acceptance checks the current evidence for the exact work-item SHA. Delivery checks it again at the integrated SHA and before applying a merge approval, including that the report covers the complete approved check set. Merge recovery reads the pinned policy snapshot so it can verify evidence even if an earlier merge already advanced `main`.

Existing artifacts stay immutable and readable as history. Earlier gate results and approvals based on them cannot authorize a new acceptance or merge. A pending execution with those results needs a fresh approved plan revision, checks and review on the candidate, and approval of the new integration evidence.
