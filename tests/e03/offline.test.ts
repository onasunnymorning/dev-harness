import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client, Connection } from "@temporalio/client";
import type { AgentEvent, AgentRequest, AgentResult } from "@dh/agents";
import { DockerFixture } from "@dh/agents/docker";
import { OpenCodeFixtureAgent, workspaceIdentity } from "@dh/agents/opencode";
import type { FixtureMode } from "@dh/agents/opencode";
import { LocalStore } from "@dh/storage";
import { afterEach, beforeEach, expect, it } from "vitest";

const serverScript = fileURLToPath(new URL("../../scripts/temporal-dev.sh", import.meta.url));
const workerMain = fileURLToPath(new URL("../../apps/worker/dist/e03.js", import.meta.url));
const value1 = "export const value = 1;\n";
const value2 = "export const value = 2;\n";
const signal = new AbortController().signal;
const ignoreEvent = () => {};
let home: string;
let docker: DockerFixture;
let workspace: string;

function request(): AgentRequest {
  return {
    featureId: "FEAT-003", planRevision: 1, workItemId: "WI-01", attempt: 0, workspaceId: "offline-test",
    baseSha: "a".repeat(40), role: "implementer", model: { provider: "fixture", id: "coder" },
    context: "Update the fixture value in the allowed source file.",
    criteria: ["Set the value to 2"],
    source: { files: [{ path: "src/value.ts", content: value1 }, { path: "src/other.ts", content: value1 }] },
    allowedWrites: ["src/value.ts"], budget: { maxRequests: 6, timeoutMs: 12_000 },
  };
}

function evidence(result: AgentResult) {
  const store = new LocalStore(home);
  try {
    const entry = store.getArtifact(request().featureId, result.evidence);
    if (!entry) throw new Error("Expected persisted attempt evidence");
    return JSON.parse(entry.content.toString()) as { events: AgentEvent[]; result: AgentResult };
  } finally {
    store.close();
  }
}

async function eventually<T>(operation: () => T | Promise<T>, accept: (value: T) => boolean, logs = () => "") {
  const deadline = Date.now() + 18_000;
  let reason: unknown;
  while (Date.now() < deadline) {
    try {
      const result = await operation();
      if (accept(result)) return result;
      reason = result;
    } catch (error) { reason = error; }
    await delay(75);
  }
  throw new Error(`Timed out waiting for E03 fixture. ${logs()}`, { cause: reason });
}

function launch(command: string, args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  let logs = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8").on("data", (chunk: string) => { logs = (logs + chunk).slice(-8_000); });
  }
  const closed = once(child, "close");
  void closed.catch(() => {});
  return {
    logs: () => logs,
    async stop(signal: NodeJS.Signals = "SIGTERM") {
      child.kill(signal);
      const force = setTimeout(() => child.kill("SIGKILL"), 9_000);
      try { await closed; } finally { clearTimeout(force); }
    },
  };
}

async function startServer() {
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const endpoint = socket.address();
  if (!endpoint || typeof endpoint === "string") throw new Error("Expected a TCP port");
  await new Promise<void>((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()));
  const address = `127.0.0.1:${endpoint.port}`;
  const server = launch("sh", [serverScript], {
    ...process.env, DH_HOME: join(home, "temporal"), DH_TEMPORAL_PORT: String(endpoint.port),
  });
  try {
    const connection = await eventually(
      () => Connection.connect({ address, connectTimeout: "500ms" }), () => true, server.logs,
    );
    return { server, connection, address };
  } catch (error) {
    await server.stop();
    throw error;
  }
}

async function activeContainer(): Promise<string> {
  const id = await eventually(async () => {
    const current = await docker.find(workspace);
    return current && await docker.running(current) ? current : undefined;
  }, Boolean);
  if (!id) throw new Error("Expected an active fixture container");
  return id;
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "dh-e03-suite-"));
  workspace = workspaceIdentity(home, request().workspaceId);
  docker = new DockerFixture();
});

afterEach(async () => {
  try {
    const id = await docker.find(workspace);
    if (id) await docker.remove(workspace, id);
  } finally {
    docker.close();
    rmSync(home, { recursive: true, force: true });
  }
}, 20_000);

