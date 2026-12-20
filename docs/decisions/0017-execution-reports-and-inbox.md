# ADR 0017 — Execution reports and local inbox

Status: Accepted for E08

Temporal holds the live status. Each execution transition publishes an
immutable JSON report keyed by feature, approved revision, and transition
number. Its input digest makes a retry with the same transition reuse the
saved accounting and notification. A deterministic Markdown rendering is
archived beside the JSON. The JSON is the inbox event and canonical source
for both renderings. Retrying after either write reconciles the same pair.

Reports validate digest-addressed plan, model, check, review, acceptance,
integration, and completion evidence. Work-item evidence must match the
approved base, work item, and candidate SHA. Integration evidence names the
approved head and base. Reports include criterion coverage, actual attempt
outcomes, PR lineage, and decision receipts.

The CLI exposes approval, escalation, and completion notifications through
the local inbox and event stream. Those notices share the report's stable
operation identity. The inbox tracks the logical notice durably across
worker and server restarts.

Reports use bounded summaries and typed evidence references. Display text
passes through credential redaction and Markdown escaping. GitHub links in
the fixture renderer accept the loopback mock's PR URL format. Provider
reported tokens, estimated costs, and retained reservations are distinct
fields. When provider usage is unavailable, the report exposes the missing
usage count and the retained reservation.
