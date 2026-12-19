# ADR 0002 · Plan approval binding

Accepted for E01.

Use strict versioned Zod schemas for feature metadata, plans, and approval records. Validate dependency references and cycles, criterion references and coverage, budgets, and both mandatory approval requirements. Express the model budget in integer USD cents to avoid floating point rounding.

Hash the UTF-8 bytes of the validated YAML 1.2 document using SHA-256. Sort mapping keys, preserve sequence order and string content, and use the pinned YAML serializer to make output reproducible. Keep the Node hashing code in a separate entry point so schemas remain usable in a Temporal workflow. A change to the canonical encoding requires an explicit compatibility decision because it changes approval hashes.

A plan approval binds the feature ID, plan revision, and plan hash. A merge approval also records the integration SHA, base SHA, and evidence hash. The E01 helper verifies the plan binding. Human authorization, evidence validation, and live approval gates are workflow concerns.
