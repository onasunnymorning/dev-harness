# ADR 0032 · Restart model attempts that cost nothing

Implemented and awaiting review. Extends [ADR 0015](0015-model-call-reservations.md).

## Context

The ledger refused to begin an attempt twice. That protects paid calls, but
it also blocked a feature for good when a worker stopped during a free local call.

## Decision

A retried Activity can begin a recorded attempt again when the attempt did
not finish and none of its calls has a cost or a paid reservation. Earlier
calls and time stay charged to the feature. New calls continue the numbering,
so the feature request limit still holds. The route's timeout is reserved
again in full. Paid, finished and fallback attempts behave as before.

A cancelled result is stored under its own evidence name. It is kept for
review and never returned as the result of a later Activity attempt.

## Context size

Before each Ollama call the harness reads `/api/ps` and compares the
context of the loaded model with `inputLimit + outputLimit`. If the model
is not loaded, it loads it with a request that has no prompt. A smaller
context stops the route, because Ollama would drop part of a long prompt
without an error.
