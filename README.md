# Developer Harness

E01 provides the workspace, contracts, local storage, repository registration, and a persistent Temporal development server. E02 adds a durable fixture workflow with two approval gates. E03 adds a provider-neutral agent contract and an offline OpenCode fixture. E04 adds the interactive planning and approval commands. E05 adds deterministic checks, independent review, and bounded repair for an approved fixture plan. E06 adds Git delivery against a mock GitHub API. E07 adds approved model routing, cloud provider mocks, and live local Ollama. E08 connects these stages in one reported execution with a local inbox and an active-time budget. E09 runs the same workflow on a real pnpm repository, with a scripted agent, and ends with a local branch. See [PLAN.md](PLAN.md) for the MVP specification and [the ADRs](docs/decisions/) for implementation decisions.

## Set up the checkout

Use Node **24.24.0** (see [.node-version](.node-version)), pnpm **10.30.3**, Git, and the Temporal CLI **1.7.0**. For a checkout local Node installation on Apple Silicon, extract the [official darwin-arm64 archive](https://nodejs.org/dist/v24.24.0/) into `.tools/` after verifying it against that release's `SHASUMS256.txt`, then add it to your shell's path.

```sh
export PATH="$PWD/.tools/node-v24.24.0-darwin-arm64/bin:$PATH"
node --version
pnpm --version
pnpm install --frozen-lockfile
pnpm build
```

## Local approval identity and trust boundary

Run the CLI, worker and local Temporal server under one trusted operating
system account. The harness uses the account's username for plan approval.
Merge approvals and decisions to retry, replan or cancel must match that
plan approver exactly, including case. Supported names use 1–100 ASCII
letters, digits or the characters `@`, `.`, `_` and `-`.

The workflow checks submissions even when a client contacts Temporal
directly. A rejected submission leaves the pending gate open. To continue,
use the approving account and the current evidence. If that identity cannot
be verified, preserve the old records and start a fresh plan revision under
the intended account.

**A username alone cannot authenticate a caller.** A process with access to
Temporal can claim the same name. Keep the server on loopback, restrict
access to the machine, worker, queues and harness data, and keep agents
away from Temporal, credentials and approval storage. Use this setup only
where local users and processes with that access are trusted. Multi-user
authorization is outside the MVP. See [ADR 0028](docs/decisions/0028-local-approval-identity.md).

## Register a local repository

```sh
pnpm dh --help
pnpm dh repo register /path/to/a/git/worktree
pnpm dh repo list
```

Registration reads the Git working tree root and returns a local ID. Registering a subdirectory or symlink to the same root returns the existing record. A separate linked worktree has its own registration.

## Run Temporal and the checks

In a terminal, run `pnpm temporal:dev`. It binds to `127.0.0.1:7233` and keeps its database at `~/.developer-harness/data/temporal.sqlite`. Set `DH_TEMPORAL_PORT` to use another port. Stop and restart the command with the same data directory to keep its history.

The CLI and server use `~/.developer-harness` by default. Set `DH_HOME` to an absolute path in a trusted directory to use separate local data. Application metadata is in `data/metadata.sqlite`. Artifact blobs are in `artifacts/blobs/`.

```sh
pnpm typecheck
pnpm test
pnpm test:temporal
pnpm test:e02
```

The first two checks need no listener. Both Temporal suites launch their own loopback server in disposable directories. The E01 smoke test checks persistence of a pending execution. The E02 suite uses real workers to exercise approval gates, repair, cancellation, worker failure, server restart, and replay.

### GitHub Actions

The [CI workflow](.github/workflows/ci.yml) runs typechecking and all E01–E09
suites for pull requests into `main` and after updates to `main`. Its
`Harness tests` check uses a GitHub-hosted Linux ARM64 runner, the offline
OpenCode image, and a cloud-disabled loopback Ollama server. The hosted live
suites use a digest-pinned Qwen3.5 2B fixture selected by
`DH_TEST_OLLAMA_FIXTURE=cpu` to fit the runner's CPU budget. The tests use
disposable repositories and mock GitHub and cloud model endpoints.

To make CI a merge gate, protect `main` with a pull request requirement and
select `Harness tests` as a required status check after its first run. See
[GitHub's branch protection documentation](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches).

## Run the E02 demo

Start `pnpm temporal:dev` in one terminal. In a second terminal, run:

```sh
pnpm build
pnpm e02:demo
```

The demo prints a temporary fixture directory and the plan binding. Type `approve` at the first prompt to start the work. The mock deliberately fails its first check for each work item, then repairs it. At the second prompt, review the integration SHA, base SHA, and evidence hash. Type `approve` to record simulated completion. Other input at either approval prompt cancels the run.

To exercise a blocked decision, keep the local Temporal server running and start a fresh demo with the mock configured to fail every check.

```sh
DH_E02_ALWAYS_FAIL=1 pnpm e02:demo
```

Approve the plan. After the repair limit is reached, the demo displays the reason, attempted checks, and the name and SHA-256 hash of the exception report. The workflow stays live in `BLOCKED` until you decide. The same prompt appears when active time runs out or the reviewed base or integration head moves.

- Type `replan` to close this execution as `REPLAN_REQUIRED`. Continuing the feature requires a new plan revision and fresh approval.
- Type `cancel` to end this execution as `CANCELLED` and keep the checkpoints.

Both choices end the demo with exit code 1 because simulated delivery did not complete. The demo checks the [local approval identity](#local-approval-identity-and-trust-boundary) at both approval gates and when resolving a block. The report (`v1-blocked.json`) and the timestamped decision in `v1-replan_required.json` or `v1-cancelled.json` are separate immutable artifacts. An unexpected failure after bounded retries fails the Temporal execution.

Evidence remains under `harness/` inside the printed fixture directory. The demo uses a new bare Git repository and a dedicated task queue for each run. The worker accepts only an E02 fixture and a loopback Temporal address.

## Verify the E03 offline fixture

On Apple Silicon, start Docker Desktop with its local Unix socket available. Build the image once, then run the E03 tests:

```sh
pnpm e03:image
pnpm test:e03
```

The image build downloads the pinned Node base and verified OpenCode package. Test execution uses the built image without pulling. The tests launch disposable containers with external networking disabled and start a temporary Temporal server for the worker recovery scenario. The provider accepts requests over container loopback and returns scripted responses. It uses no model credentials or paid inference.

The worker for this fixture is `pnpm e03:worker <harness-home> <task-queue> [127.0.0.1:port]`. Its test workflow takes synthetic source files or the reference to a prior fixture checkpoint. Checkpoints and normalized events are kept in the harness home passed to the worker. The E02 demo continues to use its deterministic mock.

## Draft and approve a plan

Build the Docker image above to enable the read-only architect fixture. The examples use the registration ID and feature ID returned by the preceding commands.

```sh
pnpm build
pnpm dh repo register /path/to/repo
pnpm dh feature new "Add a fixture feature" --repo <repository-id>
pnpm dh plan generate FEAT-001 --base main
pnpm dh plan show FEAT-001
pnpm dh plan approve FEAT-001
```

The interview accepts semicolon-separated lists. Use `--answers <file>` on `plan generate` to prefill draft fields from a JSON object. Missing fields are prompted. The offline provider returns the structured interview as a scripted draft through the real OpenCode CLI. The harness validates it and publishes canonical YAML and a derived Markdown preview. A live architect model is outside this fixture.

Context comes from committed Git objects at the selected local base SHA. The planner includes small existing `README.md`, `AGENTS.md`, and `docs/architecture.md` files and accepts extra paths via `--context <paths...>`. Each text file is capped at 4 KiB with a combined cap of 16 KiB. The architect receives this text as untrusted context with an empty workspace.

`plan approve` displays the preview and asks for the word `approve`. You can explicitly approve a previously reviewed plan with `--revision <n> --hash <sha256>`. The command records the local actor and verifies that the revision, base, and trusted policy are current. Approval records intent for the execution gate. A plan can have up to 16 work items and 32 acceptance criteria. A criterion's ID and description can have up to 512 characters together. To inspect approval history as JSON Lines, run `pnpm dh plan show FEAT-001 --format approvals`.

The optional trusted policy is `$DH_HOME/config/planning-policy.json` (under `~/.developer-harness` by default). It defines approved budget ceilings, delivery modes, and required checks. The harness snapshots it with the plan revision. Repository content cannot supply or override this file. An example that requires a fixture check:

```json
{
  "schemaVersion": 1,
  "limits": { "maxActiveMinutes": 240, "maxModelSpendUsdCents": 2000, "maxRepairCycles": 3 },
  "allowedStrategies": ["single", "stacked", "parallel"],
  "requireAtomicForMultiple": true,
  "requiredChecks": [{ "id": "fixture", "command": "pnpm test" }]
}
```

Run `pnpm test:e04` to verify the interactive CLI, read-only repository context, validation, approval, migration, and transactional publication.

## Verify the E05 quality and review loop

Rebuild the offline image, then run the E05 suite:

```sh
pnpm e03:image
pnpm test:e05
```

The suite creates and approves a disposable single-work-item plan, then runs the separate Temporal quality worker. The offline implementer proposes a failing candidate. One repair passes the required check, and a second resolves a blocking finding from the read-only OpenCode reviewer. The accepted Git SHA is tied to the check results, review, and evidence for every criterion. A separate run exercises escalation after the approved repair limit.

A check intended for execution must include an explicit definition within its trusted policy entry:

```json
{
  "id": "fixture-value",
  "command": "node src/check.mjs",
  "execution": {
    "argv": ["node", "src/check.mjs"],
    "timeoutMs": 2000,
    "criteria": ["AC-01", "AC-02"]
  }
}
```

The E05 fixture runner loads the check entry point from the approved base under `src/`. Add any verifier helpers to `execution.protectedPaths`. The harness checks that every one of these files matches the candidate and supplies only those files to the verifier. The candidate container also receives the unchanged helpers, but not the entry point, so do not put expected answers in a helper. The original `command` string stays available for display in E04 plans.

A verifier exports a default check function that receives `args`, `read`, `run`, `call`, and `log`. `read(path)` returns candidate source as text or `null`. `run(path, stdin)` executes a candidate `.mjs` script in a separate offline container. `call(path, exportName, args)` reads an exported value or invokes an exported function there. Both return the exit code and bounded stdout and stderr. A nonzero exit code does not fail the check by itself. The verifier asserts on those results and throws on failure. See [ADR 0018](docs/decisions/0018-isolated-quality-verifier.md) and [ADR 0033](docs/decisions/0033-check-execution-limits.md) for the trust boundary, limits and evidence rules.

Previously recorded checks remain available as history. If a pending execution has results from the earlier runner, generate and approve a fresh plan revision to produce new check evidence before approving integration. The suite uses scripted provider responses, a disposable local Git repository, and a separate acceptance ref.

## Verify E06 Git and PR delivery

Build the offline image if needed, then run:

```sh
pnpm e03:image
pnpm test:e06
```

The suite starts its own disposable Temporal server and a loopback GitHub API double. It seeds reviewed checkpoint artifacts in the E05 format, approves the E04 delivery plan, and runs actual required checks on the integrated Git revision inside offline Docker. The tests exercise a single PR, a stack whose children target their immediate parent, and independent parallel component PRs. A multiple-parent stack item or a parallel item with dependencies is rejected before publication.

Delivery looks for existing PRs by source branch across all states. If a stacked PR now targets a different branch, delivery stops and reports the expected and actual targets. Restore the approved target and revisions to reuse the PR on the next reconciliation, or approve a revised plan for a deliberate change. The harness leaves the existing PR intact. See [ADR 0027](docs/decisions/0027-pull-request-topology.md).

After integration checks pass, the harness marks the final PR ready for review and verifies its state before requesting merge approval. Component PRs stay drafts. Passing CI does not change draft status. Returning the final PR to draft blocks merge. If an older pending report recorded a draft, approve a new plan revision to generate fresh evidence. See [ADR 0026](docs/decisions/0026-pull-request-readiness.md).

The fixture worker is `pnpm e06:worker <harness-home> <fixture-directory> <mock-api-url> <task-queue> [127.0.0.1:port]`. Its adapter accepts only a loopback HTTP endpoint. The mock uses Git compare-and-set to simulate updating its protected base. The completion record distinguishes the final PR from components incorporated into it. Running the suite requires no GitHub credentials or live repository.

### Temporary delivery failures

E06 and E08 automatically retry temporary PR, CI and merge receipt read
failures and SQLite lock contention. They also rerun an integration check
that timed out or could not run. Each delivery or simulated merge
step gets **three attempts total**, including the first. The wait counts
toward E08's active-time budget. No decision is needed while a retry is
pending. A failed check, changed approval or PR target, or permission
error still stops the step immediately.

If retries run out, inspect the reason and retained evidence in the
blocked report. In E08, use `pnpm dh report FEAT-001` to see the affected
operation and available choices. Verify service availability and reconcile
any outstanding write before replanning. If the harness cannot store the
block, the workflow fails and the last durable report remains available.

Recovery looks for the result of any submitted write. An unresolved
submission prevents another PR creation, readiness change or merge.
Only a confirmed rejection before a simulated merge write can offer one
operator-authorized merge retry. See [ADR 0029](docs/decisions/0029-bounded-delivery-retries.md)
and [ADR 0021](docs/decisions/0021-confirmed-merge-retry.md).

## Verify E07 model routing

Use the E03 image and the same local Temporal prerequisites as the earlier suites.

```sh
pnpm e03:image
pnpm test:e07
```

The suite runs the same approved work item through OpenCode with native OpenAI and Anthropic loopback doubles. The host adds synthetic mock credentials to the outbound HTTP requests. The routed-worker entry point is `pnpm e07:worker <harness-home> <task-queue> [127.0.0.1:port]`. Its cloud adapters accept loopback origins in `DH_OPENAI_MOCK_ORIGIN` and `DH_ANTHROPIC_MOCK_ORIGIN` and corresponding `*_MOCK_KEY` values with a `mock-` prefix. The E02–E06 worker entry points continue to use their fixture configurations.

Add `modelRouting` to the trusted planning policy to allow routed execution. Each role has an alias and an ordered list of route IDs. Every route declares its model, tool capability, and token bounds. An Ollama route pins the model digest from `/api/tags`. A cloud route declares input and output price ceilings in microdollars per million tokens. Its ID must appear under the registered repository ID in the `cloud` authorization list.

```json
{
  "maxRequests": 8,
  "routes": [{
    "id": "local-qwen",
    "provider": "ollama",
    "model": "qwen3:4b-instruct-2507-q4_K_M",
    "digest": "0edcdef34593eac1aa2be9c7d06c432dcf81945adca5eca2f27662c18f168ba0",
    "tools": true,
    "inputLimit": 32768,
    "outputLimit": 2048
  }],
  "roles": {
    "implementer": { "alias": "code", "routes": ["local-qwen"], "fallback": false },
    "repair": { "alias": "code", "routes": ["local-qwen"], "fallback": false }
  },
  "cloud": []
}
```

The approval binds this policy. Routing evidence records the selected model, attempt outcomes, and feature totals. The ledger counts requests, active milliseconds, and cost estimates or reservations. A worker restart preserves pending reservations. An interrupted attempt runs again only if none of its calls cost money. An unresolved paid call blocks further paid dispatch pending reconciliation.

### Live Ollama verification

Use a verified project-local [Ollama 0.40.22 release](https://github.com/ollama/ollama/releases/tag/v0.40.22). In one shell, start a dedicated cloud-disabled loopback instance. The Go template enables the tool round trip for this model with the verified release.

```sh
OLLAMA_HOST=127.0.0.1:11447 OLLAMA_NO_CLOUD=1 OLLAMA_GO_TEMPLATE=1 \
  OLLAMA_CONTEXT_LENGTH=36864 OLLAMA_MODELS="$PWD/.tools/ollama-models" \
  .tools/ollama-0.40.22/ollama serve
```

`OLLAMA_CONTEXT_LENGTH` must be at least the route's `inputLimit` plus `outputLimit`. The harness checks the context of the loaded model before each call and refuses the route if it is smaller. See [ADR 0032](docs/decisions/0032-unpaid-attempt-restart.md).

In another shell, download the pinned public model to that instance and run the evaluation.

```sh
OLLAMA_HOST=127.0.0.1:11447 .tools/ollama-0.40.22/ollama pull qwen3:4b-instruct-2507-q4_K_M
DH_OLLAMA_ORIGIN=http://127.0.0.1:11447 pnpm test:e07:live
```

The test checks the pinned model digest and tool capability, requests a synthetic TypeScript edit through the isolated worker, and verifies the exact recovered file. The Ollama server also reports whether cloud features are disabled. See ADRs [0014](docs/decisions/0014-approved-model-routing.md) and [0015](docs/decisions/0015-model-call-reservations.md).

## Verify E08 reporting and hardening

Start the cloud-disabled loopback Ollama instance above with the same pinned
model, then run the end-to-end suite.

```sh
pnpm e03:image
DH_OLLAMA_ORIGIN=http://127.0.0.1:11447 pnpm test:e08
```

The suite builds a disposable JSON Lines CLI repository and approves one work
item to tolerate malformed input while preserving valid counts. Routed
OpenCode implements the change through local Ollama. The independent scripted
review runs through the read-only OpenCode fixture. The approved Node checks
test both the library and the CLI before acceptance and again on the
integration revision. A loopback GitHub mock verifies the second approval and
exercises the guarded merge on the disposable repository.

The E08 worker takes a harness home, disposable fixture directory, mock API
origin, task queue, and optional loopback Temporal address.

```sh
DH_OLLAMA_ORIGIN=http://127.0.0.1:11447 pnpm e08:worker \
  <harness-home> <fixture-directory> <mock-api-url> <task-queue> [127.0.0.1:port]
```

Set `DH_HOME` to the worker's harness home and `DH_TEMPORAL_ADDRESS` to its
Temporal address when using the CLI. Start with the exact approved planning
revision.

```sh
pnpm dh run FEAT-001 --task-queue <task-queue>
pnpm dh status FEAT-001
pnpm dh logs FEAT-001 --follow
pnpm dh report FEAT-001
pnpm dh report FEAT-001 --format json
```

`status` includes the local notification inbox. `logs --follow` shows
transitions and notifications as reports are published. It exits with an
error if the workflow failed without a final report. Reports contain exact
check and review references, criterion coverage, repair history, PR lineage,
active time, provider usage, and decisions. Supply `--revision <number>` to
read the evidence for a historical execution.

Use `pnpm dh merge approve FEAT-001 <integration-evidence-sha>` after reviewing
the pending integration. For an escalation, use
`pnpm dh decision FEAT-001 <choice> <decision-report-sha>`. The report lists
eligible choices and their consequences. Pause and resume take effect at
execution boundaries. Cancellation stops in-flight work and keeps the evidence
already recorded. If a merge had already landed, the execution ends as
completed. If its outcome is unconfirmed, the reason says so. See
[ADR 0031](docs/decisions/0031-interrupted-merge-reconciliation.md).

See ADRs [0016](docs/decisions/0016-reported-feature-workflow.md) and
[0017](docs/decisions/0017-execution-reports-and-inbox.md).

## Run on a real repository

E09 works on a private copy of a registered pnpm repository. It stops with an
accepted local branch and never pushes, opens a PR or merges. **The agent is
scripted and nothing reviews the change yet**, so use it to test the setup.

Docker must be running. Copy the base commit and build the offline check image:

```sh
pnpm dh repo prepare ~/Code/my-project --base main
```

The build downloads the dependencies in the committed lockfile. Run the command
again when the base branch moves. Each set of manifests has its own image of about
1 GB. Remove old ones with `docker image rm`. Then add the printed
repository ID to `$DH_HOME/config/planning-policy.json`:

```json
{
  "schemaVersion": 1,
  "limits": { "maxActiveMinutes": 60, "maxModelSpendUsdCents": 0, "maxRepairCycles": 3 },
  "allowedStrategies": ["single"],
  "requireAtomicForMultiple": true,
  "requiredChecks": [],
  "projects": [{
    "repository": "<repository ID>",
    "writablePaths": ["apps/**", "packages/**", "tests/**", "docs/**"],
    "protectedPaths": ["tests/unit/contracts.test.ts"],
    "checks": [
      { "id": "typecheck", "argv": ["pnpm", "typecheck"], "timeoutMs": 240000 },
      { "id": "tests", "argv": ["pnpm", "test"], "timeoutMs": 240000 }
    ]
  }]
}
```

A path is either exact or a directory followed by `/**`. CI configuration, agent
rules and dependency manifests are always protected. A check without `criteria`
covers every acceptance criterion. Checks have no network or Docker access, so
leave suites that need them to CI.

Create and approve a plan with one work item. Write the scripted change as
complete file contents, where `null` deletes a file. Each repair uses the next attempt:

```json
{ "attempts": [{ "files": { "docs/note.md": "A scripted change\n" } }] }
```

Start Temporal and the worker, then run the plan from another shell:

```sh
pnpm e09:worker "${DH_HOME:-$HOME/.developer-harness}" "$PWD/agent.json" project
```

```sh
pnpm dh run FEAT-001 --task-queue project
pnpm dh logs FEAT-001 --follow
pnpm dh report FEAT-001
pnpm dh branch FEAT-001
```

`dh branch` prints a `git fetch` command that copies the branch into your
repository. Run `pnpm test:e09` to verify E09 on a copy of this repository.
See ADRs [0034](docs/decisions/0034-real-project-repositories.md) and
[0035](docs/decisions/0035-project-check-environment.md) for the boundaries.
