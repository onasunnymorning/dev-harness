# ADR 0022 · Settle paid model reservations on definitive rejection

Implemented and awaiting review. This extends [ADR 0015](0015-model-call-reservations.md).

The host establishes a fresh loopback TCP connection for each model request. A refused connection while it is still connecting, or cancellation before constructing the request, proves that the request was never transmitted. A loopback cloud mock can also confirm a non-billable rejection using a structured response that echoes the host's stable call ID. The adapter checks that confirmation against the request and supported status. It records a fixed reason without storing the response body or credentials.

SQLite settles a confirmed rejection and records its proof in one transaction on the existing attempt and ordinal. The request and elapsed time still count, while the associated spend reservation becomes zero. Repeating the same proof is idempotent. Conflicting evidence is rejected. Reopened ledgers preserve both the settlement and its reason, and routing evidence includes the recorded rejections. The additive table leaves historical accounting intact.

A first-call connection refusal or confirmed rate limit can use a preapproved fallback, subject to the existing authorization and remaining budgets. Confirmed authentication and validation rejections stop the attempt. Subsequent approved attempts can use released spend within the feature's remaining request, time, and cost limits.

Unconfirmed HTTP errors, timeouts, interrupted streams, and worker crashes retain the reservations and reconciliation block. A complete stream without reported usage retains its approved cost ceiling. The mock no-charge response contract applies to the loopback cloud fixtures. Live provider billing behavior requires independent verification before enabling cloud delivery.
