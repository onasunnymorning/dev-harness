import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client, Connection } from "@temporalio/client";
import { Worker } from "@temporalio/worker";
import {
  approveMerge, approvePlan, featureStatus, featureWorkflowId, pause, resume, workItemPaused,
} from "@dh/orchestration";
import type { FeatureInput, FeatureResult, FeatureStatus, MergeApproval, PlanApproval } from "@dh/orchestration";
import {
  baseRef, createCandidate, createFixture, fixturePlan, integrationRef, readRef,
} from "@dh/orchestration/fixture";
import { LocalStore } from "@dh/storage";
import type { WorkItemWorkflow } from "@dh/orchestration/workflows";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";

type Feature = (args: FeatureInput) => Promise<FeatureResult>;
const approvedAt = "2026-12-16T12:00:00Z";
const serverScript = fileURLToPath(new URL("../../scripts/temporal-dev.sh", import.meta.url));
const workerMain = fileURLToPath(new URL("../../apps/worker/dist/main.js", import.meta.url));
const demoMain = fileURLToPath(new URL("../../apps/worker/dist/demo.js", import.meta.url));
const workflowsPath = fileURLToPath(import.meta.resolve("@dh/orchestration/workflows"));

function launch(command: string, args: string[], env: NodeJS.ProcessEnv, interactive = false) {
  const child = spawn(command, args, { env, stdio: [interactive ? "pipe" : "ignore", "pipe", "pipe"] });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream?.setEncoding("utf8").on("data", (chunk: string) => {
      output = (output + chunk).slice(-24_000);
    });
  }
  const stopped = once(child, "close");
  void stopped.catch(() => {});
  return {
    output: () => output,
    exited: () => child.exitCode !== null || child.signalCode !== null,
    write: (input: string) => child.stdin?.write(input),
    stopped,
    async stop(signal: NodeJS.Signals = "SIGTERM") {
      child.kill(signal);
      const timer = setTimeout(() => child.kill("SIGKILL"), 9_000);
      try { await stopped; } finally { clearTimeout(timer); }
    },
  };
}

async function eventually<T>(sample: () => Promise<T> | T, accept: (value: T) => boolean, diagnostics = () => "") {
  const deadline = Date.now() + 18_000;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await sample();
      if (accept(value)) return value;
      last = value;
    } catch (error) {
      last = error;
    }
    await delay(80);
  }
  throw new Error(`Timed out. Last observation: ${JSON.stringify(last, Object.getOwnPropertyNames(last ?? {}))}\n${diagnostics()}`,
    { cause: last });
}

let testRoot: string;
let address: string;
let port: number;
let server: ReturnType<typeof launch> | undefined;
let connection: Connection | undefined;
let worker: ReturnType<typeof launch> | undefined;
let fixture: ReturnType<typeof createFixture>;
let plan: ReturnType<typeof fixturePlan>;
let taskQueue: string;
let sequence = 0;

async function startServer() {
  server = launch("sh", [serverScript], {
    ...process.env, DH_HOME: join(testRoot, "server"), DH_TEMPORAL_PORT: String(port),
  });
  connection = await eventually(
    () => Connection.connect({ address, connectTimeout: "600ms" }), () => true, () => server?.output() ?? "",
  );
}

async function stopServer() {
  await connection?.close();
  connection = undefined;
  await server?.stop();
  server = undefined;
}

async function startWorker(options: NodeJS.ProcessEnv = {}) {
  worker = launch(process.execPath, [workerMain, fixture.root, taskQueue, address], { ...process.env, ...options });
  await eventually(worker.output, (output) => output.includes("fixture worker ready"), worker.output);
  return worker;
}

function sdk(): Client {
  if (!connection) throw new Error("Expected Temporal connection");
  return new Client({ connection });
}

async function status(phase: FeatureStatus["phase"], handle = sdk().workflow.getHandle(workflowId())) {
  return eventually(
    () => sdk().connection.withDeadline(Date.now() + 1_500, () => handle.query(featureStatus)),
    (current) => current.phase === phase, () => worker?.output() ?? "",
  );
}

