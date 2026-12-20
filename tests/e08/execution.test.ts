import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "@temporalio/worker";
import { DockerFixture } from "@dh/agents/docker";
import { workspaceIdentity } from "@dh/agents/opencode";
import { branchFor } from "@dh/delivery";
import type { MergeApproval } from "@dh/delivery";
import { ModelLedger } from "@dh/providers";
import {
  decisionUpdate, executionId, executionQuery, mergeUpdate, validateDecision,
} from "@dh/reporting";
import type { Decision, ExecutionStatus, Snapshot } from "@dh/reporting";
import { listReports, publishReport, renderReport } from "@dh/reporting/local";
import { expect, it } from "vitest";
import { fixture, temporal, until } from "./fixture.js";

const workflowsPath = fileURLToPath(new URL("../../apps/worker/dist/e08-workflow.js", import.meta.url));
const actor = userInfo().username;
const otherActor = actor === "alice" ? "bob" : "alice";
const zero = {
  requests: 0, modelMillis: 0, estimatedMicros: 0, reservedMicros: 0,
  inputTokens: 0, outputTokens: 0, unknownUsage: 0, unresolved: 0,
};
function originRequired() {
  if (!process.env.DH_OLLAMA_ORIGIN) throw new Error("Set DH_OLLAMA_ORIGIN to the cloud-disabled local Ollama server");
}

it("masks archived reports in CLI views and reuses their original evidence on publication retry", async () => {
  const test = await fixture();
  const runtime = await temporal();
  try {
    const { store, binding, git } = test;
    const planApproval = store.getArtifact(binding.featureId, "plan-v1-approval.json")!.artifact;
    const reason = 'client_secret="LEGACY_REASON_CANARY"';
    const snapshot: Snapshot = {
      binding, phase: "BLOCKED", stage: "implementation", at: "2026-12-16T00:00:00.000Z",
      activeMs: 4, activeLimitMs: 60_000, modelLimitCents: 0, repairLimit: 0,
      baseSha: git.baseSha, itemId: "WI-01", attempts: [], decisions: [], proposals: [],
      criteria: [{ id: "AC-01", description: 'Verify {"apiKey":"LEGACY_CRITERION_CANARY"}' }],
      reason, options: ["replan", "cancel"], planApproval: { artifact: planApproval.name, sha256: planApproval.sha256 },
    };
    const prefix = "e08-v1-event-000001";
    const operationHash = createHash("sha256").update(JSON.stringify(snapshot, null, 2) + "\n").digest("hex");
    const legacy = Buffer.from(JSON.stringify({
      ...snapshot, generation: 1, operationHash, accounting: zero, coverage: [], integrationChecks: [],
      notification: { id: `${binding.featureId}/${prefix}/decision`, kind: "decision" },
    }));
    const original = store.putArtifact(binding.featureId, prefix + ".json", legacy);
    const markdown = Buffer.from(reason + "\n");
    const originalMarkdown = store.putArtifact(binding.featureId, prefix + ".md", markdown);
    const ref = { artifact: original.name, sha256: original.sha256 };
    expect(publishReport(store, 1, snapshot, () => { throw new Error("Use the archived accounting"); })).toEqual(ref);
    for (const [command, ...args] of [["report"], ["report", "--format", "json"], ["logs"]] as const) {
      const { stdout } = await runtime.cli(test, command, binding.featureId, ...args);
      expect(stdout).not.toContain("_CANARY");
      expect(stdout).toContain("redacted");
    }
    expect(store.getArtifact(binding.featureId, original.name)).toEqual({ artifact: original, content: legacy });
    expect(store.getArtifact(binding.featureId, originalMarkdown.name)).toEqual({ artifact: originalMarkdown, content: markdown });
    expect(validateDecision({ binding, phase: "BLOCKED", options: snapshot.options!, report: ref }, {
      binding, evidence: ref, choice: "replan", actor,
    }, actor).evidence).toEqual(ref);
  } finally { try { await runtime.close(); } finally { await test.close(); } }
}, 25_000);

