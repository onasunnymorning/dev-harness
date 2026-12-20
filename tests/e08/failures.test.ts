import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { userInfo } from "node:os";
import { fileURLToPath } from "node:url";
import { NativeConnection, Worker } from "@temporalio/worker";
import type { AgentRequest, AgentResult, CodingAgent } from "@dh/agents";
import { branchFor } from "@dh/delivery";
import { decisionUpdate, executionId, executionQuery } from "@dh/reporting";
import type { ExecutionStatus } from "@dh/reporting";
import { listReports } from "@dh/reporting/local";
import { LocalStore } from "@dh/storage";
import { expect, it, vi } from "vitest";
import { executionActivities } from "../../apps/worker/dist/e08-activities.js";
import { fixture, temporal, until } from "./fixture.js";

const workflowsPath = fileURLToPath(new URL("../../apps/worker/dist/e08-workflow.js", import.meta.url));
const taskQueue = "e08-exception-fixture";
const options = ["replan", "cancel"];
const unknownReason = "Could not verify implementation. Any recorded checkpoint or operation receipt is retained.";
type TestFixture = Awaited<ReturnType<typeof fixture>>;
type TestAgent = Pick<CodingAgent, "execute" | "recover">;

type Activities = ReturnType<typeof executionActivities>;
type Overrides = Record<string, (...args: never[]) => Promise<unknown>>;
type StartWorker = (agent: TestAgent, overrides?: Overrides | ((real: Activities) => Overrides)) => Promise<void>;

async function scenario(run: (test: TestFixture, runtime: Awaited<ReturnType<typeof temporal>>, worker: StartWorker, stopWorker: () => Promise<void>) => Promise<void>, settings?: Parameters<typeof fixture>[0]) {
  const test = await fixture(settings);
  try {
    const runtime = await temporal();
    try {
      const connection = await NativeConnection.connect({ address: runtime.address });
      let running: { worker: Worker; done: Promise<void> } | undefined;
      const stopWorker = async () => {
        if (!running) return;
        const { worker, done } = running;
        running = undefined;
        if (worker.getState() === "RUNNING") worker.shutdown();
        await done;
      };
      const worker: StartWorker = async (agent, overrides) => {
        const activities = executionActivities(test.home, test.git, test.api.origin, {
          ollamaOrigin: "http://127.0.0.1:11447", agent,
        });
        const worker = await Worker.create({ connection, taskQueue, workflowsPath, activities: { ...activities, ...(typeof overrides === "function" ? overrides(activities) : overrides) } });
        const done = worker.run();
        void done.catch(() => {});
        running = { worker, done };
      };
      try { await run(test, runtime, worker, stopWorker); }
      finally { try { await stopWorker(); } finally { await connection.close(); } }
    } finally { await runtime.close(); }
  } finally { await test.close(); }
}

function modelResult(test: TestFixture, summary: string, status: AgentResult["status"] = "failed"): AgentResult {
  const evidence = "synthetic-model-routing.json";
  const result: AgentResult = { status, summary, evidence, changedFiles: [], usage: { kind: "unknown" } };
  if (status === "succeeded") {
    result.changedFiles = ["src/summary.mjs"];
    result.checkpoint = { featureId: test.binding.featureId, artifact: "synthetic-checkpoint.json", sha256: "a".repeat(64) };
  }
  test.store.putArtifact(test.binding.featureId, evidence, Buffer.from(JSON.stringify({ result })));
  return result;
}

function validCandidate(test: TestFixture): TestAgent {
  return {
    async execute() { return modelResult(test, "Synthetic checkpoint returned", "succeeded"); },
    async recover() {
      return test.git.snapshot(test.git.baseSha).map((file) => file.path !== "src/summary.mjs" ? file : {
        ...file, content: file.content.replace("const { level } = JSON.parse(line);",
          "let level; try { ({ level } = JSON.parse(line)); } catch { continue; }"),
      });
    },
  };
}

async function approveMerge(test: TestFixture, runtime: Awaited<ReturnType<typeof temporal>>, handle: Awaited<ReturnType<typeof runtime.start>>) {
  const pending = await until(() => handle.query<ExecutionStatus>(executionQuery), (value) => value.phase === "AWAITING_MERGE_APPROVAL");
  test.api.setChecks(pending.delivery!.pull.number);
  await runtime.cli(test, "merge", "approve", test.binding.featureId, pending.delivery!.evidenceHash);
  return pending.delivery!;
}

