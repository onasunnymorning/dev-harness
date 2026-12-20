import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DockerFixture } from "@dh/agents/docker";
import { workspaceIdentity } from "@dh/agents/opencode";
import type { Script } from "@dh/agents/scripted";
import { branchFor } from "@dh/delivery";
import { ProjectRepository } from "@dh/delivery/project";
import { Planning } from "@dh/planning";
import { runProjectCheck } from "@dh/quality/project";
import { executionQuery } from "@dh/reporting";
import type { ExecutionStatus } from "@dh/reporting";
import { listReports } from "@dh/reporting/local";
import { LocalStore } from "@dh/storage";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launch, temporal, until } from "../e08/fixture.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const workerMain = join(root, "apps/worker/dist/e09.js");
const identity = { name: "Project Author", email: "author@example.invalid" };
const quick = { id: "quick", argv: ["node", "-e", "setTimeout(() => console.log('quick check'), 3000)"], timeoutMs: 30_000 };
const signal = new AbortController().signal;
let sandbox: string;
let source: string;
let runtime: Awaited<ReturnType<typeof temporal>>;
let image: { digest: string; image: string };
let prepared: string;
let count = 0;

const git = (path: string, ...args: string[]) => execFileSync("git", ["-C", path, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

// This harness is the project under test, including changes that are not committed yet.
beforeAll(async () => {
  sandbox = mkdtempSync(join(tmpdir(), "dh-e09-"));
  source = join(sandbox, "source");
  mkdirSync(source);
  const listed = execFileSync("git", ["-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { encoding: "utf8" });
  for (const path of listed.split("\0").filter(Boolean)) {
    mkdirSync(dirname(join(source, path)), { recursive: true });
    cpSync(join(root, path), join(source, path));
  }
  git(source, "init", "-q", "--object-format=sha256", "--initial-branch=main");
  git(source, "config", "user.name", identity.name);
  git(source, "config", "user.email", identity.email);
  git(source, "add", "-A");
  git(source, "commit", "-qm", "Project base");
  runtime = await temporal();
  prepared = join(sandbox, "prepared");
  const { stdout } = await runtime.cli({ home: prepared }, "repo", "prepare", source);
  const result = JSON.parse(stdout) as { environment: string; image: string };
  image = { digest: result.environment, image: result.image };
}, 600_000);

afterAll(async () => {
  try { await runtime?.close(); } finally { rmSync(sandbox, { recursive: true, force: true }); }
}, 30_000);

/** Record everything in the user's repository: files, index, refs, objects and configuration. */
function fingerprint(path: string): string {
  const hash = createHash("sha256");
  for (const entry of readdirSync(path, { recursive: true, withFileTypes: true }).filter((item) => item.isFile())
    .map((item) => join(item.parentPath, item.name)).sort()) hash.update(entry).update(readFileSync(entry));
  return hash.digest("hex");
}

async function feature(script: Script, checks: object[], repairs = 2) {
  const home = join(sandbox, `home-${++count}`);
  mkdirSync(join(home, "config"), { recursive: true });
  const store = new LocalStore(home);
  const { id } = store.registerRepository(realSource());
  writeFileSync(join(home, "config", "planning-policy.json"), JSON.stringify({
    schemaVersion: 1, limits: { maxActiveMinutes: 20, maxModelSpendUsdCents: 0, maxRepairCycles: 3 },
    allowedStrategies: ["single"], requireAtomicForMultiple: true, requiredChecks: [],
    projects: [{
      repository: id, writablePaths: ["packages/**", "tests/**", "docs/**"],
      protectedPaths: ["packages/contracts/src/redaction.ts"], checks,
    }],
  }));
  const planner = new Planning(store, home, { async propose(input) { return input.draft; } });
  // The execution ID contains only the feature and revision, and every case shares one Temporal server.
  for (let used = 1; used < count; used++) planner.createFeature(id, "Placeholder");
  const created = planner.createFeature(id, "Check the minimum Node version");
  const plan = await planner.generate(planner.openSession(created.id), {
    objective: "Add a minimum Node version helper", scope: ["One helper in the contracts package and its test"], nonGoals: [],
    acceptanceCriteria: [{ id: "AC-01", description: "The helper returns the minimum major version" }, { id: "AC-02", description: "Existing checks still pass" }],
    delivery: { strategy: "single", integrationMode: "direct" },
    workItems: [{ id: "WI-01", title: "Add the helper", dependsOn: [], criteria: ["AC-01", "AC-02"] }],
    testStrategy: ["Run the repository's own typecheck and tests"], risks: [],
    budget: { maxActiveMinutes: 15, maxModelSpendUsdCents: 0, maxRepairCycles: repairs },
  });
  planner.approve(created.id, plan);
  const binding = { featureId: created.id, revision: plan.revision, planHash: plan.planHash, policyHash: plan.policyHash };
  const scriptPath = join(home, "agent.json");
  writeFileSync(scriptPath, JSON.stringify(script));
  const queue = `e09-${count}`;
  const worker = () => launch(process.execPath, [workerMain, home, scriptPath, queue, runtime.address], process.env);
  const handle = runtime.handle(binding);
  return {
    home, store, binding, worker, handle,
    project: new ProjectRepository(home, { id, path: source }),
    branch: branchFor(binding, "WI-01"),
    start: () => runtime.cli({ home }, "run", created.id, "--task-queue", queue),
    status: (ready: (status: ExecutionStatus) => boolean, logs: () => string) =>
      until(() => handle.query<ExecutionStatus>(executionQuery), ready, logs, 240_000),
    reports: () => listReports(store, created.id, plan.revision).map(({ report }) => report),
  };
}

const realSource = () => git(source, "rev-parse", "--show-toplevel");
const helper = "packages/contracts/src/runtime.ts";
const helperTest = "tests/unit/runtime.test.ts";

it("repairs a real type error in a copy of this repository and leaves the source repository unchanged", async () => {
  const before = fingerprint(source);
  const fixed = {
    [helper]: "export const minimumNodeMajor: number = 24;\n",
    [helperTest]: [
      'import { minimumNodeMajor } from "../../packages/contracts/dist/runtime.js";', 'import { expect, it } from "vitest";', "",
      'it("uses the pinned major version", () => { expect(minimumNodeMajor).toBe(24); });', "",
    ].join("\n"),
  };
  const run = await feature({ attempts: [{ files: { ...fixed, [helper]: 'export const minimumNodeMajor: number = "24";\n' } }, { files: fixed }] }, [
    { id: "typecheck", argv: ["pnpm", "typecheck"], timeoutMs: 240_000 },
    { id: "tests", argv: ["pnpm", "test"], timeoutMs: 240_000 },
  ]);
  const worker = run.worker();
  try {
    await run.start();
    const final = await run.status(({ phase }) => ["COMPLETED", "BLOCKED"].includes(phase), worker.logs);
    expect(final).toMatchObject({ phase: "COMPLETED" });
    expect(await run.handle.result()).toMatchObject({ phase: "COMPLETED" });

    const report = run.reports().at(-1)!;
    expect(report.attempts.map(({ checks }) => checks.map(({ id, status }) => [id, status]))).toEqual([
      [["typecheck", "failed"], ["tests", "failed"]], [["typecheck", "passed"], ["tests", "passed"]],
    ]);
    const accepted = report.attempts[1]!;
    expect(report.localBranch).toEqual({ name: run.branch, sha: accepted.sha });
    expect(report.delivery).toBeUndefined();
    expect(report.coverage.map(({ criterionId, checks }) => [criterionId, checks.map(({ id }) => id)]))
      .toEqual([["AC-01", ["typecheck", "tests"]], ["AC-02", ["typecheck", "tests"]]]);
    // There is no reviewer yet, and the report has to say so.
    expect(accepted.review?.advisories).toEqual([expect.objectContaining({ id: "F-NO-REVIEW" })]);

    const [repair] = run.store.listArtifacts(run.binding.featureId, "e09-").filter(({ name }) => name.endsWith("-agent-1.json"));
    const request = JSON.parse(run.store.getArtifact(run.binding.featureId, repair!.name)!.content.toString()) as { role: string; context: string };
    expect(request.role).toBe("repair");
    expect(request.context).toContain("Output of typecheck:");
    expect(request.context).toMatch(/packages\/contracts\/src\/runtime\.ts\(1,\d+\): error TS2322/);

    expect(run.project.branch(run.branch)).toBe(accepted.sha);
    expect(git(run.project.root, "diff", "--name-only", report.baseSha, accepted.sha).split("\n")).toEqual([helper, helperTest]);
    expect(fingerprint(source)).toBe(before);

    const { stdout } = await runtime.cli(run, "report", run.binding.featureId);
    expect(stdout).toContain(`\`${run.branch}\` at \`${accepted.sha}\``);
    expect(stdout).toContain("Nothing was pushed");
    // The printed command is the only step that writes to the user's repository, and only the user runs it.
    const branch = JSON.parse((await runtime.cli(run, "branch", run.binding.featureId)).stdout) as { fetch: string };
    execFileSync("sh", ["-c", branch.fetch], { stdio: "pipe" });
    expect(git(source, "log", "-1", "--format=%an <%ae>", run.branch)).toBe(`${identity.name} <${identity.email}>`);
    expect(git(source, "status", "--porcelain")).toBe("");
    git(source, "branch", "-q", "-D", run.branch);
  } finally { await worker.stop(); run.store.close(); }
}, 500_000);

it.each([
  ["CI configuration", ".github/workflows/ci.yml", "name: Off\n"],
  ["a policy-protected file", "packages/contracts/src/redaction.ts", null],
  ["a dependency manifest", "packages/contracts/package.json", "{}\n"],
  ["a file outside the approved paths", "PLAN.md", "Approved.\n"],
])("stops when the agent changes %s", async (_name, path, content) => {
  const run = await feature({ attempts: [{ files: { "docs/note.md": "Allowed\n", [path]: content } }] }, [quick]);
  const worker = run.worker();
  try {
    await run.start();
    const blocked = await run.status(({ phase }) => phase === "BLOCKED", worker.logs);
    expect(blocked.reason).toContain("The candidate was refused");
    expect(blocked.reason).toContain(path);
    expect(blocked.options).toEqual(["replan", "cancel"]);
    expect(run.project.branch(run.branch)).toBeUndefined();
    expect(run.reports().at(-1)?.attempts).toEqual([]);
    await run.handle.cancel();
    await run.handle.result();
  } finally { await worker.stop(); run.store.close(); }
}, 90_000);

it("recovers after the worker is killed during a check without repeating the candidate", async () => {
  const run = await feature({ attempts: [{ files: { "docs/note.md": "Recovered\n" } }] }, [quick]);
  const docker = new DockerFixture();
  const workspace = workspaceIdentity(run.home, `project-check/${run.binding.featureId}/e08-v1-wi-01-try-0/quick`);
  const first = run.worker();
  let second: ReturnType<typeof run.worker> | undefined;
  try {
    await run.start();
    const container = await until(() => docker.find(workspace), Boolean, first.logs);
    await until(() => docker.running(container!), Boolean, first.logs);
    await first.stop("SIGKILL");
    second = run.worker();
    expect(await run.status(({ phase }) => ["COMPLETED", "BLOCKED"].includes(phase), second.logs)).toMatchObject({ phase: "COMPLETED" });
    await run.handle.result();
    const report = run.reports().at(-1)!;
    expect(report.attempts).toHaveLength(1);
    expect(report.proposals).toHaveLength(1);
    expect(run.project.branch(run.branch)).toBe(report.attempts[0]!.sha);
    expect(git(run.project.root, "for-each-ref", "--format=%(refname)", "refs/heads")).toBe(`refs/heads/${run.branch}`);
    expect(await docker.find(workspace)).toBeUndefined();
  } finally { docker.close(); await first.stop("SIGKILL"); await second?.stop(); run.store.close(); }
}, 120_000);

it("runs checks offline with a read-only system, stops on time and reports its own failures separately", async () => {
  const project = new ProjectRepository(prepared, { id: createHash("sha256").update(realSource()).digest("hex"), path: source });
  const files = project.snapshot(git(source, "rev-parse", "main"));
  const docker = new DockerFixture();
  const check = async (name: string, script: string, timeoutMs = 20_000) => {
    const result = await runProjectCheck(prepared, name, { id: name, argv: ["node", "-e", script], timeoutMs, criteria: ["AC-01"] }, files, image, signal);
    expect(await docker.find(workspaceIdentity(prepared, `project-check/${name}`))).toBeUndefined();
    return result;
  };
  try {
    const isolation = await check("isolation", `
      const fs = require("node:fs"), net = require("node:net");
      const writable = (path) => { try { fs.writeFileSync(path, "x"); return true; } catch { return false; } };
      const socket = net.connect({ host: "1.1.1.1", port: 443, timeout: 1500 });
      const done = (online) => { console.log(JSON.stringify({ online, system: writable("/opt/project/x"), runner: writable("/opt/dh/runner.mjs"),
        workspace: writable("/workspace/x"), uid: process.getuid(), docker: fs.existsSync("/var/run/docker.sock"),
        secrets: Object.keys(process.env).sort() })); process.exit(0); };
      socket.on("connect", () => done(true)).on("error", () => done(false)).on("timeout", () => done(false));
    `);
    expect(isolation.status).toBe("passed");
    expect(JSON.parse(isolation.log)).toEqual({
      online: false, system: false, runner: false, workspace: true, uid: 1000, docker: false,
      secrets: ["CI", "HOME", "LANG", "NO_COLOR", "PATH"],
    });
    expect(await check("stall", "console.log('started'); setInterval(() => {}, 1000)", 2_500))
      .toMatchObject({ status: "timeout", exitCode: null, log: "started\n" });
    expect(await check("failing", "console.error('API_KEY=CHECK_CANARY'); process.exit(3)"))
      .toMatchObject({ status: "failed", exitCode: 3, log: "API_KEY=[redacted]\n" });
    expect(await check("memory", "const all = []; for (;;) all.push(Buffer.alloc(64 * 1024 * 1024, 1));"))
      .toMatchObject({ status: "infrastructure", exitCode: null });
    const noisy = await check("noisy", "for (let i = 0; i < 200000; i++) console.log('line ' + i)");
    expect(noisy).toMatchObject({ status: "passed", truncated: true });
    expect(noisy.log).toMatch(/^line 0\n[^]*\[output omitted\]\n[^]*line 199999\n$/);
  } finally { docker.close(); }
}, 120_000);

// The remaining cases commit to the source repository, so they run last.
it("stops without a branch when the user commits to the base during a run", async () => {
  const run = await feature({ attempts: [{ files: { "docs/note.md": "Based on old code\n" } }] }, [quick]);
  const worker = run.worker();
  try {
    await run.start();
    await run.status(({ phase }) => phase === "VALIDATING", worker.logs);
    writeFileSync(join(source, "docs", "user-work.md"), "Committed by the user\n");
    git(source, "add", "-A");
    git(source, "commit", "-qm", "User work");
    const blocked = await run.status(({ phase }) => ["COMPLETED", "BLOCKED"].includes(phase), worker.logs);
    expect(blocked).toMatchObject({ phase: "BLOCKED", reason: "The repository base changed since approval.", options: ["replan", "cancel"] });
    expect(run.project.branch(run.branch)).toBeUndefined();
    await run.handle.cancel();
    await run.handle.result();
  } finally { await worker.stop(); run.store.close(); }
}, 90_000);

it("refuses to start when the base has no prepared check image", async () => {
  writeFileSync(join(source, "pnpm-lock.yaml"), readFileSync(join(source, "pnpm-lock.yaml"), "utf8") + `# ${sandbox}\n`);
  git(source, "add", "-A");
  git(source, "commit", "-qm", "Change the lockfile");
  const run = await feature({ attempts: [{ files: { "docs/note.md": "Not prepared\n" } }] }, [quick]);
  const worker = run.worker();
  try {
    await run.start();
    await expect(run.handle.result()).rejects.toMatchObject({ cause: { cause: { message: expect.stringMatching(/no prepared check image.*dh repo prepare/) } } });
    expect(run.reports()).toEqual([]);
  } finally { await worker.stop(); run.store.close(); }
}, 60_000);