it("delivers a real local CLI improvement and recovers checkpoints, PRs and notifications across restarts", async () => {
  originRequired();
  const test = await fixture();
  const runtime = await temporal();
  const { binding, store, git, api } = test;
  const queue = "e08-complete";
  const reports = () => listReports(store, binding.featureId, binding.revision);
  const readStatus = () => runtime.handle(binding).query<ExecutionStatus>(executionQuery);
  const work = branchFor(binding, "wi-01");
  try {
    api.behavior.createFault = "hold-after";
    const first = runtime.worker(test, queue, "checkpoint");
    await runtime.cli(test, "run", binding.featureId, "--task-queue", queue);
    const progress = () => {
      const report = reports().at(-1)?.report;
      return `${first.logs()}\nLast report: ${JSON.stringify(report && { phase: report.phase, reason: report.reason, activeMs: report.activeMs })}`;
    };
    const checkpointLog = await until(first.logs,
      (logs) => /E08 checkpoint persisted|Workflow failed/.test(logs), progress, 85_000);
    expect(checkpointLog).toContain("E08 checkpoint persisted");
    const head = git.branch(work);
    expect(head).toBeDefined();
    expect(api.behavior.createCalls).toBe(0);
    expect(git.branch("main")).toBe(git.baseSha);
    const executionRun = (await runtime.handle(binding).describe()).runId;
    await runtime.cli(test, "pause", binding.featureId);
    await first.stop("SIGKILL");

    const second = runtime.worker(test, queue);
    await until(readStatus, (status) => status.phase === "PAUSED", second.logs);
    expect(api.behavior.createCalls).toBe(0);
    await runtime.cli(test, "resume", binding.featureId);
    await until(() => api.records.length, (records) => records === 1, second.logs);
    expect(api.behavior.createCalls).toBe(1);
    expect(api.records[0]?.draft).toBe(true);
    expect(api.readyRequests).toHaveLength(0);
    await second.stop("SIGKILL");
    api.behavior.createFault = "none";
    api.faults.list.push(503);

    const third = runtime.worker(test, queue, "notification");
    await until(() => third.logs(), (logs) => logs.includes("E08 notification persisted"), third.logs);
    expect(reports().filter(({ report }) => report.notification?.kind === "approval")).toHaveLength(1);
    expect(api.reads.list).toBe(3);
    expect(reports().some(({ report }) => report.phase === "BLOCKED")).toBe(false);
    await third.stop("SIGKILL");
    await runtime.restart();
    const recovered = runtime.worker(test, queue);
    const pending = await until(readStatus, (status) => status.phase === "AWAITING_MERGE_APPROVAL", recovered.logs);
    expect((await runtime.handle(binding).describe()).runId).toBe(executionRun);
    expect(pending.delivery?.integrationSha).toBe(head);
    expect(pending.delivery?.pull).toMatchObject({ number: 1, draft: false, headSha: head, baseSha: git.baseSha });
    expect(api.records[0]?.draft).toBe(false);
    expect(api.readyRequests).toHaveLength(1);
    expect(reports().filter(({ report }) => report.notification?.kind === "approval")).toHaveLength(1);
    expect(api.behavior.createCalls).toBe(1);
    expect(api.behavior.mergeCalls).toBe(0);
    const status = await runtime.cli(test, "status", binding.featureId);
    expect(JSON.parse(status.stdout)).toMatchObject({
      phase: "AWAITING_MERGE_APPROVAL", inbox: [{ kind: "approval", evidence: pending.report }],
    });
    const digest = pending.delivery!.evidenceHash;
    const exact: MergeApproval = {
      schemaVersion: 1, kind: "merge", featureId: binding.featureId, planRevision: binding.revision,
      planHash: binding.planHash, actor, approvedAt: new Date().toISOString(),
      integrationSha: pending.delivery!.integrationSha, baseSha: git.baseSha, evidenceHash: digest,
    };
    await expect(runtime.handle(binding).executeUpdate(mergeUpdate, { args: [{ ...exact, actor: otherActor }] }))
      .rejects.toMatchObject({ cause: { message: expect.stringContaining("plan approver") } });
    for (const stale of [
      { ...exact, integrationSha: git.baseSha }, { ...exact, baseSha: exact.integrationSha },
      { ...exact, planHash: "e".repeat(64) }, { ...exact, evidenceHash: "f".repeat(64) },
    ]) {
      await expect(runtime.handle(binding).executeUpdate(mergeUpdate, { args: [stale] }))
        .rejects.toMatchObject({ cause: { message: expect.stringContaining("exact pending integration") } });
    }
    expect(await readStatus()).toEqual(pending);
    expect(api.behavior.mergeCalls).toBe(0);
    api.setChecks(pending.delivery!.pull.number);
    api.faults.ci.push(503);
    api.behavior.mergeFault = "reject-forbidden";
    await runtime.cli(test, "merge", "approve", binding.featureId, digest);
    const blocked = await until(readStatus, (value) => value.phase === "BLOCKED" && Boolean(value.options?.length), recovered.logs);
    expect(blocked).toMatchObject({ reason: expect.stringContaining("403"), options: ["retry", "replan", "cancel"] });
    expect(api.reads.ci).toBe(2);
    expect(api.behavior.mergeCalls).toBe(1);
    expect(git.branch("main")).toBe(git.baseSha);
    const rejected = reports().at(-1)!.report.deliveryOutcome!;
    const originalRejection = store.getArtifact(binding.featureId, rejected.artifact)!;
    expect(originalRejection.artifact.sha256).toBe(rejected.sha256);
    expect((await runtime.cli(test, "report", binding.featureId)).stdout).toContain("one more simulated merge submission");
    await recovered.stop("SIGKILL");
    const retryWorker = runtime.worker(test, queue);
    expect(await until(readStatus, (value) => value.phase === "BLOCKED", retryWorker.logs)).toEqual(blocked);
    expect(reports().filter(({ report }) => report.notification?.kind === "decision")).toHaveLength(1);
    await expect(runtime.handle(binding).executeUpdate(decisionUpdate, {
      args: [{ binding, evidence: pending.report!, choice: "retry", actor }],
    })).rejects.toMatchObject({ cause: { message: expect.stringContaining("current escalation") } });
    await expect(runtime.handle(binding).executeUpdate(decisionUpdate, {
      args: [{ binding, evidence: blocked.report!, choice: "retry", actor: otherActor }],
    })).rejects.toMatchObject({ cause: { message: expect.stringContaining("plan approver") } });
    expect(await readStatus()).toEqual(blocked);
    expect(reports().at(-1)?.report.decisions).toEqual([]);
    expect(api.behavior.mergeCalls).toBe(1);
    api.behavior.mergeFault = "none";
    await runtime.cli(test, "decision", binding.featureId, "retry", blocked.report!.sha256);
    await expect(runtime.handle(binding).executeUpdate(decisionUpdate, {
      args: [{ binding, evidence: blocked.report!, choice: "retry", actor }],
    })).rejects.toThrow();
    await expect(runtime.handle(binding).result()).resolves.toMatchObject({ phase: "COMPLETED" });
    expect(api.readyRequests).toHaveLength(1);
    expect(api.behavior.createCalls).toBe(1);
    expect(api.behavior.mergeCalls).toBe(2);
    expect(api.mergeRequests.map(({ attempt }) => attempt)).toEqual([1, 2]);
    expect(api.mergeRequests[0]?.operation).toBe(api.mergeRequests[1]?.operation);
    expect(store.getArtifact(binding.featureId, rejected.artifact)).toEqual(originalRejection);
    expect(git.branch("main")).toEqual(head);
    expect(git.branch(work)).toEqual(head);
    expect(git.snapshot(head!).find(({ path }) => path === "src/summary.mjs")?.content).not.toEqual(test.baseline.original);
    expect(git.snapshot(head!).find(({ path }) => path === "src/check.mjs")?.content).toBe(test.baseline.checks);

    const completed = reports().at(-1)!;
    expect(completed.report).toMatchObject({
      phase: "COMPLETED", mergedSha: head, modelLimitCents: 0,
      accounting: { estimatedMicros: 0, reservedMicros: 0, inputTokens: expect.any(Number) },
      mergeApproval: { actor, evidenceHash: digest }, notification: { kind: "completed" },
      decisions: [{ actor, choice: "retry", evidence: blocked.report }],
      delivery: { components: [{ itemId: "WI-01", sha: head, lineage: "incorporated" }] },
    });
    expect(completed.report.accounting.inputTokens).toBeGreaterThan(0);
    expect(() => publishReport(store, 988, {
      ...completed.report, mergeApproval: { ...exact, actor: otherActor },
    }, () => zero)).toThrow(/plan approver/);
    expect(() => publishReport(store, 989, {
      ...completed.report, decisions: [{ ...completed.report.decisions[0]!, actor: otherActor }],
    }, () => zero)).toThrow(/plan approver/);
    expect(reports().at(-1)).toEqual(completed);
    expect(completed.report.proposals.some(({ model }) => model?.provider === "ollama")).toBe(true);
    expect(completed.report.coverage.map(({ criterionId, integrationChecks }) => ({
      criterionId, integrationChecks,
    }))).toEqual([
      { criterionId: "AC-01", integrationChecks: ["integration"] },
      { criterionId: "AC-02", integrationChecks: ["integration"] },
    ]);
    const mapping = JSON.parse(store.getArtifact(binding.featureId, completed.report.acceptance!.artifact)!.content.toString());
    expect(mapping.criteria.map(({ criterionId }: { criterionId: string }) => criterionId)).toEqual(["AC-01", "AC-02"]);
    expect(mapping.criteria[0].review).toMatchObject({ sha256: completed.report.attempts.at(-1)!.review!.sha256 });
    const markdown = (await runtime.cli(test, "report", binding.featureId)).stdout;
    expect(markdown).toContain("Verified simulated merge");
    expect(markdown).toContain("AC-02");
    expect(markdown).toBe(renderReport(completed.report));
    const log = (await runtime.cli(test, "logs", binding.featureId)).stdout.trim().split("\n").map((line) => JSON.parse(line));
    expect(log.filter((event) => event.notification?.kind === "approval")).toHaveLength(1);
    expect(log.at(-1).phase).toBe("COMPLETED");

    const latest = completed.report.attempts.at(-1)!;
    const check = latest.checks[0]!;
    const checkBytes = store.getArtifact(binding.featureId, check.artifact)!.content;
    const modified = JSON.parse(checkBytes.toString());
    modified.binding.featureId = "FEAT-999";
    const forged = store.putArtifact(binding.featureId, "e08-cross-feature-check.json", Buffer.from(JSON.stringify(modified)));
    const inconsistent: Snapshot = {
      ...completed.report, attempts: [{ ...latest, checks: [{ ...check, artifact: forged.name, sha256: forged.sha256 }] }],
    };
    expect(() => publishReport(store, 990, inconsistent, () => zero)).toThrow("different plan or repository");
    const blob = join(test.home, "artifacts", "blobs", check.sha256);
    writeFileSync(blob, "tampered");
    try { expect(() => publishReport(store, 991, completed.report, () => zero)).toThrow("integrity check"); }
    finally { writeFileSync(blob, checkBytes); }
    await Worker.runReplayHistory({ workflowsPath }, await runtime.handle(binding).fetchHistory(), executionId(binding));
  } finally {
    try { await runtime.close(); } finally { await test.close(); }
  }
}, 165_000);