it.each(["cancelled", "failed"] as const)("reports a merge that landed before its activity was %s as completed", async (interruption) => {
  await scenario(async (test, runtime, worker) => {
    const { api, binding, git, store } = test;
    await worker(validCandidate(test), interruption === "failed" ? (real) => ({
      async finish(...args: Parameters<Activities["finish"]>) {
        await real.finish(...args);
        throw new Error("Synthetic loss of the merge response");
      },
    }) : {});
    if (interruption === "cancelled") api.behavior.mergeFault = "hold-after";
    const handle = await runtime.start(binding, taskQueue);
    const delivery = await approveMerge(test, runtime, handle);
    if (interruption === "cancelled") {
      await until(() => api.records.at(-1)?.receipt, Boolean);
      await handle.cancel();
    }
    expect(await handle.result()).toMatchObject({ phase: "COMPLETED" });
    expect(git.branch("main")).toBe(delivery.integrationSha);
    expect(listReports(store, binding.featureId, binding.revision).at(-1)?.report)
      .toMatchObject({ phase: "COMPLETED", mergedSha: delivery.integrationSha, deliveryOutcome: { artifact: "e06-v1-completion.json" } });
    expect(api.behavior.mergeCalls).toBe(1);
    await Worker.runReplayHistory({ workflowsPath }, await handle.fetchHistory(), executionId(binding));
  });
}, 60_000);

it("warns when a cancelled merge has no confirmed outcome", async () => {
  await scenario(async (test, runtime, worker) => {
    const { api, binding, git } = test;
    await worker(validCandidate(test), (real) => ({
      async finish(...args: Parameters<Activities["finish"]>) {
        await real.finish(...args);
        throw new Error("Synthetic loss of the merge response");
      },
    }));
    api.behavior.mergeFault = "drop-before";
    const handle = await runtime.start(binding, taskQueue);
    await approveMerge(test, runtime, handle);
    const blocked = await until(() => handle.query<ExecutionStatus>(executionQuery), (value) => value.phase === "BLOCKED");
    expect(blocked).toMatchObject({ options, reason: expect.stringMatching(/Could not verify simulated merge.*outcome is unconfirmed/) });
    expect(git.branch("main")).toBe(git.baseSha);
    await handle.cancel();
    expect(await handle.result()).toMatchObject({ phase: "CANCELLED", reason: expect.stringContaining("outcome is unconfirmed") });
  });
}, 60_000);

it("recovers from a storage error while loading the approved plan", async () => {
  await scenario(async (test, runtime, worker) => {
    await worker({
      async execute() { return modelResult(test, "Synthetic model failure"); },
      async recover() { throw new Error("Expected no candidate recovery"); },
    });
    const busy = Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5 });
    const spy = vi.spyOn(LocalStore.prototype, "getPublishedPlan").mockImplementationOnce(() => { throw busy; });
    try {
      const handle = await runtime.start(test.binding, taskQueue);
      const blocked = await until(() => handle.query<ExecutionStatus>(executionQuery), (value) => value.phase === "BLOCKED");
      expect(blocked.reason).toBe("Synthetic model failure");
      await handle.cancel();
      await handle.result();
    } finally { spy.mockRestore(); }
  });
}, 35_000);

it("stops following the log of a workflow that failed without a final report", async () => {
  await scenario(async (test, runtime, worker) => {
    await worker(validCandidate(test));
    const handle = await runtime.start(test.binding, taskQueue);
    await expect(handle.result()).rejects.toMatchObject({ cause: { cause: { message: expect.stringMatching(/protected files/) } } });
    await expect(runtime.cli(test, "logs", test.binding.featureId, "--follow"))
      .rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("ended as FAILED without a final report") });
  }, { protectedCheck: true });
}, 35_000);

