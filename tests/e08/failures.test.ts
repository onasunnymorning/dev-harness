import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { NativeConnection, Worker } from "@temporalio/worker";
import type { AgentResult, CodingAgent } from "@dh/agents";
import { branchFor } from "@dh/delivery";
import { decisionUpdate, executionId, executionQuery } from "@dh/reporting";
import type { ExecutionStatus } from "@dh/reporting";
import { listReports } from "@dh/reporting/local";
import { expect, it } from "vitest";
import { executionActivities } from "../../apps/worker/dist/e08-activities.js";
import { fixture, temporal, until } from "./fixture.js";

const workflowsPath = fileURLToPath(new URL("../../apps/worker/dist/e08-workflow.js", import.meta.url));
const taskQueue = "e08-exception-fixture";
const options = ["replan", "cancel"];
const unknownReason = "Could not verify implementation. Any recorded checkpoint or operation receipt is retained.";
type TestFixture = Awaited<ReturnType<typeof fixture>>;
type TestAgent = Pick<CodingAgent, "execute" | "recover">;

async function scenario(run: (test: TestFixture, runtime: Awaited<ReturnType<typeof temporal>>, worker: (agent: TestAgent) => Promise<void>, stopWorker: () => Promise<void>) => Promise<void>) {
  const test = await fixture();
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
      const worker = async (agent: TestAgent) => {
        const activities = executionActivities(test.home, test.git, test.api.origin, {
          ollamaOrigin: "http://127.0.0.1:11447", agent,
        });
        const worker = await Worker.create({ connection, taskQueue, workflowsPath, activities });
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
    const decision = { binding, evidence: blocked.report!, choice: "cancel", actor: "test" };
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