it("stops on a failed required check at the repair limit and accepts only a current decision", async () => {
  originRequired();
  const test = await fixture({ badCheck: true, repair: 0 });
  const runtime = await temporal();
  try {
    const worker = runtime.worker(test, "e08-block");
    const handle = await runtime.start(test.binding, "e08-block");
    const current = await until(() => handle.query<ExecutionStatus>(executionQuery),
      (status) => status.phase === "BLOCKED" && Boolean(status.options?.length), worker.logs, 80_000);
    expect(current.reason).toContain("Repair budget exhausted");
    expect(current.options).toEqual(["replan", "cancel"]);
    const valid: Decision = { binding: test.binding, evidence: current.report!, choice: "replan", actor };
    for (const invalid of [{ ...valid, choice: "retry" }, { ...valid, evidence: { ...valid.evidence, sha256: "f".repeat(64) } }]) {
      await expect(handle.executeUpdate(decisionUpdate, { args: [invalid] })).rejects
        .toMatchObject({ cause: { message: expect.stringContaining("current escalation") } });
    }
    await runtime.cli(test, "decision", test.binding.featureId, "replan", current.report!.sha256);
    await expect(handle.result()).resolves.toMatchObject({ phase: "BLOCKED", reason: expect.stringContaining("newly approved") });
    await expect(handle.executeUpdate(decisionUpdate, { args: [valid] })).rejects.toThrow();
    const snapshots = listReports(test.store, test.binding.featureId, test.binding.revision);
    expect(snapshots.at(-1)?.report.decisions).toHaveLength(1);
    expect(snapshots.at(-1)?.report.attempts[0]?.checks[0]?.status).toBe("failed");
    expect(test.api.behavior.createCalls).toBe(0);
  } finally {
    try { await runtime.close(); } finally { await test.close(); }
  }
}, 100_000);