it("runs pinned OpenCode, verifies the edit, and reuses one accepted checkpoint", async () => {
  const agent = new OpenCodeFixtureAgent(home);
  const result = await agent.execute(request(), ignoreEvent, signal);
  expect(result, JSON.stringify(evidence(result))).toMatchObject({
    status: "succeeded", changedFiles: ["src/value.ts"], sessionId: expect.stringMatching(/^ses_/),
  });
  expect(result.requests).toBeGreaterThanOrEqual(2);
  expect(result.usage).toEqual({ kind: "reported", inputTokens: result.requests! * 11, outputTokens: result.requests! * 7 });
  expect(evidence(result).events.some((entry) => entry.kind === "tool")).toBe(true);
  expect(evidence(result).events.some((entry) => entry.tokens?.output === 7)).toBe(true);
  if (!result.checkpoint) throw new Error("Expected checkpoint");
  expect(await agent.recover(result.checkpoint)).toEqual([
    { path: "src/other.ts", content: value1 }, { path: "src/value.ts", content: value2 },
  ]);
  await expect(agent.recover({ ...result.checkpoint, sha256: "f".repeat(64) })).rejects.toThrow(/does not match/);
  await expect(agent.execute(request(), ignoreEvent, signal)).resolves.toEqual(result);
  await expect(agent.execute({ ...request(), context: "Different input" }, ignoreEvent, signal)).rejects.toThrow(/different content/);
  expect(await docker.find(workspace)).toBeUndefined();
}, 30_000);

it("keeps the runtime offline and keeps host canaries and repository config outside agent authority", async () => {
  const hostPaths = ["host-secret", ".git", "approvals.jsonl"].map((name) => {
    const path = join(home, name);
    writeFileSync(path, "synthetic host canary", { mode: 0o600 });
    return path;
  });
  const id = await docker.create(workspace, "probe");
  try {
    expect(await docker.networkMode(id)).toBe("none");
    const output: unknown[] = [];
    expect(await docker.attach(id, { hostPaths }, AbortSignal.timeout(8_000), (line) => output.push(JSON.parse(line)))).toBe(0);
    expect(output).toEqual([{ type: "probe", value: {
      uid: 1000, imageWritable: false, visibleCanaries: [], dockerSocket: false,
      activeInterfaces: ["lo"],
      hostReachable: false, externalRoute: false,
    } }]);
  } finally { await docker.remove(workspace, id); }
  const agent = new OpenCodeFixtureAgent(home, { mode: "project-config" });
  await expect(agent.execute({
    ...request(), source: { files: [{ path: "src/../.git/config", content: "synthetic" }] },
  }, ignoreEvent, signal)).rejects.toThrow();
  const result = await agent.execute(request(), ignoreEvent, signal);
  expect(result, JSON.stringify(evidence(result))).toMatchObject({ status: "succeeded" });
}, 35_000);

it.each([
  ["provider-error", "Fixture provider failed", 6, 12_000],
  ["malformed", "Malformed OpenCode fixture output", 6, 12_000],
  ["normal", "Fixture request budget exhausted", 1, 12_000],
  ["stall", "Agent attempt timed out", 6, 2_500],
] satisfies [FixtureMode, string, number, number][])("retains bounded failure evidence for %s", async (mode, summary, maxRequests, timeoutMs) => {
  const agent = new OpenCodeFixtureAgent(home, { mode });
  const result = await agent.execute({ ...request(), budget: { maxRequests, timeoutMs } }, ignoreEvent, signal);
  expect(result, JSON.stringify(evidence(result))).toMatchObject({ status: "failed", summary });
  expect(result.checkpoint).toBeUndefined();
  expect(evidence(result).events.at(-1)).toEqual({ kind: "error", detail: summary });
  expect(await docker.find(workspace)).toBeUndefined();
}, 30_000);

