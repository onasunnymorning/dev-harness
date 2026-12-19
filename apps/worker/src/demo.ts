import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client, Connection } from "@temporalio/client";
import { approveMerge, approvePlan, featureStatus, featureWorkflowId, resolveFeatureBlock } from "@dh/orchestration";
import type { FeatureInput, FeatureResult } from "@dh/orchestration";
import { createFixture, fixturePlan } from "@dh/orchestration/fixture";

const port = process.env.DH_TEMPORAL_PORT ?? "7233";
if (!/^[0-9]+$/.test(port)) throw new Error("DH_TEMPORAL_PORT must be numeric");
const address = `127.0.0.1:${port}`;
const connection = await Connection.connect({ address, connectTimeout: "3 seconds" });
const directory = mkdtempSync(join(tmpdir(), "dh-e02-demo-"));
const fixture = createFixture(join(directory, "fixture"));
const taskQueue = `e02-demo-${fixture.repositoryId.slice(0, 16)}`;
const featureId = `FEAT-${BigInt(`0x${fixture.repositoryId.slice(0, 24)}`)}`;
const plan = fixturePlan(fixture, featureId);
const input = createInterface({ input: process.stdin, output: process.stdout });
const worker = spawn(process.execPath, [
  fileURLToPath(new URL("./main.js", import.meta.url)), fixture.root, taskQueue, address,
], { stdio: "inherit" });
const workerClosed = once(worker, "close");
void workerClosed.catch(() => {});

try {
  const client = new Client({ connection });
  const handle = await client.workflow.start<(args: FeatureInput) => Promise<FeatureResult>>("FeatureWorkflow", {
    args: [{ plan }], workflowId: featureWorkflowId(plan.featureId, plan.revision),
    taskQueue, workflowIdReusePolicy: "REJECT_DUPLICATE",
  });

  const actor = userInfo().username;

  async function at(phase: "AWAITING_PLAN_APPROVAL" | "AWAITING_MERGE_APPROVAL" | "COMPLETED") {
    const activeLimit = phase === "AWAITING_MERGE_APPROVAL" ? plan.budget.maxActiveMinutes * 60_000 : 0;
    const deadline = Date.now() + activeLimit + 60_000;
    while (Date.now() < deadline) {
      if (worker.exitCode !== null) throw new Error("The fixture worker exited");
      const status = await connection.withDeadline(deadline, () => handle.query(featureStatus));
      if (status.phase === "BLOCKED") {
        if (!status.binding || !status.report) throw new Error("Missing blocked decision evidence");
        console.log(JSON.stringify(status, null, 2));
        let choice = "";
        while (choice !== "replan" && choice !== "cancel") {
          choice = (await input.question("Type replan to require a new approved revision or cancel to stop: ")).trim();
        }
        await handle.executeUpdate(resolveFeatureBlock, {
          args: [{ ...status.binding, report: status.report, choice, actor }],
        });
        return;
      }
      if (status.phase === phase) return status;
      if ((await handle.describe()).status.name !== "RUNNING") return;
      await delay(150);
    }
    throw new Error(`Timed out waiting for ${phase}`);
  }

  async function confirm(question: string) {
    const response = await input.question(question + " Type approve to continue: ");
    if (response.trim() !== "approve") {
      await handle.cancel();
      try { await handle.result(); } catch { /* Cancellation is recorded by the workflow. */ }
      throw new Error("Demo cancelled");
    }
  }

  async function review() {
    const pending = await at("AWAITING_PLAN_APPROVAL");
    if (!pending) return;
    const { binding } = pending;
    if (!binding) throw new Error("No pending plan binding");
    console.log(JSON.stringify({ plan, binding }, null, 2));
    await confirm("Approve this plan revision?");
    await handle.executeUpdate(approvePlan, {
      args: [{ ...binding, schemaVersion: 1, kind: "plan", actor, approvedAt: new Date().toISOString() }],
    });
    const reviewed = await at("AWAITING_MERGE_APPROVAL");
    if (!reviewed) return;
    const { evidence } = reviewed;
    if (!evidence) throw new Error("No pending integration evidence");
    console.log(JSON.stringify(evidence, null, 2));
    await confirm("Approve simulated completion for this evidence?");
    await handle.executeUpdate(approveMerge, {
      args: [{ ...binding, ...evidence, schemaVersion: 1, kind: "merge", actor, approvedAt: new Date().toISOString() }],
    });
    await at("COMPLETED");
  }
  console.log(`Fixture and evidence directory: ${fixture.root}`);
  await review();
  const result = await handle.result();
  console.log(JSON.stringify(result, null, 2));
  if (result.phase !== "COMPLETED") process.exitCode = 1;
} finally {
  input.close();
  worker.kill("SIGTERM");
  const stop = setTimeout(() => worker.kill("SIGKILL"), 9_000);
  try {
    await workerClosed;
  } finally {
    clearTimeout(stop);
    await connection.close();
  }
}