const workflowId = () => featureWorkflowId(plan.featureId, plan.revision);
const branch = () => integrationRef({ featureId: plan.featureId, planRevision: plan.revision });

function start() {
  return sdk().workflow.start<Feature>("FeatureWorkflow", {
    args: [{ plan }], workflowId: workflowId(), taskQueue, workflowIdReusePolicy: "REJECT_DUPLICATE",
    workflowExecutionTimeout: "3 minutes",
  });
}

function approval(current: FeatureStatus): PlanApproval {
  if (!current.binding) throw new Error("Expected approval binding");
  return { ...current.binding, schemaVersion: 1, kind: "plan", actor: "fixture owner", approvedAt };
}

function merge(current: FeatureStatus): MergeApproval {
  if (!current.evidence) throw new Error("Expected integration evidence");
  return { ...approval(current), ...current.evidence, kind: "merge" };
}

function artifact(name: string): string | undefined {
  const store = new LocalStore(join(fixture.root, "harness"));
  try {
    return store.getArtifact(plan.featureId, `v${plan.revision}-${name}`)?.content.toString();
  } finally {
    store.close();
  }
}

beforeAll(async () => {
  testRoot = mkdtempSync(join(tmpdir(), "dh-e02-test-"));
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const bound = listener.address();
  if (!bound || typeof bound === "string") throw new Error("Expected a TCP port");
  port = bound.port;
  address = `127.0.0.1:${port}`;
  await new Promise<void>((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
  await startServer();
}, 24_000);

beforeEach(() => {
  sequence++;
  fixture = createFixture(join(testRoot, `fixture-${sequence}`));
  plan = fixturePlan(fixture, `FEAT-${String(sequence).padStart(3, "0")}`);
  taskQueue = `e02-test-${sequence}`;
});

afterEach(async () => {
  // Clean up a run if an assertion failed before it reached a terminal state.
  if (connection && worker && !worker.exited()) {
    const handle = sdk().workflow.getHandle(workflowId());
    try {
      await connection.withDeadline(Date.now() + 2_000, async () => {
        if ((await handle.describe()).status.name === "RUNNING") {
          await handle.cancel();
          await handle.result();
        }
      });
    } catch { /* The worker and server are fixture processes and are stopped below. */ }
  }
  await worker?.stop();
  worker = undefined;
}, 14_000);

afterAll(async () => {
  try { await stopServer(); } finally { rmSync(testRoot, { recursive: true, force: true }); }
}, 14_000);

it("blocks both gates, reconciles a killed worker, and replays history after server restart", async () => {
  const firstWorker = await startWorker({ DH_E02_HOLD_AFTER_PUBLISH: "1" });
  const first = await start();
  const pending = await status("AWAITING_PLAN_APPROVAL", first);
  const valid = approval(pending);
  await expect(first.executeUpdate(approveMerge, { args: [{
    ...valid, kind: "merge", baseSha: fixture.baseSha,
    integrationSha: fixture.baseSha, evidenceHash: "a".repeat(64),
  }] })).rejects.toMatchObject({ cause: { message: expect.stringContaining("Merge approval does not match") } });
  for (const invalid of [
    { ...valid, planHash: "a".repeat(64) },
    { ...valid, planRevision: valid.planRevision + 1 },
    { ...valid, featureId: "FEAT-999" },
  ]) {
    await expect(first.executeUpdate(approvePlan, { args: [invalid] }))
      .rejects.toMatchObject({ cause: { message: expect.stringContaining("Plan approval does not match") } });
  }
  expect(readRef(fixture, branch())).toBeUndefined();
  expect(firstWorker.output()).not.toContain("fixture mock started");
  await first.executeUpdate(approvePlan, { args: [valid] });

  await eventually(firstWorker.output, (output) => output.includes("fixture checkpoint published"), firstWorker.output);
  const published = readRef(fixture, branch());
  expect(published).toMatch(/^[a-f0-9]{40}$/);
  expect(artifact("wi-01-accepted.json")).toBeUndefined();
  await firstWorker.stop("SIGKILL");
  await startWorker();
  const reviewed = await status("AWAITING_MERGE_APPROVAL");
  expect(reviewed.items.map(({ id, checks }) => [id, checks.map((check) => check.passed)])).toEqual([
    ["WI-01", [false, true]], ["WI-02", [false, true]],
  ]);
  expect(reviewed.items[0]?.sha).toBe(published);
  expect(JSON.parse(artifact("wi-01-accepted.json") ?? "")).toEqual({ sha: published, parentSha: fixture.baseSha });
  const head = reviewed.evidence?.integrationSha ?? "";
  expect(execFileSync("git", ["--git-dir", join(fixture.root, "fixture.git"), "rev-list", `${fixture.baseSha}..${head}`],
    { encoding: "utf8" }).trim().split("\n")).toEqual([head, published]);
  expect(artifact("simulated-completion.json")).toBeUndefined();
  const report = artifact("report.md");
  expect(report).toContain("Failed");
  await worker?.stop();
  await stopServer();
  await startServer();
  const restartedWorker = await startWorker();
  const recovered = sdk().workflow.getHandle(workflowId());
  expect((await recovered.describe()).runId).toBe(first.firstExecutionRunId);
  expect(await status("AWAITING_MERGE_APPROVAL", recovered)).toEqual(reviewed);
  expect(artifact("report.md")).toBe(report);
  expect(restartedWorker.output()).not.toContain("fixture mock started");

  const approved = merge(reviewed);
  for (const mismatch of [
    { ...approved, integrationSha: fixture.baseSha },
    { ...approved, baseSha: head },
    { ...approved, evidenceHash: "b".repeat(64) },
  ]) {
    await expect(recovered.executeUpdate(approveMerge, { args: [mismatch] }))
      .rejects.toMatchObject({ cause: { message: expect.stringContaining("Merge approval does not match") } });
  }
  await recovered.executeUpdate(approveMerge, { args: [approved] });
  await expect(recovered.result()).resolves.toMatchObject({ phase: "COMPLETED", evidence: reviewed.evidence });
  expect(JSON.parse(artifact("simulated-completion.json") ?? "")).toEqual({ simulated: true, approval: approved });
  expect(readRef(fixture, baseRef)).toBe(fixture.baseSha);
  await Worker.runReplayHistory({ workflowsPath }, await recovered.fetchHistory(), workflowId());
  const child = sdk().workflow.getHandle(`${workflowId()}/WI-01`);
  await Worker.runReplayHistory({ workflowsPath }, await child.fetchHistory(), child.workflowId);
}, 80_000);

it("pauses at an Activity boundary, resumes, and cancels the running mock subprocess", async () => {
  const childProcess = await startWorker({ DH_E02_MOCK_DELAY_MS: "3500" });
  const handle = await start();
  await handle.executeUpdate(approvePlan, { args: [approval(await status("AWAITING_PLAN_APPROVAL", handle))] });
  const pids = () => Array.from(childProcess.output().matchAll(/fixture mock started pid=(\d+)/g), (match) => Number(match[1]));
  await eventually(pids, (current) => current.length === 1, childProcess.output);
  await handle.signal(pause);
  const item = sdk().workflow.getHandle(`${workflowId()}/WI-01`);
  await eventually(() => item.query(workItemPaused), Boolean, childProcess.output);
  expect(artifact("wi-01-try-0-check.json")).toBeUndefined();
  expect((await status("PAUSED", handle)).pauseRequested).toBe(true);
  await handle.signal(resume);
  const activePids = await eventually(pids, (current) => current.length === 2, childProcess.output);
  const pid = activePids[1];
  if (!pid) throw new Error("Expected a live repair subprocess");
  expect(() => process.kill(pid, 0)).not.toThrow();
  await handle.cancel();
  await expect(handle.result()).rejects.toThrow(/cancel/i);
  expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
  expect(JSON.parse(artifact("cancelled.json") ?? "")).toMatchObject({ phase: "CANCELLED" });
  expect(JSON.parse(artifact("wi-01-try-0-check.json") ?? "")).toMatchObject({ passed: false });
  expect(readRef(fixture, branch())).toBeUndefined();
}, 45_000);

it("blocks on exhausted repair budget and retains every attempted check", async () => {
  await startWorker({ DH_E02_ALWAYS_FAIL: "1" });
  const handle = await start();
  await handle.executeUpdate(approvePlan, { args: [approval(await status("AWAITING_PLAN_APPROVAL", handle))] });
  const result = await handle.result();
  expect(result).toMatchObject({
    phase: "BLOCKED", reason: "Repair budget exhausted",
    failedItem: { id: "WI-01", checks: [{ passed: false }, { passed: false }] },
  });
  expect(artifact("wi-01-try-2-check.json")).toBeUndefined();
  expect(artifact("blocked.json")).toBeDefined();
  expect(readRef(fixture, branch())).toBeUndefined();
}, 35_000);

it("blocks simulated completion when the fixture base moves after review", async () => {
  await startWorker();
  const handle = await start();
  await handle.executeUpdate(approvePlan, { args: [approval(await status("AWAITING_PLAN_APPROVAL", handle))] });
  const reviewed = await status("AWAITING_MERGE_APPROVAL", handle);
  const changed = createCandidate(fixture, fixture.baseSha, "WI-90", "base changed\n", "fixture base advance");
  execFileSync("git", [
    "--git-dir", join(fixture.root, "fixture.git"), "update-ref", baseRef, changed, fixture.baseSha,
  ]);
  await handle.executeUpdate(approveMerge, { args: [merge(reviewed)] });
  await expect(handle.result()).resolves.toMatchObject({ phase: "BLOCKED", reason: /changed after review/ });
  expect(artifact("simulated-completion.json")).toBeUndefined();
}, 35_000);

it("stops a mock Activity when its active time budget expires", async () => {
  const running = await startWorker({ DH_E02_MOCK_DELAY_MS: "6500" });
  const child = await sdk().workflow.start<typeof WorkItemWorkflow>("WorkItemWorkflow", {
    args: [{
      featureId: plan.featureId, planRevision: 1, planHash: "a".repeat(64),
      baseSha: fixture.baseSha, parentSha: fixture.baseSha, itemId: "WI-01",
      activeMs: 1_500, maxRepairCycles: 1,
    }],
    workflowId: `${workflowId()}/WI-01`, taskQueue,
  });
  const output = await eventually(running.output, (logs) => logs.includes("fixture mock started"), running.output);
  const pid = Number(/fixture mock started pid=(\d+)/.exec(output)?.[1]);
  expect(pid).toBeGreaterThan(0);
  await expect(child.result()).rejects.toMatchObject({ cause: { message: "Active time budget exhausted" } });
  expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
  expect(readRef(fixture, branch())).toBeUndefined();
}, 30_000);

it("runs the SDK demo through both interactive approval prompts", async () => {
  const demo = launch(process.execPath, [demoMain], {
    ...process.env, TMPDIR: testRoot, DH_TEMPORAL_PORT: String(port),
  }, true);
  try {
    await eventually(demo.output, (output) => output.includes("Approve this plan revision?"), demo.output);
    demo.write("approve\n");
    await eventually(demo.output, (output) => output.includes("Approve simulated completion"), demo.output);
    demo.write("approve\n");
    const [code] = await demo.stopped;
    expect(code, demo.output()).toBe(0);
    expect(demo.output()).toContain('"phase": "COMPLETED"');
  } finally {
    await demo.stop();
  }
}, 45_000);