it("rejects execution without approval and rejects using the editable path as a required check", async () => {
  originRequired();
  const unapproved = await fixture({ approve: false });
  const bad = await fixture({ protectedCheck: true });
  const runtime = await temporal();
  try {
    await expect(runtime.cli(unapproved, "run", unapproved.binding.featureId, "--task-queue", "unapproved")).rejects
      .toMatchObject({ stderr: expect.stringContaining("exact current approved plan") });
    runtime.worker(unapproved, "unapproved");
    const first = await runtime.start(unapproved.binding, "unapproved");
    await expect(first.result()).rejects.toMatchObject({ cause: { cause: { message: expect.stringContaining("approved plan") } } });
  } finally {
    try { await runtime.close(); } finally { await unapproved.close(); }
  }
  const secondRuntime = await temporal();
  try {
    secondRuntime.worker(bad, "editable-check");
    const second = await secondRuntime.start(bad.binding, "editable-check");
    await expect(second.result()).rejects.toMatchObject({ cause: { cause: { message: expect.stringContaining("protected files") } } });
    expect(bad.api.behavior.createCalls).toBe(0);
    expect(listReports(bad.store, bad.binding.featureId, bad.binding.revision)).toEqual([]);
  } finally {
    try { await secondRuntime.close(); } finally { await bad.close(); }
  }
}, 35_000);