it("tells the repair attempt what failed even when the approved plan is long", async () => {
  await scenario(async (test, runtime, worker) => {
    const requests: AgentRequest[] = [];
    const candidate = validCandidate(test);
    await worker({ ...candidate, async execute(request) {
      requests.push(request);
      return modelResult(test, "Synthetic checkpoint returned", "succeeded");
    } });
    const handle = await runtime.start(test.binding, taskQueue);
    await until(() => handle.query<ExecutionStatus>(executionQuery), (value) => value.phase === "BLOCKED");
    expect(requests).toHaveLength(2);
    expect(requests[0]!.context).not.toContain("previous attempt");
    expect(requests[1]!.context).toContain("Required check integration: failed");
    expect(requests[1]!.context).toContain("Only the designated implementation file may change");
    for (const { context } of requests) expect(context.length).toBeLessThanOrEqual(4_096);
    await handle.cancel();
    await handle.result();
  }, { badCheck: true, repair: 1, scope: ["x".repeat(5_000)] });
}, 45_000);

it("publishes one decision after three transient PR lookups and retains accepted work", async () => {
  await scenario(async (test, runtime, worker) => {
    const { api, binding, store } = test;
    api.faults.list.push(503, 503, 503);
    await worker(validCandidate(test));
    const handle = await runtime.start(binding, taskQueue);
    const reports = () => listReports(store, binding.featureId, binding.revision);
    await until(() => api.reads.list, (count) => count === 2);
    expect(reports().at(-1)?.report.phase).toBe("DELIVERING");
    expect(store.listArtifacts(binding.featureId, "e06-v1-blocked")).toEqual([]);
    const blocked = await until(() => handle.query<ExecutionStatus>(executionQuery), (value) => value.phase === "BLOCKED");
    expect(blocked).toMatchObject({ options, reason: /Delivery stopped after 3 attempts.*PR lookup.*503/ });
    expect(api.reads.list).toBe(3);
    expect(api.behavior.createCalls).toBe(0);
    const decisions = reports().filter(({ report }) => report.notification?.kind === "decision");
    expect(decisions).toHaveLength(1);
    const report = decisions[0]!.report;
    expect(report.acceptance).toBeDefined();
    expect(report.proposals).toHaveLength(1);
    expect(report.activeMs).toBeGreaterThanOrEqual(3000);
    expect(store.listArtifacts(binding.featureId, "e06-v1-blocked")).toHaveLength(1);
    const failure = store.getArtifact(binding.featureId, report.deliveryOutcome!.artifact)!;
    expect(JSON.parse(failure.content.toString())).toMatchObject({
      reason: blocked.reason, retained: { checkpoints: [report.acceptance], checks: [{ status: "passed" }] },
    });
    expect(failure.content.toString()).not.toContain("canary");
    await handle.cancel();
    await expect(handle.result()).resolves.toMatchObject({ phase: "CANCELLED" });
  });
}, 55_000);

it("fails the workflow if a delivery block cannot be persisted", async () => {
  await scenario(async (test, runtime, worker) => {
    const { api, binding, store } = test;
    api.faults.list.push(403);
    const put = LocalStore.prototype.putArtifact;
    const spy = vi.spyOn(LocalStore.prototype, "putArtifact").mockImplementation(function (this: LocalStore, id, name, data) {
      if (name === "e06-v1-blocked-delivery.json") throw new Error("private storage canary");
      return put.call(this, id, name, data);
    });
    try {
      await worker(validCandidate(test));
      const handle = await runtime.start(binding, taskQueue);
      await expect(handle.result()).rejects.toMatchObject({
        cause: { cause: { type: "DeliveryEvidenceFailure", message: "Could not persist delivery failure evidence" } },
      });
      expect(api.reads.list).toBe(1);
      expect(listReports(store, binding.featureId, binding.revision).at(-1)?.report.phase).toBe("DELIVERING");
      expect(store.listArtifacts(binding.featureId, "e06-v1-blocked")).toEqual([]);
    } finally { spy.mockRestore(); }
  });
}, 45_000);

