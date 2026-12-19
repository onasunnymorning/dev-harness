# ADR 0010 · Approved check execution and evidence

Accepted for E05.

Trusted required checks may specify a structured executable, timeout, and criterion IDs. The plan preview shows the exact definition, which is part of the approved policy hash. Earlier command strings remain readable. The fixture requires an approved executable definition for every required check and coverage for every criterion. It rejects a missing, stale, or changed approval.

The check Activity reads an isolated snapshot of the candidate commit. It executes an allowlisted Node script directly inside the offline Docker fixture. A zero process exit is required, and nonzero exit, timeout, and infrastructure failure have distinct outcomes. The harness bounds logs, removes control characters, and masks credential-like text. The fixture uses synthetic source and no injected credentials.

The acceptance Activity verifies the hash and contents of each check and review artifact on the exact candidate SHA. It also rereads the current approved plan and policy under the planning publication lock. Its local ref update uses Git compare-and-set. If it is interrupted after updating the ref, a retry verifies that the existing ref already names the same candidate and records the missing evidence. The acceptance artifact maps every criterion to passing check artifacts and the current review.