it("exhausts active time without delivering and retains the accepted checkpoint", async () => {
  originRequired();
  const test = await fixture({ minutes: 1 });
  const runtime = await temporal();
  try {
    const worker = runtime.worker(test, "e08-budget", "checkpoint");
    const handle = await runtime.start(test.binding, "e08-budget");
    await until(() => worker.logs(), (log) => log.includes("E08 checkpoint persisted"), worker.logs, 58_000);
    const current = await until(() => handle.query<ExecutionStatus>(executionQuery),
      (status) => status.phase === "BLOCKED" && Boolean(status.options?.length), worker.logs, 68_000);
    expect(current.reason).toBe("Active time budget exhausted");
    const report = listReports(test.store, test.binding.featureId, test.binding.revision).at(-1)?.report;
    expect(report?.activeMs).toBeGreaterThanOrEqual(59_000);
    expect(test.git.branch(branchFor(test.binding, "wi-01"))).toBe(report?.attempts.at(-1)?.sha);
    // The Activity persisted acceptance just before its result was lost to cancellation.
    expect(report?.acceptance?.artifact).toBe("e08-v1-wi-01-acceptance.json");
    expect(test.api.behavior.createCalls).toBe(0);
    await handle.cancel();
    await expect(handle.result()).resolves.toMatchObject({ phase: "CANCELLED" });
  } finally {
    try { await runtime.close(); } finally { await test.close(); }
  }
}, 135_000);

