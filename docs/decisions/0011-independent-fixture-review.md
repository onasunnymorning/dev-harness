# ADR 0011 · Independent review and bounded repair

Accepted for E05.

The reviewer adapter receives the actual Git diff, approved criteria, passed checks, and prior unresolved findings. It uses a separate read-only OpenCode session without a source mount or tools. Its scripted response exercises the provider-neutral findings contract. A live reviewer model's judgment is outside the fixture proof.

The harness validates finding IDs, severity, criteria, and reviewed SHA. An omitted blocker remains unresolved. Resolution requires an explicit record on the new reviewed SHA and a passing check for the same criterion. Advisory findings remain visible in the acceptance report.

A separate Temporal fixture workflow runs implement, check, review, and repair Activities. Failed checks and open blockers consume the approved repair allowance. Every repaired revision starts a fresh check and review cycle. Timeouts, infrastructure failures, and exhausted budgets produce a blocked report with the retained evidence. The original E02 workflow remains a replay and regression fixture.
