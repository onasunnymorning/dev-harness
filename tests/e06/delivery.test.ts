import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client, Connection } from "@temporalio/client";
import { branchFor, deliveryApprovalUpdate, deliveryStatusQuery, orderItems } from "@dh/delivery";
import type { ArtifactRef, Delivery, DeliveryRequest, DeliveryStatus, MergeApproval } from "@dh/delivery";
import { deliveryActivities } from "@dh/delivery/activities";
import { DisposableGit, IntegrationConflict } from "@dh/delivery/git";
import { GitHubFixturePullRequests } from "@dh/delivery/github";
import { Planning } from "@dh/planning";
import type { Draft } from "@dh/planning";
import type { CheckDefinition } from "@dh/quality";
import { prepareGate } from "@dh/quality/gate";
import type { Observation } from "@dh/quality/gate";
import { LocalStore } from "@dh/storage";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { publishLegacyPlan } from "../e04/legacy-plan.js";
import { mockGitHub } from "./mock-github.js";

const serverScript = fileURLToPath(new URL("../../scripts/temporal-dev.sh", import.meta.url));
const workerMain = fileURLToPath(new URL("../../apps/worker/dist/e06.js", import.meta.url));
const signal = new AbortController().signal;
let sandbox: string;
let address: string;
let temporal: ReturnType<typeof launch>;
let connection: Connection;
const apis: Awaited<ReturnType<typeof mockGitHub>>[] = [];

function launch(command: string, args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8").on("data", (chunk: string) => { output = (output + chunk).slice(-12_000); });
  }
  const closed = once(child, "close");
  void closed.catch(() => {});
  return {
    logs: () => output,
    async stop(signal: NodeJS.Signals = "SIGTERM") {
      child.kill(signal);
      const timer = setTimeout(() => child.kill("SIGKILL"), 8_000);
      try { await closed; } finally { clearTimeout(timer); }
    },
  };
}

async function until<T>(sample: () => T | Promise<T>, ready: (value: T) => boolean, logs = () => "") {
  const deadline = Date.now() + 19_000;
  let issue: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await sample();
      if (ready(value)) return value;
      issue = value;
    } catch (error) { issue = error; }
    await delay(75);
  }
  throw new Error(`Timed out waiting for E06 fixture. ${logs()}`, { cause: issue });
}