it("publishes an idempotent local report, masks credential canaries, and keeps host files outside the runtime", async () => {
  const test = await fixture();
  try {
    const { store, binding } = test;
    const planApproval = store.getArtifact(binding.featureId, "plan-v1-approval.json")!.artifact;
    const snapshot: Snapshot = {
      binding, phase: "BLOCKED", stage: "validation", at: "2026-12-16T00:00:00.000Z", baseSha: test.git.baseSha, itemId: "WI-01",
      activeMs: 4, activeLimitMs: 60_000, modelLimitCents: 0, repairLimit: 0,
      criteria: [{ id: "AC-01", description: "<img src=x> token=TEST_CREDENTIAL_CANARY\u001b" }],
      attempts: [], proposals: [], decisions: [],
      options: ["replan", "cancel"], reason: "password=TEST_CREDENTIAL_CANARY",
      planApproval: { artifact: planApproval.name, sha256: planApproval.sha256 },
    };
    const ledger = new ModelLedger(test.home);
    const limits = { requests: 4, millis: 500, micros: 500 };
    let ref;
    try {
      ledger.begin("report-accounting", binding.featureId, 100, limits);
      ledger.reserve("report-accounting", 1, binding.featureId, 100, limits);
      ledger.settle("report-accounting", 1, { kind: "completed", tokens: { input: 4, output: 2 }, micros: 20 });
      ledger.reserve("report-accounting", 2, binding.featureId, 80, limits);
      ledger.settle("report-accounting", 2, { kind: "completed", micros: 80 });
      ledger.reserve("report-accounting", 3, binding.featureId, 60, limits);
      ref = publishReport(store, 1, snapshot, () => ledger.accounting(binding.featureId));
    } finally { ledger.close(); }
    expect(publishReport(store, 1, snapshot, () => { throw new Error("Must reuse accounting after publication"); })).toEqual(ref);
    expect(() => publishReport(store, 1, { ...snapshot, stage: "different" }, () => zero)).toThrow("different evidence");
    const reports = listReports(store, binding.featureId, binding.revision);
    expect(reports).toHaveLength(1);
    expect(reports[0]!.report.accounting).toEqual({
      requests: 3, modelMillis: 100, inputTokens: 4, outputTokens: 2,
      estimatedMicros: 20, reservedMicros: 140, unknownUsage: 2, unresolved: 1,
    });
    expect(JSON.stringify(reports)).not.toContain("TEST_CREDENTIAL_CANARY");
    expect(renderReport(reports[0]!.report)).toContain("&lt;img");
    expect(renderReport(reports[0]!.report)).not.toContain("<img");
    expect(validateDecision({ binding, phase: "BLOCKED", options: ["replan", "cancel"], report: ref }, {
      binding, evidence: ref, actor, choice: "replan",
    }, actor).choice).toBe("replan");

    const canary = join(test.directory, "host-canary");
    writeFileSync(canary, "E08_CANARY");
    const workspace = workspaceIdentity(test.home, "e08-probe");
    const docker = new DockerFixture();
    let id: string | undefined;
    try {
      id = await docker.create(workspace, "probe");
      let proof: unknown;
      const exit = await docker.attach(id, { hostPaths: [canary] }, AbortSignal.timeout(10_000), (line) => {
        proof = JSON.parse(line);
      });
      expect(exit).toBe(0);
      expect(proof).toMatchObject({
        type: "probe", value: { visibleCanaries: [], hostReachable: false, externalRoute: false, dockerSocket: false },
      });
    } finally {
      try { if (id) await docker.remove(workspace, id); } finally { docker.close(); }
    }
    expect(readFileSync(canary, "utf8")).toBe("E08_CANARY");
  } finally { await test.close(); }
}, 20_000);