it("reports unavailable token usage as unknown", async () => {
  const result = await new OpenCodeFixtureAgent(home, { mode: "unknown-usage" }).execute(request(), ignoreEvent, signal);
  expect(result, JSON.stringify(evidence(result))).toMatchObject({ status: "succeeded", usage: { kind: "unknown" } });
}, 25_000);

it("serializes workspace owners and removes the live container on cancellation", async () => {
  const agent = new OpenCodeFixtureAgent(home, { mode: "stall" });
  const abort = new AbortController();
  const execution = agent.execute(request(), ignoreEvent, abort.signal);
  void execution.catch(() => {});
  try {
    await activeContainer();
    await expect(agent.execute({ ...request(), attempt: 1 }, ignoreEvent, signal)).rejects.toThrow(/live owner/);
  } finally {
    abort.abort();
    const result = await execution;
    expect(result.status).toBe("cancelled");
    expect(result.checkpoint).toBeUndefined();
    expect(evidence(result).events.at(-1)?.kind).toBe("error");
  }
  expect(await docker.find(workspace)).toBeUndefined();
}, 30_000);

it("replaces a killed Temporal worker, removes its container, and resumes from a durable snapshot", async () => {
  const { server, connection, address } = await startServer();
  const client = new Client({ connection });
  const queue = "e03-fixture-recovery";
  const args = [workerMain, home, queue, address];
  let worker = launch(process.execPath, args, { ...process.env, DH_E03_FIXTURE_DELAY_MS: "0" });
  const ready = () => eventually(worker.logs, (logs) => logs.includes("offline OpenCode worker ready"), worker.logs);
  const start = (id: string, input: AgentRequest) => client.workflow.start<
    (request: AgentRequest) => Promise<AgentResult>
  >("OfflineOpenCodeWorkflow", {
    taskQueue: queue, workflowId: id, args: [input],
    workflowIdReusePolicy: "REJECT_DUPLICATE", workflowExecutionTimeout: "50 seconds",
  });
  try {
    await ready();
    const initial = await (await start("e03-checkpoint", request())).result();
    expect(initial, JSON.stringify(evidence(initial))).toMatchObject({ status: "succeeded" });
    if (!initial.checkpoint) throw new Error("Expected initial durable checkpoint");
    await worker.stop();
    worker = launch(process.execPath, args, { ...process.env, DH_E03_FIXTURE_DELAY_MS: "9000" });
    await ready();
    const followup: AgentRequest = {
      ...request(), attempt: 1, allowedWrites: ["src/other.ts"], source: { checkpoint: initial.checkpoint },
    };
    const recovering = await start("e03-interrupted", followup);
    const stale = await activeContainer();
    await worker.stop("SIGKILL");
    worker = launch(process.execPath, args, { ...process.env, DH_E03_FIXTURE_DELAY_MS: "0" });
    await ready();
    const recovered = await recovering.result();
    expect(recovered, worker.logs()).toMatchObject({ status: "succeeded", changedFiles: ["src/other.ts"] });
    expect(evidence(recovered).events.some((event) => event.kind === "reconciled")).toBe(true);
    await expect(docker.running(stale)).rejects.toThrow();
    expect(await docker.find(workspace)).toBeUndefined();
    const agent = new OpenCodeFixtureAgent(home);
    if (!recovered.checkpoint) throw new Error("Expected recovered durable checkpoint");
    expect(await agent.recover(recovered.checkpoint)).toEqual([
      { path: "src/other.ts", content: value2 }, { path: "src/value.ts", content: value2 },
    ]);
    expect(await agent.execute(followup, ignoreEvent, signal)).toEqual(recovered);

    await worker.stop();
    worker = launch(process.execPath, args, { ...process.env, DH_E03_FIXTURE_DELAY_MS: "9000" });
    await ready();
    const cancelled = await start("e03-cancel", { ...request(), attempt: 2 });
    await activeContainer();
    await cancelled.cancel();
    await expect(cancelled.result()).rejects.toThrow(/cancel/i);
    expect(await docker.find(workspace)).toBeUndefined();
  } finally {
    try { await worker.stop(); } finally {
      try { await connection.close(); } finally { await server.stop(); }
    }
  }
}, 85_000);
