# ADR 0033 · Limits and inputs of required checks

Implemented and awaiting review. Updates [ADR 0018](0018-isolated-quality-verifier.md).

## Shared helper files

The harness removed every protected file from the candidate container. A
correct candidate that imports a file the verifier also uses could not run.
Candidate containers now receive the unchanged helpers from
`protectedPaths`. They still never receive the check entry point. `read`
returns `null` for every protected file, and `run` and `call` refuse
protected files. A helper is therefore visible to the code under test, so
do not put expected answers in one.

## Candidate exit codes

A candidate that exits with a nonzero code no longer turns a passing
verdict into `infrastructure`. The verifier sees the exit code and decides.
Output over the limit, a timeout and a container killed for memory are
still reported as `timeout` or `infrastructure`.

## Time for a full check set

One Activity runs all required checks in sequence. Its timeout now derives
from the limits that the planning policy enforces: 40 checks of 30 seconds,
plus container setup. The three-second heartbeat still detects a lost
worker. In E05 and E08 the approved active time also bounds the stage.

## Plan limits

The planner rejects plans that the later stages cannot execute: more than
16 work items or 32 criteria, a criterion whose ID and description exceed
512 characters, or a criterion listed twice in one work item. The check is
separate from the plan schema, so archived revisions remain readable.
