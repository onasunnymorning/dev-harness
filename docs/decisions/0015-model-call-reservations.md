# ADR 0015 — Model call reservations

Status: Accepted for E07. [ADR 0032](0032-unpaid-attempt-restart.md) adds the restart of unpaid attempts.

Temporal owns execution and retries. A host SQLite ledger records stable
attempt and call IDs and the model resources reserved against a feature.
Before starting a route, the Activity reserves its active-time allowance.
Before sending a provider request, it reserves one request and the configured
worst-case cost of the approved input and output bounds. Reservations use
atomic transactions, and totals span workspaces, route fallbacks, attempts,
and plan revisions for the feature. The Activity also enforces the per-attempt
request count and timeout.

A fully received provider stream with usage settles the reservation using
reported tokens and approved rates. This yields an estimate in microdollars.
For a completed stream without usage, the ledger keeps the full cost ceiling
and reports usage as unknown. A definitive rate-limit rejection consumes a
request and releases the spend reservation. A timeout, interrupted stream,
or killed worker can leave a paid reservation unresolved. Recovery preserves
that reservation, reconciles the owned container, and blocks additional paid
dispatch until reconciliation. A lost worker also leaves the allocated time
reserved. Recovery can return an existing immutable checkpoint or result.
It treats an interrupted request as potentially executed.

Routing evidence records the selected provider and model, model attempts,
usage, and the feature ledger totals. Source changes remain isolated until
the harness checks the resulting snapshot. Downstream quality and review gates
still determine acceptance.
