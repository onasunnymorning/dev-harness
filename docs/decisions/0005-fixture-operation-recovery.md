# ADR 0005 · Recovery of fixture operations

Accepted for E02.

The mock subprocess proposes text over IPC. Its SQLite lock permits only one mock to run per fixture, and a lost parent closes the IPC channel and exits the child. The worker builds the candidate in an isolated Git index, runs its own check against that exact object, and owns ref and evidence writes.

A candidate commit uses a stable feature, plan revision, item, and attempt identifier, with fixed fixture Git metadata. A retry can derive the same object from the same inputs. An accepted checkpoint advances the fixture integration ref only from the expected predecessor. If an Activity dies after advancing the ref, retry observes the same resulting SHA and fills in the missing artifact. E01 immutable artifact keys make repeat writes safe and detect divergent content.

These rules apply to the disposable fixture. The Git ref acts as the recovery point for its accepted checkpoint, and the local artifact provides an audit record. The simulated completion record is likewise checked on retry before the Activity attempts a new write.
