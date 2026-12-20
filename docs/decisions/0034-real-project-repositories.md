# ADR 0034 · Run on a real repository through a private clone

Implemented and awaiting review. Adds E09 beside the fixture delivery of
[ADR 0012](0012-pull-request-reconciliation.md) and extends
[ADR 0016](0016-reported-feature-workflow.md).

## Context

E05–E08 accept only marked disposable repositories with up to 32 small
files under `src/`. The next feature of this harness cannot be built that way.

## Decision

`dh repo prepare` copies the exact base commit into a bare clone at
`$DH_HOME/repositories/<repository ID>.git`. The harness reads the
registered repository and never writes to it. Only the fetch into the clone
may use Git's local file transport. The clone uses the source's object
format, SHA-1 or SHA-256, and also accepts shallow repositories.

A `projects` entry in the trusted policy names the repository, the paths an
agent may change, additional protected paths and the required checks. The
plan preview shows all of them, and the approval binds them.

These paths are always protected, whatever the policy says:

- every directory whose name starts with a dot, such as `.github`
- `AGENTS.md`, `CLAUDE.md`, `CODEOWNERS`, `.gitattributes`, `.gitmodules` and pnpm hook files
- `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml` and `.npmrc`, which define the check environment

Protected paths are compared without regard to case. The harness compares
the candidate commit with the base. It does not rely on the agent's list of
changed files. It checks the scope again before the checks, review and acceptance.

Candidate commits use the Git author configured for the registered
repository and the plan approval time. Repeating an Activity creates the
same commit.

E09 runs the E08 workflow with other Activities. After acceptance it
creates a branch in the private clone and ends as `COMPLETED`. Nothing is
pushed, opened as a PR or merged, so there is no merge approval to record.
`dh branch` prints the command that copies the branch into the user's
repository. The user decides whether to run it.

## Limits

- One work item and the `single` delivery strategy.
- At most 4,000 files, 2 MiB for each file and 24 MiB in total. Symbolic links and submodules are refused.
- An agent cannot change dependencies or add a workspace package.
- If the base branch moves during a run, the run stops and the plan needs a new revision, as in E08.
- The agent is scripted and no reviewer exists. Every review records the advisory finding `F-NO-REVIEW`. E10 replaces both.
