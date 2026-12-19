import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client, Connection } from "@temporalio/client";
import { NativeConnection, Worker } from "@temporalio/worker";
import type { WorkerOptions } from "@temporalio/worker";
import {
  approveMerge, approvePlan, featureStatus, featureWorkflowId, pause, resolveFeatureBlock, resume, setItemPause, workItemPaused,
} from "@dh/orchestration";
import { makeActivities } from "@dh/orchestration/activities";
import type { Activities } from "@dh/orchestration/activities";
import type { FeatureDecision, FeatureInput, FeatureResult, FeatureStatus, MergeApproval, PlanApproval } from "@dh/orchestration";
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

async function eventually<T>(sample: () => Promise<T> | T, accept: (value: T) => boolean, diagnostics = () => "", timeoutMs = 18_000) {
  const deadline = Date.now() + timeoutMs;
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
  return { ...current.binding, schemaVersion: 1, kind: "plan", actor: userInfo().username, approvedAt };
}

function merge(current: FeatureStatus): MergeApproval {
  if (!current.evidence) throw new Error("Expected integration evidence");
  return { ...approval(current), ...current.evidence, kind: "merge" };
}

function decision(current: FeatureStatus, choice: FeatureDecision["choice"]): FeatureDecision {
  if (!current.binding || !current.report) throw new Error("Expected pending decision evidence");
  return { ...current.binding, report: current.report, actor: userInfo().username, choice };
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
  const other = valid.actor === "alice" ? "bob" : "alice";
  await expect(first.executeUpdate(approvePlan, { args: [{ ...valid, actor: other }] }))
    .rejects.toMatchObject({ cause: { message: expect.stringContaining("plan approver") } });
  expect(artifact("plan-approval.json")).toBeUndefined();
  expect(await first.query(featureStatus)).toEqual(pending);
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
  await expect(recovered.executeUpdate(approveMerge, { args: [{ ...approved, actor: other }] }))
    .rejects.toMatchObject({ cause: { message: expect.stringContaining("plan approver") } });
  expect(await recovered.query(featureStatus)).toEqual(reviewed);
  expect(artifact("simulated-completion.json")).toBeUndefined();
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

const heldStart = {
  workflowsPath,
  interceptors: { workflowModules: [fileURLToPath(new URL("../../packages/orchestration/test/hold-child-start.ts", import.meta.url))] },
};

async function withFixtureWorker<T>(
  activities: Activities, run: () => Promise<T>, options: Pick<WorkerOptions, "interceptors"> = {},
) {
  const native = await NativeConnection.connect({ address });
  try {
    const instance = await Worker.create({
      workflowsPath, ...options, connection: native, taskQueue, activities,
    });
    return await instance.runUntil(run);
  } finally { await native.close(); }
}

function withHeldStartWorker<T>(run: () => Promise<T>) {
  return withFixtureWorker(makeActivities(fixture, join(fixture.root, "harness")), run, heldStart);
}

async function startWithPendingChild() {
  const handle = await start();
  await handle.executeUpdate(approvePlan, { args: [approval(await status("AWAITING_PLAN_APPROVAL", handle))] });
  const item = sdk().workflow.getHandle<typeof WorkItemWorkflow>(`${workflowId()}/WI-01`);
  const history = await eventually(() => item.fetchHistory(), (value) =>
    Boolean(value.events?.some((event) => event.workflowTaskCompletedEventAttributes)));
  expect(history.events?.some((event) => event.activityTaskScheduledEventAttributes)).toBe(false);
  return { handle, item };
}

it("pauses before creating a child and starts each attempt once after resume", async () => {
  const running = await startWorker();
  const handle = await start();
  const pending = await status("AWAITING_PLAN_APPROVAL", handle);
  await handle.signal(pause);
  await handle.executeUpdate(approvePlan, { args: [approval(pending)] });
  const paused = await status("PAUSED", handle);
  expect(paused.activeItem).toBeUndefined();
  expect((await handle.fetchHistory()).events?.some((event) => event.startChildWorkflowExecutionInitiatedEventAttributes)).toBe(false);
  expect(running.output()).not.toContain("fixture mock started");
  await handle.signal(resume);
  const reviewed = await status("AWAITING_MERGE_APPROVAL", handle);
  expect(reviewed.items.map((item) => item.checks.length)).toEqual([2, 2]);
  expect(running.output().match(/fixture mock started/g)).toHaveLength(4);
  await handle.executeUpdate(approveMerge, { args: [merge(reviewed)] });
  await expect(handle.result()).resolves.toMatchObject({ phase: "COMPLETED" });
}, 35_000);

it("holds a startup pause across rapid controls, stale signals, worker restart and replay", async () => {
  const { handle, item } = await withHeldStartWorker(async () => {
    const pending = await startWithPendingChild();
    await pending.handle.signal(pause);
    await pending.handle.signal(resume);
    await pending.handle.signal(pause);
    await pending.handle.signal(pause);
    expect(await pending.handle.query(featureStatus)).toMatchObject({
      phase: "EXECUTING", activeItem: "WI-01", pauseRequested: true,
    });
    await pending.handle.signal("releaseChildStart");
    expect(await status("PAUSED", pending.handle)).toMatchObject({ activeItem: "WI-01", pauseRequested: true });
    expect(await pending.item.query(workItemPaused)).toBe(true);
    return pending;
  });
  await withHeldStartWorker(async () => {
    await item.signal(setItemPause, false, 2);
    await item.signal(setItemPause, false, 3);
    expect(await item.query(workItemPaused)).toBe(true);
    expect(await handle.query(featureStatus)).toMatchObject({ phase: "PAUSED", pauseRequested: true });
    expect((await item.fetchHistory()).events?.some((event) => event.activityTaskScheduledEventAttributes)).toBe(false);
    expect(artifact("wi-01-try-0-check.json")).toBeUndefined();
    expect(readRef(fixture, branch())).toBeUndefined();
    await handle.signal(resume);
    await handle.signal(resume);
    const reviewed = await status("AWAITING_MERGE_APPROVAL", handle);
    expect(reviewed.items.map(({ id }) => id)).toEqual(["WI-01", "WI-02"]);
    await handle.executeUpdate(approveMerge, { args: [merge(reviewed)] });
    await expect(handle.result()).resolves.toMatchObject({ phase: "COMPLETED" });
  });
  const history = await item.fetchHistory();
  const scheduled = history.events?.flatMap((event) => event.activityTaskScheduledEventAttributes?.activityType?.name ?? []);
  expect(scheduled).toEqual(["propose", "check", "propose", "check", "accept"]);
  await Worker.runReplayHistory(heldStart, await handle.fetchHistory(), workflowId());
  await Worker.runReplayHistory({ workflowsPath }, history, item.workflowId);
}, 60_000);

it("cancels a child waiting for startup permission without scheduling work", async () => {
  await withHeldStartWorker(async () => {
    const { handle, item } = await startWithPendingChild();
    await handle.cancel();
    await expect(handle.result()).rejects.toThrow(/cancel/i);
    await expect(item.result()).rejects.toThrow(/cancel/i);
    expect((await item.fetchHistory()).events?.some((event) => event.activityTaskScheduledEventAttributes)).toBe(false);
    expect(readRef(fixture, branch())).toBeUndefined();
    expect(JSON.parse(artifact("cancelled.json") ?? "")).toMatchObject({ phase: "CANCELLED" });
  });
}, 35_000);

it("excludes the startup pause from a child's active time budget", async () => {
  const running = await startWorker();
  const activeMs = 2_000;
  const item = await sdk().workflow.start<typeof WorkItemWorkflow>("WorkItemWorkflow", {
    args: [{
      featureId: plan.featureId, planRevision: 1, planHash: "a".repeat(64),
      baseSha: fixture.baseSha, parentSha: fixture.baseSha, itemId: "WI-01",
      activeMs, maxRepairCycles: 0, waitForParent: true,
    }],
    workflowId: `${workflowId()}/WI-01`, taskQueue,
  });
  await item.signal(setItemPause, true, 1);
  await eventually(() => item.query(workItemPaused), Boolean, running.output);
  await delay(activeMs + 100);
  expect(running.output()).not.toContain("fixture mock started");
  await item.signal(setItemPause, false, 2);
  const result = await item.result();
  expect(result).toMatchObject({ checks: [{ passed: false }] });
  expect(result.spentMs).toBeLessThan(activeMs);
  expect(running.output().match(/fixture mock started/g)).toHaveLength(1);
}, 30_000);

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

it("keeps repair exhaustion pending across restarts and binds one decision to the original evidence", async () => {
  const original = await startWorker({ DH_E02_ALWAYS_FAIL: "1" });
  const handle = await start();
  await handle.executeUpdate(approvePlan, { args: [approval(await status("AWAITING_PLAN_APPROVAL", handle))] });
  const blocked = await status("BLOCKED", handle);
  expect((await handle.describe()).status.name).toBe("RUNNING");
  expect(blocked).toMatchObject({
    phase: "BLOCKED", reason: "Repair budget exhausted",
    options: ["replan", "cancel"],
    failedItem: { id: "WI-01", checks: [{ passed: false }, { passed: false }] },
  });
  const report = artifact("blocked.json")!;
  expect(blocked.report).toEqual({ artifact: "v1-blocked.json", sha256: createHash("sha256").update(report).digest("hex") });
  expect(JSON.parse(report)).toMatchObject({
    run: blocked.binding, limits: plan.budget, failedItem: blocked.failedItem, options: blocked.options,
  });
  const valid = decision(blocked, "replan");
  for (const invalid of [
    { ...valid, planHash: "a".repeat(64) }, { ...valid, featureId: "FEAT-999" }, { ...valid, planRevision: 2 },
    { ...valid, actor: "another user" }, { ...valid, report: { ...valid.report, sha256: "0".repeat(64) } },
    { ...valid, report: { ...valid.report, artifact: "other.json" } },
  ]) {
    await expect(handle.executeUpdate(resolveFeatureBlock, { args: [invalid] })).rejects.toThrow();
  }
  await expect(handle.executeUpdate(resolveFeatureBlock.name, { args: [{ ...valid, choice: "retry" }] })).rejects.toThrow();
  await handle.signal(resume);
  expect(await handle.query(featureStatus)).toEqual(blocked);
  await original.stop("SIGKILL");
  await stopServer();
  await startServer();
  const restarted = await startWorker();
  const recovered = sdk().workflow.getHandle<Feature>(workflowId());
  expect((await recovered.describe()).runId).toBe(handle.firstExecutionRunId);
  expect(await status("BLOCKED", recovered)).toEqual(blocked);
  const decisions = await Promise.allSettled([
    recovered.executeUpdate(resolveFeatureBlock, { args: [valid] }),
    recovered.executeUpdate(resolveFeatureBlock, { args: [valid] }),
  ]);
  expect(decisions.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
  const result = await recovered.result();
  expect(result).toMatchObject({
    phase: "REPLAN_REQUIRED", failedItem: blocked.failedItem, decision: { ...valid, decidedAt: expect.any(String) },
  });
  expect(JSON.parse(artifact("replan_required.json")!)).toEqual(result);
  expect(artifact("blocked.json")).toBe(report);
  expect(restarted.output()).not.toContain("fixture mock started");
  expect(artifact("wi-01-try-2-check.json")).toBeUndefined();
  expect(readRef(fixture, branch())).toBeUndefined();
  await Worker.runReplayHistory({ workflowsPath }, await recovered.fetchHistory(), workflowId());
  plan.revision++;
  const revised = await start();
  const next = await status("AWAITING_PLAN_APPROVAL", revised);
  expect(next.binding?.planRevision).toBe(2);
  await expect(revised.executeUpdate(approvePlan, { args: [approval(blocked)] })).rejects.toThrow();
  await expect(revised.executeUpdate(resolveFeatureBlock, { args: [valid] })).rejects.toThrow();
  expect(artifact("plan-approval.json")).toBeUndefined();
  await revised.cancel();
  await expect(revised.result()).rejects.toThrow(/cancel/i);
}, 55_000);

it.each(["base", "head"])("blocks simulated completion when the fixture %s moves after review", async (ref) => {
  await startWorker();
  const handle = await start();
  await handle.executeUpdate(approvePlan, { args: [approval(await status("AWAITING_PLAN_APPROVAL", handle))] });
  const reviewed = await status("AWAITING_MERGE_APPROVAL", handle);
  const changed = createCandidate(fixture, fixture.baseSha, "WI-90", "base changed\n", "fixture base advance");
  const target = ref === "base" ? baseRef : branch();
  const previous = ref === "base" ? fixture.baseSha : reviewed.evidence!.integrationSha;
  execFileSync("git", ["--git-dir", join(fixture.root, "fixture.git"), "update-ref", target, changed, previous]);
  await handle.executeUpdate(approveMerge, { args: [merge(reviewed)] });
  const blocked = await status("BLOCKED", handle);
  expect(blocked).toMatchObject({ reason: /changed after review/, evidence: reviewed.evidence, items: reviewed.items });
  await expect(handle.executeUpdate(approveMerge, { args: [merge(reviewed)] })).rejects.toThrow();
  const cancel = decision(blocked, "cancel");
  await handle.executeUpdate(resolveFeatureBlock, { args: [cancel] });
  await expect(handle.result()).resolves.toMatchObject({ phase: "CANCELLED", decision: cancel, items: reviewed.items });
  expect(JSON.parse(artifact("cancelled.json")!)).toMatchObject({ decision: cancel, evidence: reviewed.evidence });
  expect(readRef(fixture, target)).toBe(changed);
  expect(artifact("simulated-completion.json")).toBeUndefined();
}, 35_000);

it("blocks the feature at its cumulative active-time limit and retains earlier checkpoints", async () => {
  plan.budget.maxActiveMinutes = 1;
  for (const id of ["WI-03", "WI-04"]) {
    plan.workItems.push({ id, title: id, dependsOn: [plan.workItems.at(-1)!.id], criteria: ["AC-02"] });
  }
  const running = await startWorker({ DH_E02_MOCK_DELAY_MS: "9000" });
  const handle = await start();
  await handle.executeUpdate(approvePlan, { args: [approval(await status("AWAITING_PLAN_APPROVAL", handle))] });
  const blocked = await eventually(() => handle.query(featureStatus), (state) => state.phase === "BLOCKED", running.output, 90_000);
  expect(blocked).toMatchObject({ reason: "Active time budget exhausted", options: ["replan", "cancel"] });
  expect(blocked.items.length).toBeGreaterThan(0);
  expect(blocked.failedItem?.id).toBe(plan.workItems[blocked.items.length]!.id);
  const head = blocked.items.at(-1)!.sha;
  expect(readRef(fixture, branch())).toBe(head);
  expect(JSON.parse(artifact("blocked.json")!)).toMatchObject({ activeMs: 60_000, items: blocked.items });
  expect((await handle.describe()).status.name).toBe("RUNNING");
  await handle.cancel();
  await expect(handle.result()).rejects.toThrow(/cancel/i);
  expect(JSON.parse(artifact("cancelled.json")!)).toMatchObject({ phase: "CANCELLED", items: blocked.items });
  expect(readRef(fixture, branch())).toBe(head);
  expect(artifact("simulated-completion.json")).toBeUndefined();
}, 110_000);

it("retries transient faults and reconciles a lost decision receipt without rewriting the block", async () => {
  const activities = makeActivities(fixture, join(fixture.root, "harness"), { alwaysFail: true });
  const { preparePlan, outcome } = activities;
  let preparations = 0;
  let receipts = 0;
  activities.preparePlan = async (input) => {
    if (++preparations === 1) throw new Error("Transient failure");
    return preparePlan(input);
  };
  activities.outcome = async (run, result) => {
    await outcome(run, result);
    if (++receipts === 1) throw new Error("Lost response after writing the decision");
  };
  await withFixtureWorker(activities, async () => {
    const handle = await start();
    await handle.executeUpdate(approvePlan, { args: [approval(await status("AWAITING_PLAN_APPROVAL", handle))] });
    const blocked = await status("BLOCKED", handle);
    const report = artifact("blocked.json");
    await handle.executeUpdate(resolveFeatureBlock, { args: [decision(blocked, "cancel")] });
    const result = await handle.result();
    expect(result.phase).toBe("CANCELLED");
    expect(preparations).toBe(2);
    expect(receipts).toBe(2);
    expect(JSON.parse(artifact("cancelled.json")!)).toEqual(result);
    expect(artifact("blocked.json")).toBe(report);
  });
}, 30_000);

it.each(["preparePlan", "propose", "reportBlock", "outcome"] as const)(
  "fails the Temporal execution after bounded retries of a persistent %s fault", async (stage) => {
    const activities = makeActivities(fixture, join(fixture.root, "harness"), { alwaysFail: true });
    let calls = 0;
    activities[stage] = async () => {
      calls++;
      // An ordinary failure with the same text as a budget stop must still fail.
      throw new Error("Active time budget exhausted");
    };
    await withFixtureWorker(activities, async () => {
      const handle = await start();
      if (stage !== "preparePlan") {
        await handle.executeUpdate(approvePlan, { args: [approval(await status("AWAITING_PLAN_APPROVAL", handle))] });
      }
      if (stage === "outcome") {
        const blocked = await status("BLOCKED", handle);
        await handle.executeUpdate(resolveFeatureBlock, { args: [decision(blocked, "replan")] });
      }
      await expect(handle.result()).rejects.toThrow();
      expect((await handle.describe()).status.name).toBe("FAILED");
      expect(calls).toBe(3);
      if (stage === "outcome") expect(artifact("blocked.json")).toBeDefined();
      else expect(artifact("blocked.json")).toBeUndefined();
      expect(artifact("replan_required.json")).toBeUndefined();
      expect(artifact("simulated-completion.json")).toBeUndefined();
      await Worker.runReplayHistory({ workflowsPath }, await handle.fetchHistory(), workflowId());
    });
  }, 35_000,
);

it("propagates an ordinary child workflow exception to the feature as a failure", async () => {
  const fault = fileURLToPath(new URL("../../packages/orchestration/test/fail-proposal-scheduling.ts", import.meta.url));
  const interceptors = { workflowModules: [fault] };
  await withFixtureWorker(makeActivities(fixture, join(fixture.root, "harness")), async () => {
    const handle = await start();
    await handle.executeUpdate(approvePlan, { args: [approval(await status("AWAITING_PLAN_APPROVAL", handle))] });
    await expect(handle.result()).rejects.toMatchObject({ cause: { cause: { type: "E02WorkflowFailure" } } });
    const child = sdk().workflow.getHandle(`${workflowId()}/WI-01`);
    expect((await child.describe()).status.name).toBe("FAILED");
    expect((await handle.describe()).status.name).toBe("FAILED");
    expect(artifact("blocked.json")).toBeUndefined();
    expect(readRef(fixture, branch())).toBeUndefined();
    await Worker.runReplayHistory({ workflowsPath, interceptors }, await child.fetchHistory(), child.workflowId);
    await Worker.runReplayHistory({ workflowsPath }, await handle.fetchHistory(), workflowId());
  }, { interceptors });
}, 30_000);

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

it("prompts for a decision in the blocked demo and reports the required replan", async () => {
  const demo = launch(process.execPath, [demoMain], {
    ...process.env, TMPDIR: testRoot, DH_TEMPORAL_PORT: String(port), DH_E02_ALWAYS_FAIL: "1",
  }, true);
  try {
    await eventually(demo.output, (output) => output.includes("Approve this plan revision?"), demo.output);
    demo.write("approve\n");
    const blocked = await eventually(demo.output, (output) => output.includes("Type replan"), demo.output);
    expect(blocked).toContain("Repair budget exhausted");
    expect(blocked).toContain("v1-blocked.json");
    demo.write("replan\n");
    const [code] = await demo.stopped;
    expect(code, demo.output()).toBe(1);
    expect(demo.output()).toContain('"phase": "REPLAN_REQUIRED"');
    expect(demo.output()).not.toContain("Approve simulated completion");
  } finally { await demo.stop(); }
}, 45_000);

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