beforeAll(async () => {
  sandbox = mkdtempSync(join(tmpdir(), "dh-e06-"));
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const local = listener.address();
  if (!local || typeof local === "string") throw new Error("Expected TCP port");
  await new Promise<void>((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
  address = `127.0.0.1:${local.port}`;
  temporal = launch("sh", [serverScript], {
    ...process.env, DH_HOME: join(sandbox, "temporal"), DH_TEMPORAL_PORT: String(local.port),
  });
  connection = await until(() => Connection.connect({ address, connectTimeout: "500ms" }), () => true, temporal.logs);
}, 28_000);

afterEach(async () => {
  for (const api of apis.splice(0)) await api.close();
});
afterAll(async () => {
  try { await connection?.close(); } finally {
    try { await temporal?.stop(); } finally { rmSync(sandbox, { recursive: true, force: true }); }
  }
}, 16_000);

type Scenario = {
  legacyApproval?: boolean;
  strategy?: Draft["delivery"]["strategy"]; dependencies?: string[][]; conflict?: boolean; missingGateInput?: boolean;
  changedCheck?: "src/check.mjs" | "src/check-helper.mjs";
};

async function setup(name: string, options: Scenario = {}) {
  const directory = mkdtempSync(join(sandbox, `${name}-`));
  const home = join(directory, "harness");
  const git = DisposableGit.create(join(directory, "repo"));
  const api = await mockGitHub(git);
  apis.push(api);
  const strategy = options.strategy ?? "single";
  const graph = options.dependencies ?? (strategy === "stacked" ? [[], ["WI-01"], ["WI-02"]]
    : strategy === "parallel" ? [[], []] : [[]]);
  const workItems = graph.map((dependsOn, i) => ({
    id: `WI-0${i + 1}`, title: `Deliver fixture component ${i + 1}`, dependsOn,
    criteria: [`AC-0${i + 1}`],
  }));
  const paths = workItems.map(({ id }) => options.conflict ? "src/shared.mjs" : `src/${id.toLowerCase()}.mjs`);
  const draft: Draft = {
    objective: "Deliver reviewed disposable work item checkpoints", scope: ["Synthetic source"], nonGoals: ["Live delivery"],
    acceptanceCriteria: workItems.map(({ criteria }) => ({ id: criteria[0]!, description: "Check the integrated fixture file" })),
    delivery: { strategy, integrationMode: strategy === "single" ? "direct" : "atomic" },
    workItems, testStrategy: ["Execute the approved integration command"], risks: [],
    budget: { maxActiveMinutes: 1, maxModelSpendUsdCents: 0, maxRepairCycles: 0 },
  };
  const policyPath = join(home, "config", "planning-policy.json");
  const { id: checkId, ...execution }: CheckDefinition = {
    id: "integration", argv: ["node", "src/check.mjs", ...(options.missingGateInput ? ["src/missing.mjs"] : paths)],
    protectedPaths: ["src/check-helper.mjs"], timeoutMs: 2000, criteria: workItems.flatMap(({ criteria }) => criteria),
  };
  const base = git.snapshot(git.baseSha);
  const verification = prepareGate({ id: checkId, ...execution }, base, base).verification;
  mkdirSync(join(home, "config"), { recursive: true });
  writeFileSync(policyPath, JSON.stringify({
    schemaVersion: 1, limits: { maxActiveMinutes: 240, maxModelSpendUsdCents: 2000, maxRepairCycles: 3 },
    allowedStrategies: ["single", "stacked", "parallel"], requireAtomicForMultiple: true,
    requiredChecks: [{ id: checkId, command: "node src/check.mjs", execution }],
  }));
  const store = new LocalStore(home);
  try {
    const repository = store.registerRepository(git.root);
    const planning = new Planning(store, home, { async propose(input) { return input.draft; } });
    const feature = planning.createFeature(repository.id, name);
    const session = planning.openSession(feature.id);
    const plan = options.legacyApproval
      ? publishLegacyPlan(store, session, draft, true)
      : await planning.generate(session, draft);
    if (!options.legacyApproval) planning.approve(feature.id, plan);
    const binding = {
      featureId: feature.id, revision: plan.revision, planHash: plan.planHash, policyHash: plan.policyHash,
    };
    const heads = new Map<string, string>();
    function save(name: string, payload: unknown): ArtifactRef {
      const stored = store.putArtifact(feature.id, name, Buffer.from(JSON.stringify(payload) + "\n"));
      return { artifact: stored.name, sha256: stored.sha256 };
    }
    // Seed the E05 acceptance format with reviewed synthetic Git commits, one private index per item.
    const checkpoints = workItems.map((item, i) => {
      const parent = heads.get(item.dependsOn[0] ?? "") ?? git.baseSha;
      const sha = git.checkpoint(parent, [{
        path: paths[i]!, content: `export const value = "${item.id}";\n`,
      }, ...(options.changedCheck ? [{ path: options.changedCheck, content: '// Different check file\n' }] : [])], `fixture/${item.id}`);
      heads.set(item.id, sha);
      const evidenceBinding = { ...binding, baseSha: git.baseSha, itemId: item.id, sha };
      const label = item.id.toLowerCase();
      const check = save(`e06-seed-${label}-check.json`, {
        binding: evidenceBinding, checkId,
        observation: { status: "passed", exitCode: 0, log: "", truncated: false, verification },
      });
      const review = save(`e06-seed-${label}-review.json`, {
        binding: evidenceBinding, review: { reviewedSha: sha }, unresolved: [],
      });
      const acceptance = save(`e06-seed-${label}-acceptance.json`, {
        binding: evidenceBinding,
        criteria: item.criteria.map((criterionId) => ({ criterionId, checks: [check], review })),
        advisories: [],
      });
      return { ...acceptance, itemId: item.id };
    });
    const request = { ...binding, checkpoints };
    return { home, git, api, heads, request, policyPath, activities: deliveryActivities(home, git, api.origin) };
  } finally { store.close(); }
}

async function prepare(fixture: Awaited<ReturnType<typeof setup>>): Promise<Delivery> {
  const result = await fixture.activities.deliver(fixture.request, signal);
  if ("phase" in result) throw new Error(result.reason);
  return result;
}

function artifact<T>(home: string, featureId: string, reference: ArtifactRef): T {
  const store = new LocalStore(home);
  try {
    const item = store.getArtifact(featureId, reference.artifact);
    expect(item?.artifact.sha256).toBe(reference.sha256);
    return JSON.parse(item?.content.toString() ?? "") as T;
  } finally { store.close(); }
}

function approval(request: DeliveryRequest, delivery: Delivery): MergeApproval {
  return {
    schemaVersion: 1, kind: "merge", featureId: request.featureId, planRevision: request.revision, planHash: request.planHash,
    integrationSha: delivery.integrationSha, baseSha: delivery.baseSha, evidenceHash: delivery.evidenceHash,
    actor: "fixture-owner", approvedAt: "2026-12-16T12:00:00Z",
  };
}

function move(git: DisposableGit, branch: string, sha: string, expected: string) {
  execFileSync("git", ["-C", git.root, "update-ref", `refs/heads/${branch}`, sha, expected], { timeout: 4_000 });
}

it("recovers a single delivery across branch publication, ambiguous PR create, and ambiguous simulated merge", async () => {
  const fixture = await setup("recover");
  const { home, git, api, request } = fixture;
  const queue = "e06-fixture-recovery";
  const workerArgs = [workerMain, home, git.root, api.origin, queue, address];
  let worker = launch(process.execPath, workerArgs, { ...process.env, DH_E06_HOLD_AFTER_BRANCH: "1" });
  const ready = () => until(worker.logs, (logs) => logs.includes("offline E06 worker ready"), worker.logs);
  const replace = async () => {
    await worker.stop("SIGKILL");
    worker = launch(process.execPath, workerArgs, { ...process.env, DH_E06_HOLD_AFTER_BRANCH: "0" });
    await ready();
  };
  try {
    await ready();
    const client = new Client({ connection });
    const handle = await client.workflow.start<(input: DeliveryRequest) => Promise<DeliveryStatus>>("FixtureDeliveryWorkflow", {
      args: [request], taskQueue: queue, workflowId: "e06-recovery", workflowExecutionTimeout: "80 seconds",
    });
    await until(worker.logs, (logs) => logs.includes("delivery branch published"), worker.logs);
    const head = git.branch(branchFor(request, "integration"));
    expect(head).toBe(fixture.heads.get("WI-01"));
    expect(api.behavior.createCalls).toBe(0);
    const evidenceStore = new LocalStore(home);
    const evidence = (() => {
      try { return evidenceStore.getArtifact(request.featureId, `e06-v${request.revision}-integration-integration.json`)?.artifact; }
      finally { evidenceStore.close(); }
    })();
    expect(evidence).toBeDefined();
    api.behavior.createFault = "hold-after";
    await replace();
    await until(() => api.records.length, (count) => count === 1);
    api.behavior.createFault = "none";
    await replace();
    const pending = await until(
      () => connection.withDeadline(Date.now() + 1500, () => handle.query<DeliveryStatus>(deliveryStatusQuery)),
      (status) => status.phase !== "DELIVERING", worker.logs,
    );
    if (pending.phase !== "AWAITING_MERGE_APPROVAL") throw new Error(JSON.stringify(pending));
    expect(pending.delivery.pull.number).toBe(1);
    expect(pending.delivery.integrationSha).toBe(head);
    const recoveredReport = artifact<{ checks: ArtifactRef[] }>(home, request.featureId, pending.delivery.report);
    expect(recoveredReport.checks).toMatchObject([{ artifact: evidence!.name, sha256: evidence!.sha256 }]);
    expect(artifact(home, request.featureId, recoveredReport.checks[0]!)).toMatchObject({
      expected: { integrationSha: head }, observation: { status: "passed", verification: { verifierVersion: 1 } },
    });
    expect(api.behavior.createCalls).toBe(1);
    expect(api.behavior.mergeCalls).toBe(0);
    expect(git.branch("main")).toBe(git.baseSha);
    const exact = approval(request, pending.delivery);
    await expect(handle.executeUpdate(deliveryApprovalUpdate, {
      args: [{ ...exact, evidenceHash: "b".repeat(64) }],
    })).rejects.toMatchObject({ cause: { message: expect.stringContaining("exact pending integration") } });
    expect(api.behavior.mergeCalls).toBe(0);
    api.ready(pending.delivery.pull.number);
    api.behavior.mergeFault = "hold-after";
    await handle.executeUpdate(deliveryApprovalUpdate, { args: [exact] });
    await until(() => api.records[0]?.receipt, Boolean);
    await replace();
    const result = await handle.result();
    expect(result).toMatchObject({ phase: "COMPLETED", mergedSha: head });
    expect(api.behavior.mergeCalls).toBe(1);
    expect(git.branch("main")).toBe(head);
    if (result.phase !== "COMPLETED") throw new Error(JSON.stringify(result));
    expect(artifact(home, request.featureId, result.report)).toMatchObject({
      receipt: { mergedSha: head, evidenceHash: pending.delivery.evidenceHash },
      components: [{ itemId: "WI-01", lineage: "incorporated" }],
    });
  } finally { await worker.stop(); }
}, 95_000);

it("incorporates dependent work items into a single PR with their reviewed ancestry", async () => {
  const fixture = await setup("single-chain", { dependencies: [[], ["WI-01"]] });
  const { request, git, api, heads } = fixture;
  const final = await prepare(fixture);
  expect(api.behavior.createCalls).toBe(1);
  expect(final.pull).toMatchObject({ base: "main", head: branchFor(request, "integration") });
  expect(final.components).toEqual([
    { itemId: "WI-01", sha: heads.get("WI-01"), lineage: "incorporated" },
    { itemId: "WI-02", sha: heads.get("WI-02"), lineage: "incorporated" },
  ]);
  expect(git.contains(heads.get("WI-02")!, heads.get("WI-01")!)).toBe(true);
  expect(git.contains(final.integrationSha, heads.get("WI-02")!)).toBe(true);
}, 25_000);

it.each(["stacked", "parallel"] as const)("publishes %s PR topology and reruns checks on an atomic integration head", async (strategy) => {
  const fixture = await setup(strategy, { strategy });
  const { request, git, api, heads, home } = fixture;
  const final = await prepare(fixture);
  const wanted = strategy === "stacked" ? ["main", branchFor(request, "WI-01"), branchFor(request, "WI-02")] : ["main", "main"];
  expect(final.components.map(({ pull }) => pull?.base)).toEqual(wanted);
  expect(final.components.map(({ pull, itemId }) => pull?.head === branchFor(request, itemId))).toEqual(wanted.map(() => true));
  expect(api.records.length).toBe(wanted.length + 1);
  if (strategy === "parallel") {
    expect(api.behavior.maxParallelCreates).toBeGreaterThan(1);
    expect(git.contains(heads.get("WI-02")!, heads.get("WI-01")!)).toBe(false);
    expect([...heads.values()]).not.toContain(final.integrationSha);
  }
  for (const sha of heads.values()) expect(git.contains(final.integrationSha, sha)).toBe(true);
  const report = artifact<{ checks: ArtifactRef[] }>(home, request.featureId, final.report);
  expect(artifact(home, request.featureId, report.checks[0]!)).toMatchObject({
    expected: { integrationSha: final.integrationSha, baseSha: git.baseSha }, observation: { status: "passed" },
  });
  api.ready(final.pull.number);
  const result = await fixture.activities.finish(request, final, approval(request, final), signal);
  expect(result).toMatchObject({ phase: "COMPLETED", mergedSha: final.integrationSha });
  expect(api.records.filter(({ receipt }) => receipt).map(({ number }) => number)).toEqual([final.pull.number]);
  expect(artifact(home, request.featureId, result.report)).toMatchObject({
    components: final.components.map(({ itemId, sha, pull }) => ({ itemId, sha, pull: pull?.number, lineage: "incorporated" })),
  });
}, 33_000);

it("blocks an ambiguous PR operation without sending another create request", async () => {
  const fixture = await setup("unresolved");
  fixture.api.behavior.createFault = "drop-before";
  const result = await fixture.activities.deliver(fixture.request, signal);
  expect(result).toMatchObject({ phase: "BLOCKED", reason: /outcome is unresolved/ });
  fixture.api.behavior.createFault = "none";
  await expect(fixture.activities.deliver(fixture.request, signal)).resolves.toEqual(result);
  expect(fixture.api.behavior.createCalls).toBe(1);
  expect(fixture.api.records).toHaveLength(0);
}, 25_000);

it("blocks unsupported topology in a legacy approval before publishing refs or PRs", async () => {
  const unsupported = await setup("join", { strategy: "stacked", dependencies: [[], [], ["WI-01", "WI-02"]], legacyApproval: true });
  const store = new LocalStore(unsupported.home);
  try {
    const planning = new Planning(store, unsupported.home, { async propose(input) { return input.draft; } });
    const { plan, approval } = planning.show(unsupported.request.featureId);
    expect(approval?.planHash).toBe(unsupported.request.planHash);
    expect(() => orderItems(plan)).toThrow(/one immediate parent.*WI-03 depends on WI-01, WI-02/);
  } finally { store.close(); }
  await expect(unsupported.activities.deliver(unsupported.request, signal))
    .resolves.toMatchObject({ phase: "BLOCKED", reason: /one immediate parent/ });
  expect(unsupported.api.behavior.createCalls).toBe(0);
  for (const role of [...unsupported.heads.keys(), "integration"]) {
    expect(unsupported.git.branch(branchFor(unsupported.request, role))).toBeUndefined();
  }
}, 25_000);

it("records integration conflicts without a final PR", async () => {
  const conflicted = await setup("conflict", { strategy: "parallel", conflict: true });
  const result = await conflicted.activities.deliver(conflicted.request, signal);
  expect(result).toMatchObject({ phase: "BLOCKED", reason: /conflict/ });
  expect(conflicted.api.records).toHaveLength(2);
  expect(conflicted.git.branch(branchFor(conflicted.request, "integration"))).toBeUndefined();
  expect(artifact(conflicted.home, conflicted.request.featureId, result.report)).toMatchObject({
    retained: { conflict: { details: expect.stringContaining("src/shared.mjs") },
      checkpoints: conflicted.request.checkpoints, components: [{ lineage: "checkpointed" }, { lineage: "checkpointed" }] },
  });
}, 25_000);

it("rejects failed integration, stale CI, changed policy or evidence, and concurrent base movement", async () => {
  const failed = await setup("gate-failure", { missingGateInput: true });
  await expect(failed.activities.deliver(failed.request, signal)).resolves.toMatchObject({ phase: "BLOCKED", reason: /integration check/ });
  expect(failed.api.behavior.createCalls).toBe(0);

  const badCI = await setup("bad-ci");
  const ci = await prepare(badCI);
  badCI.api.ready(ci.pull.number, ["integration"], "failed");
  await expect(badCI.activities.finish(badCI.request, ci, approval(badCI.request, ci), signal))
    .resolves.toMatchObject({ phase: "BLOCKED", reason: /Required CI/ });
  expect(badCI.api.behavior.mergeCalls).toBe(0);
  const bypass = await fetch(`${badCI.api.origin}/_fixture/merge/${ci.pull.number}`, {
    method: "POST", signal: AbortSignal.timeout(3000),
    body: JSON.stringify({
      operation: "a".repeat(64), headSha: ci.integrationSha, baseSha: ci.baseSha,
      evidenceHash: ci.evidenceHash, requiredChecks: [],
    }),
  });
  expect(bypass.status).toBe(409);
  await bypass.body?.cancel();
  expect(badCI.git.branch("main")).toBe(badCI.git.baseSha);

  const changed = await setup("policy");
  const pd = await prepare(changed);
  changed.api.ready(pd.pull.number);
  const policy = JSON.parse(readFileSync(changed.policyPath, "utf8"));
  policy.limits.maxRepairCycles = 1;
  writeFileSync(changed.policyPath, JSON.stringify(policy));
  await expect(changed.activities.finish(changed.request, pd, approval(changed.request, pd), signal))
    .resolves.toMatchObject({ phase: "BLOCKED", reason: /policy changed/ });
  expect(changed.api.behavior.mergeCalls).toBe(0);

  const evidence = await setup("evidence");
  const ed = await prepare(evidence);
  const changedEvidence = { ...ed, report: { ...ed.report, sha256: "d".repeat(64) } };
  await expect(evidence.activities.finish(evidence.request, changedEvidence, approval(evidence.request, ed), signal))
    .resolves.toMatchObject({ phase: "BLOCKED", reason: /Exact integration approval/ });
  expect(evidence.api.behavior.mergeCalls).toBe(0);

  const raced = await setup("base-race");
  const rd = await prepare(raced);
  raced.api.ready(rd.pull.number);
  const advanced = raced.git.checkpoint(raced.git.baseSha, [{ path: "src/other.mjs", content: "export const value = 0;\n" }], "other fixture writer");
  raced.api.behavior.beforeMerge = () => move(raced.git, "main", advanced, raced.git.baseSha);
  await expect(raced.activities.finish(raced.request, rd, approval(raced.request, rd), signal))
    .resolves.toMatchObject({ phase: "BLOCKED", reason: /concurrent ref/ });
  expect(raced.git.branch("main")).toBe(advanced);
  expect(raced.api.records[0]?.receipt).toBeUndefined();
}, 40_000);

it.each(["src/check.mjs", "src/check-helper.mjs"] as const)("blocks delivery when a checkpoint changed %s", async (path) => {
  const fixture = await setup("changed-check", { changedCheck: path });
  await expect(fixture.activities.deliver(fixture.request, signal)).resolves.toMatchObject({
    phase: "BLOCKED", reason: expect.stringContaining(`missing or changed protected file: ${path}`),
  });
  expect(fixture.api.behavior.createCalls).toBe(0);
  expect(fixture.git.branch(branchFor(fixture.request, "integration"))).toBeUndefined();
}, 15_000);

it("rejects check files that cannot round-trip as UTF-8", () => {
  const directory = mkdtempSync(join(sandbox, "check-encoding-"));
  const git = DisposableGit.create(join(directory, "repo"));
  const object = (args: string[], input: Buffer | string) => execFileSync("git", ["-C", git.root, ...args], {
    input, encoding: "utf8", timeout: 4000,
  }).trim();
  const blob = object(["hash-object", "-w", "--stdin"], Buffer.from([0xff]));
  const source = object(["mktree"], `100644 blob ${blob}\tcheck.mjs\n`);
  const tree = object(["mktree"], `040000 tree ${source}\tsrc\n`);
  expect(() => git.snapshot(tree)).toThrow(/valid UTF-8/);
});

it("rechecks protected files on the integrated snapshot before final publication", async () => {
  const fixture = await setup("changed-on-integration");
  const { git, request, api } = fixture;
  const integrate = git.integrate.bind(git);
  git.integrate = (...args) => git.checkpoint(integrate(...args), [{
    path: "src/check-helper.mjs", content: "// Different integrated helper\n",
  }], "Unexpected fixture integration change");
  await expect(fixture.activities.deliver(request, signal)).resolves.toMatchObject({
    phase: "BLOCKED", reason: expect.stringContaining("missing or changed protected file: src/check-helper.mjs"),
  });
  expect(git.branch(branchFor(request, "integration"))).toBeUndefined();
  expect(api.behavior.createCalls).toBe(0);
}, 15_000);

it("redacts delivery failure and conflict diagnostics before archiving them", async () => {
  const failed = await setup("masked-failure");
  failed.git.integrate = () => { throw new Error('Transport failed {"apiKey":"DELIVERY_CANARY"}'); };
  const stopped = await failed.activities.deliver(failed.request, signal);
  expect(stopped).toMatchObject({ phase: "BLOCKED", reason: 'Transport failed {"apiKey":"[redacted]"}' });
  expect(JSON.stringify(artifact(failed.home, failed.request.featureId, stopped.report))).not.toContain("DELIVERY_CANARY");

  const conflict = await setup("masked-conflict");
  conflict.git.integrate = (left, right) => { throw new IntegrationConflict(left, right, "Conflict output CLIENT_SECRET=CONFLICT_CANARY next=ok"); };
  const rejected = await conflict.activities.deliver(conflict.request, signal);
  expect(rejected).toMatchObject({ phase: "BLOCKED" });
  const report = artifact(conflict.home, conflict.request.featureId, rejected.report);
  expect(report).toMatchObject({ retained: { conflict: { details: "Conflict output CLIENT_SECRET=[redacted] next=ok" } } });
  expect(JSON.stringify(report)).not.toContain("CONFLICT_CANARY");
  expect(conflict.api.behavior.createCalls).toBe(0);
}, 15_000);

it.each(["legacy verifier", "wrong check bundle", "wrong integration SHA"])("blocks pending merge evidence from %s", async (caseName) => {
  const fixture = await setup("stale-verification");
  const { home, request, git, api } = fixture;
  const delivery = await prepare(fixture);
  const report = artifact<{ checks: (ArtifactRef & { id: string; status: string })[] }>(home, request.featureId, delivery.report);
  const check = report.checks[0]!;
  const record = artifact<{
    expected: { integrationSha: string }; observation: { verification?: Observation["verification"] };
  }>(home, request.featureId, check);
  if (caseName === "legacy verifier") delete record.observation.verification;
  else if (caseName === "wrong check bundle") record.observation.verification!.checkFiles[0]!.sha256 = "f".repeat(64);
  else record.expected.integrationSha = git.baseSha;
  const store = new LocalStore(home);
  try {
    const replacement = store.putArtifact(request.featureId, "synthetic-stale-check.json", Buffer.from(JSON.stringify(record)));
    report.checks[0] = { ...check, artifact: replacement.name, sha256: replacement.sha256 };
    const revised = store.putArtifact(request.featureId, "synthetic-stale-integration.json", Buffer.from(JSON.stringify(report)));
    const pending = { ...delivery, evidenceHash: revised.sha256, report: { artifact: revised.name, sha256: revised.sha256 } };
    api.ready(delivery.pull.number);
    await expect(fixture.activities.finish(request, pending, approval(request, pending), signal)).resolves.toMatchObject({
      phase: "BLOCKED", reason: expect.stringMatching(caseName === "wrong integration SHA"
        ? /approved head and base/ : /current verifier/),
    });
    expect(api.behavior.mergeCalls).toBe(0);
    expect(git.branch("main")).toBe(git.baseSha);
  } finally { store.close(); }
}, 15_000);

it("refuses an unexpected branch head, matching PR owned by another operation, and any live API URL", async () => {
  const fixture = await setup("mismatch");
  const delivery = await prepare(fixture);
  fixture.api.ready(delivery.pull.number);
  const other = fixture.git.checkpoint(fixture.git.baseSha, [{ path: "src/other.mjs", content: "export const value = 0;\n" }], "other fixture head");
  move(fixture.git, delivery.pull.head, other, delivery.integrationSha);
  await expect(fixture.activities.finish(fixture.request, delivery, approval(fixture.request, delivery), signal))
    .resolves.toMatchObject({ phase: "BLOCKED", reason: /head or base changed/ });
  expect(fixture.api.behavior.mergeCalls).toBe(0);
  const client = new GitHubFixturePullRequests(fixture.home, fixture.api.origin);
  await expect(client.ensure(fixture.request, "foreign-operation", {
    head: delivery.pull.head, base: "main", headSha: other, baseSha: fixture.git.baseSha, title: "Duplicate",
  }, signal)).rejects.toThrow(/conflicting pull request/);
  expect(fixture.api.behavior.createCalls).toBe(1);
  expect(() => new GitHubFixturePullRequests(fixture.home, "https://api.github.com/")).toThrow(/loopback/);
}, 26_000);