it("charges transient delivery backoff to the active budget and cancels the pending retry", async () => {
  await scenario(async (test, runtime, worker) => {
    let calls = 0;
    const ref = { artifact: "synthetic.json", sha256: "a".repeat(64) };
    // Isolate the workflow timer from the duration of model calls and Docker checks.
    await worker(validCandidate(test), {
      async load() { return { run: { activeMs: 1800, maxRepairCycles: 0, itemId: "WI-01" }, planApproval: ref }; },
      async propose() { return { sha: test.git.baseSha }; },
      async checks() { return []; },
      async review() { return { unresolved: [] }; },
      async accept() { return ref; },
      async report() { return ref; },
      async deliver() { calls++; throw new Error("Temporary read failure"); },
    });
    const handle = await runtime.start(test.binding, taskQueue);
    const blocked = await until(() => handle.query<ExecutionStatus>(executionQuery), (value) => value.phase === "BLOCKED");
    expect(blocked).toMatchObject({ reason: "Active time budget exhausted", options });
    expect(calls).toBe(2);
    await handle.cancel();
    await expect(handle.result()).resolves.toMatchObject({ phase: "CANCELLED" });
  });
}, 30_000);

it.each(["protected file", "unexpected base"] as const)("halts after one activity attempt on a checkpoint with a %s", async (fault) => {
  await scenario(async (test, runtime, worker, stopWorker) => {
    let calls = 0;
    const { git, binding } = test;
    const agent: TestAgent = {
      async execute() { calls++; return modelResult(test, "Synthetic checkpoint returned", "succeeded"); },
      async recover() {
        return git.snapshot(git.baseSha).map((file) => ({
          ...file,
          content: file.path === (fault === "protected file" ? "src/check.mjs" : "src/summary.mjs")
            ? file.content + "\n// Synthetic fixture change\n" : file.content,
        }));
      },
    };
    if (fault === "unexpected base") {
      const checkpoint = git.checkpoint.bind(git);
      const wrongParent = checkpoint(undefined, git.snapshot(git.baseSha), "Synthetic unrelated base");
      git.checkpoint = (_parent, files, message) => checkpoint(wrongParent, files, message);
    }
    await worker(agent);
    const handle = await runtime.start(binding, taskQueue);
    const read = () => handle.query<ExecutionStatus>(executionQuery);
    const blocked = await until(read, (value) => value.phase === "BLOCKED");
    const reason = fault === "protected file" ? "The candidate changed or omitted a protected file."
      : "The candidate has an unexpected base commit.";
    expect(blocked).toMatchObject({ reason, options });
    expect(calls).toBe(1);
    expect(git.branch(branchFor(binding, "wi-01"))).toBeUndefined();
    expect(git.branch("main")).toBe(git.baseSha);
    expect(test.api.behavior.createCalls).toBe(0);
    const decision = { binding, evidence: blocked.report!, choice: "cancel", actor: userInfo().username };
    for (const invalid of [{ ...decision, choice: "retry" }, { ...decision, evidence: { ...decision.evidence, sha256: "f".repeat(64) } }]) {
      await expect(handle.executeUpdate(decisionUpdate, { args: [invalid] })).rejects.toThrow();
    }

    if (fault === "protected file") {
      await stopWorker();
      await worker(agent);
      expect(await until(read, (value) => value.phase === "BLOCKED")).toEqual(blocked);
      const status = JSON.parse((await runtime.cli(test, "status", binding.featureId)).stdout);
      expect(status).toMatchObject({ reason, inbox: [{ kind: "decision", evidence: blocked.report }] });
      expect(status.inbox).toHaveLength(1);
      const report = JSON.parse((await runtime.cli(test, "report", binding.featureId, "--format", "json")).stdout);
      expect(report).toMatchObject({ ref: blocked.report, report: { reason, options } });
      expect(listReports(test.store, binding.featureId, binding.revision).at(-1)?.report)
        .toMatchObject({ stage: "implementation", reason, attempts: [], options });
    }
    const otherActor = decision.actor === "alice" ? "bob" : "alice";
    for (const choice of options) {
      await expect(handle.executeUpdate(decisionUpdate, { args: [{ ...decision, choice, actor: otherActor }] }))
        .rejects.toMatchObject({ cause: { message: expect.stringContaining("plan approver") } });
    }
    expect(await read()).toEqual(blocked);
    expect(listReports(test.store, binding.featureId, binding.revision).at(-1)?.report.decisions).toEqual([]);
    await handle.executeUpdate(decisionUpdate, { args: [decision] });
    expect(await handle.result()).toMatchObject({ phase: "CANCELLED", reason });
    expect(calls).toBe(1);
    if (fault === "protected file") await Worker.runReplayHistory({ workflowsPath }, await handle.fetchHistory(), executionId(binding));
  });
}, 45_000);

