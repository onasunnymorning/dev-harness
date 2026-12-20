# ADR 0030 · Preserve the canonical plan bytes and approval hash

Implemented and awaiting review. Extends [ADR 0002](0002-plan-approval-binding.md).

## Context

A serializer upgrade can change YAML indentation or quoting while preserving
the parsed plan. If a test uses the same serializer to create and verify
its approval, both sides change together. An existing approval still
contains the earlier hash and can fail verification.

## Decision

Keep the two-step E01 plan as a fixed input in
[the contract tests](../../tests/unit/contracts.test.ts). Store its
[canonical YAML](../../tests/unit/fixtures/plan-v1.yaml) separately and
record the expected SHA-256 as a literal in the synthetic approval.
Git checks out this fixture with LF line endings. The final newline is
part of the 822 UTF-8 bytes covered by the approval.

The tests compare the serialized bytes directly, hash the fixture
independently and compare both hashes with the saved approval. They verify
that the original input, the archived YAML and reordered mapping keys
retain approval. Changing the objective, revision or sequence order must
invalidate it. The existing unit test job runs these checks.

## Compatibility changes

If a dependency update changes the reference output, inspect the byte
diff and preserve the existing encoding where possible. A deliberate
format change requires a reviewed compatibility decision describing how
to verify archived revisions and when new approval is required. Keep
the original fixture and add a separate reference for the new format.
Never regenerate expected values during a test run or rewrite stored
approvals to match a new serializer.

This fixture covers one representative plan. Other plan shapes and
encoding edge cases may need additional examples.
