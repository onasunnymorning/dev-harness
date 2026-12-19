# ADR 0008 · Read-only planning context

Accepted for E04.

The harness gathers planning context by reading Git tree entries and regular text blobs at a pinned local branch commit. It limits the number and size of selected files, excludes symlinks and non-regular entries, and reads no working tree contents. Repository instructions travel in the architect prompt as untrusted reference data. Feature identity, revision, base SHA, and mandatory approvals are supplied by the harness.

The CLI interviews the local user for missing draft fields. The provider-neutral architect accepts this draft and the context and returns structured content. For E04, a scripted loopback provider echoes the interview through the pinned OpenCode binary. The architect has an empty disposable workspace and a separate configuration that denies tools. The host parses its output as a draft and applies the full plan schema and trusted policy before publication. This proves the interface and read-only boundary with deterministic data.

The planner reads trusted policy only from the harness home or built-in defaults. The plan preview shows its required checks for review. Running those checks is the responsibility of the later quality gate runner.