it.each(["policy", "base"] as const)("reports when the approved %s changes during execution", async (changed) => {
  await scenario(async (test, runtime, worker) => {
    let calls = 0;
    const { binding, git } = test;
    await worker({
      async execute() {
        calls++;
        if (changed === "policy") {
          const path = join(test.home, "config", "planning-policy.json");
          const policy = JSON.parse(readFileSync(path, "utf8"));
          policy.limits.maxActiveMinutes++;
          writeFileSync(path, JSON.stringify(policy));
        } else {
          const next = git.checkpoint(git.baseSha, [{ path: "src/other.mjs", content: "export const value = 1;\n" }], "Synthetic new base");
          execFileSync("git", ["-C", git.root, "update-ref", "refs/heads/main", next, git.baseSha], { timeout: 4000 });
        }
        return modelResult(test, "Synthetic model call stopped");
      },
      async recover() { throw new Error("Expected no candidate recovery"); },
    });
    const handle = await runtime.start(binding, taskQueue);
    const blocked = await until(() => handle.query<ExecutionStatus>(executionQuery), (value) => value.phase === "BLOCKED");
    const reason = changed === "policy" ? "The trusted policy changed since approval." : "The repository base changed since approval.";
    expect(blocked).toMatchObject({ reason, options });
    const approval = test.store.getArtifact(binding.featureId, `plan-v${binding.revision}-approval.json`)!.artifact;
    expect(listReports(test.store, binding.featureId, binding.revision).at(-1)?.report).toMatchObject({
      reason, planApproval: { artifact: approval.name, sha256: approval.sha256 },
    });
    await runtime.cli(test, "decision", binding.featureId, "replan", blocked.report!.sha256);
    expect(await handle.result()).toMatchObject({ phase: "BLOCKED", reason: "A newly approved plan is required. " + reason });
    expect(calls).toBe(1);
    expect(test.api.behavior.createCalls).toBe(0);
  });
}, 35_000);

it.each(["transient", "persistent"] as const)("uses the existing activity retry policy for an unknown %s failure", async (fault) => {
  await scenario(async (test, runtime, worker) => {
    let calls = 0;
    const canary = "SYNTHETIC_ACTIVITY_ERROR_CREDENTIAL";
    const recovered = "The second activity attempt completed. GITHUB_TOKEN=[redacted]";
    await worker({
      async execute() {
        if (++calls === 1 || fault === "persistent") throw new Error(`password=${canary}`);
        const result = modelResult(test, "Synthetic model response");
        return { ...result, summary: `The second activity attempt completed. GITHUB_TOKEN=${canary}` };
      },
      async recover() { throw new Error("Expected no candidate recovery"); },
    });
    const { binding } = test;
    const handle = await runtime.start(binding, taskQueue);
    const blocked = await until(() => handle.query<ExecutionStatus>(executionQuery), (value) => value.phase === "BLOCKED");
    const reason = fault === "transient" ? recovered : unknownReason;
    expect(blocked).toMatchObject({ reason, options });
    expect(calls).toBe(fault === "transient" ? 2 : 3);
    for (const [command, ...args] of [["status"], ["report", "--format", "json"], ["logs"]] as const) {
      const { stdout } = await runtime.cli(test, command, binding.featureId, ...args);
      expect(stdout).toContain(reason);
      expect(stdout).not.toContain(canary);
    }
    await runtime.cli(test, "decision", binding.featureId, "cancel", blocked.report!.sha256);
    expect(await handle.result()).toMatchObject({ phase: "CANCELLED", reason });
    if (fault === "transient") {
      const latest = listReports(test.store, binding.featureId, binding.revision).at(-1)!;
      const proposal = test.store.getArtifact(binding.featureId, latest.report.proposals[0]!.evidence!.artifact)!;
      expect(JSON.parse(proposal.content.toString()).problem).toBe(recovered);
      expect(proposal.content.toString()).not.toContain(canary);
      await Worker.runReplayHistory({ workflowsPath }, await handle.fetchHistory(), executionId(binding));
    }
    expect(test.api.behavior.createCalls).toBe(0);
  });
}, 35_000);
