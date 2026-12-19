# ADR 0020 · Redact credential-like text at diagnostic boundaries

Implemented and awaiting review. This extends the evidence handling in [ADR 0010](0010-approved-quality-gates.md) and [ADR 0017](0017-execution-reports-and-inbox.md).

The contracts package supplies a deterministic text redactor for credential assignments, quoted JSON values, bearer headers, and recognizable standalone token formats. It removes terminal control sequences before matching and preserves surrounding diagnostic text. Check logs discard an incomplete final line after a capture cutoff. Display code applies its length limit after masking.

The harness masks diagnostic text at the writers for check results, review findings and resolution notes, model output and proposal problems, and delivery failures. The redactor works on those text fields. Source snapshots, approval bindings, and evidence references retain their exact values. This covers harness diagnostic evidence and CLI views. Credential collection and process-level logging are outside this boundary.

The execution CLI masks the rendered view of historical reports and live status. Its evidence references still identify the original stored bytes. A report publication retry verifies the operation identity and reuses existing JSON and Markdown artifacts. It can create a missing Markdown view from the archived report. Immutable historical files stay available, including any diagnostic values they contained at publication.

E08 uses a Temporal patch marker where redaction affects report Activity inputs. Histories with the earlier masking behavior retain the earlier transformation during replay. New reports are masked at publication, including reports produced by an execution that started before the patch. Masking a displayed reason does not change which evidence hash authorizes a decision.
