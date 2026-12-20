# ADR 0014 — Approved model routing

Status: Accepted for E07

The harness resolves each `CodingAgent` role and logical alias against trusted
model policy. The policy is included in the E04 approval digest. It declares
ordered provider and model routes, capability requirements, request limits,
price ceilings, and the exact cloud routes authorized per registered repository.
The plan preview displays the resolved routes and repository authorization.
The Activity checks the current approval, policy, work item, and Git base before
model execution. Provider routing and inference stay in the Activity.

The OpenCode container retains its E03 network, mount, identity, and resource
restrictions. OpenCode sends its native provider requests to a loopback relay
inside the container. A bounded stdio protocol carries model frames to the host.
The host validates the method, path, model, text and function-tool payloads, and
context limits. The host applies output caps and attaches credentials to the
two loopback mock transports. The host selects the destination and credentials.
Provider redirect responses stop the attempt.

Ollama uses its OpenAI-compatible chat endpoint. The host checks loopback,
cloud-disabled status, the installed model digest, and the model's declared
context and tool capabilities. The dedicated live fixture also sets
`OLLAMA_NO_CLOUD=1`. Native OpenAI and Anthropic request and response formats
run end to end against HTTP doubles. Live cloud configuration remains open.
The existing E03–E06 workflows retain their offline fixtures.

Each fallback requires an explicit ordered route and an approved fallback
policy. Fallback is eligible when the configured endpoint is unavailable
before dispatch, when the local model cannot be verified, or when the first
mock cloud request receives a definitive rate-limit rejection. Cloud routes
also require their own repository authorization. Approval, policy, budget,
scope, and uncertain provider outcomes stop the attempt for review.
