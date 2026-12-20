# ADR 0035 · Run a project's own checks in a prepared offline image

Implemented and awaiting review. Applies to E09 project runs.
[ADR 0018](0018-isolated-quality-verifier.md) still governs fixture checks.

## Context

ADR 0018 keeps approved assertions in a different container from the
candidate. A repository's own typecheck and test suite cannot be split that way.
They need Git, installed dependencies and the candidate in one place.

## Decision

`dh repo prepare` builds an image from the committed dependency manifests
with the frozen lockfile. Package scripts and pnpm hooks are disabled. This
build is the only step with network access, and it contains no candidate code.
A digest over the manifests, Dockerfile and runner identifies the image.
A run stops if the image for its base is missing.

Each check runs in a new container without network access. It has a
read-only system, an unprivileged user, no capabilities and no host mounts.
The limits are 3 GiB of memory, four CPUs and 512 processes. Only two
memory-backed folders are writable, and they disappear with the container.
The check receives no host environment variables.

A check is an approved `pnpm` or `node` command. A project can have eight
checks of up to 10 minutes each, and 25 minutes in total. Exit code 0 passes.
Timeouts and memory kills are reported separately from failures. The harness
keeps up to 16 KiB of redacted output from the start and end, and gives
up to 12 KiB of it to the repair attempt.

## Weaker guarantee

The candidate runs in the same process space as its tests. A
candidate can change unprotected tests, or make a test runner exit
with code 0. A passing project check is therefore weaker evidence than a
passing fixture check. These controls remain:

- Put tests and configuration that must not change in `protectedPaths`.
- Read the diff before using the branch.
- Let CI run on the pull request. Suites that need Docker or Temporal run only there, because a check never gets access to Docker.

## Limits

The image supports pnpm repositories with an exact `packageManager` version
on Node 24.24.0 and `linux/arm64`. Git comes from the Debian repository at
build time and its version is not pinned. Evidence records the image ID.
