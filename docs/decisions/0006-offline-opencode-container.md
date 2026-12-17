# ADR 0006 · Offline OpenCode runtime

Accepted for E03.

Use the provider-neutral `CodingAgent` interface from a Temporal Activity. The E03 adapter invokes the pinned OpenCode 2.5.1 Linux ARM64 CLI in standalone mode with container private home, configuration, and session state. The image build pins the Node base digest and verifies the OpenCode tarball hash. The image and provider fixture are an integration proof for the Mac's Docker Desktop Linux ARM64 runtime.

Docker runs the CLI as an unprivileged user with a read-only image, dropped capabilities, process, CPU, and memory limits, and a bounded temporary filesystem. It supplies neither external networking nor host mounts. The harness opens the local Docker socket from its trusted process and uses a private Docker CLI configuration. OpenCode reaches the scripted model provider over container loopback. Its policy allows the fixture's source operations, denies shell and external tools, and skips repository configuration discovery.

The harness transfers bounded text snapshots and fixture context over stdin. The runner checks file types and paths before emitting a snapshot. The harness independently validates its paths, compares it to the input, and checks the expected fixture edit before accepting a checkpoint. Raw CLI output is bounded and used only for normalization. The container has no Docker log persistence.

This boundary was scoped to synthetic source and an offline provider. Live model configuration and source transfer remain separate decisions. The E02 mock workflow continues as a regression fixture.
