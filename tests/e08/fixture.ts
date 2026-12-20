import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client, Connection } from "@temporalio/client";
import type { Binding } from "@dh/delivery";
import { DisposableGit } from "@dh/delivery/git";
import { Planning } from "@dh/planning";
import { LocalStore } from "@dh/storage";
import { executionId } from "@dh/reporting";
import { liveOllama } from "../e07/fixture.js";
import { mockGitHub } from "../e06/mock-github.js";

const workerMain = fileURLToPath(new URL("../../apps/worker/dist/e08.js", import.meta.url));
const cliMain = fileURLToPath(new URL("../../apps/cli/dist/main.js", import.meta.url));
const serverScript = fileURLToPath(new URL("../../scripts/temporal-dev.sh", import.meta.url));
const exec = promisify(execFile);
const original = [
  "export function summarize(input) {",
  "  const counts = {};",
  '  for (const line of input.split("\\n")) {',
  "    if (!line.trim()) continue;",
  "    const { level } = JSON.parse(line);",
  "    counts[level] = (counts[level] ?? 0) + 1;",
  "  }",
  "  return counts;",
  "}",
  "",
].join("\n");
const cli = [
  'import { readFileSync } from "node:fs";',
  'import { summarize } from "./summary.mjs";',
  'process.stdout.write(JSON.stringify(summarize(readFileSync(0, "utf8"))) + "\\n");',
  "",
].join("\n");
function checkSource(badCheck: boolean) {
  return [
    'import assert from "node:assert/strict";',
    'export default async function check({ call, run, log }) {',
    '  async function summarize(input) {',
    '    const result = await call("src/summary.mjs", "summarize", [input]);',
    '    assert.equal(result.exitCode, 0, result.stderr);',
    '    return JSON.parse(result.stdout);',
    '  }',
    '  const values = [JSON.stringify({ level: "info" }), JSON.stringify({ level: "warn" })];',
    '  assert.deepEqual(await summarize(values.join("\\n")), { info: 1, warn: 1 });',
    '  assert.deepEqual(await summarize([values[0], "{invalid", values[0], "", values[1]].join("\\n")), { info: 2, warn: 1 });',
    '  assert.deepEqual(await summarize("broken\\n\\n{"), {});',
    '  const cli = await run("src/cli.mjs", [values[0], "broken", values[0]].join("\\n"));',
    '  assert.equal(cli.exitCode, 0, cli.stderr);',
    '  assert.deepEqual(JSON.parse(cli.stdout), { info: 2 });',
    '  log("All JSON Lines parsing checks passed");',
    ...(badCheck ? ['  throw new Error("fixture-check-rejected");'] : []),
    '}', "",
  ].join("\n");
}

function launch(command: string, args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (chunk: string) => {
    output = (output + chunk).slice(-16_000);
  });
  child.on("error", (error) => { output += error.message; });
  const done = once(child, "close");
  void done.catch(() => {});
  return {
    logs: () => output,
    async stop(signal: NodeJS.Signals = "SIGTERM") {
      child.kill(signal);
      const timer = setTimeout(() => child.kill("SIGKILL"), 8_000);
      try { await done; } finally { clearTimeout(timer); }
    },
  };
}

export async function until<T>(sample: () => T | Promise<T>, ready: (value: T) => boolean, logs = () => "", timeout = 25_000) {
  const deadline = Date.now() + timeout;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await sample();
      if (ready(value)) return value;
      last = value;
    } catch (error) { last = error; }
    await delay(100);
  }
  throw new Error(`Timed out waiting for E08 fixture. ${logs()}`, { cause: last });
}

export async function fixture(options: { minutes?: number; badCheck?: boolean; protectedCheck?: boolean; repair?: number; approve?: boolean; scope?: string[] } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "dh-e08-"));
  const home = join(directory, "harness");
  const checks = checkSource(options.badCheck ?? false);
  const git = DisposableGit.create(join(directory, "repo"), [
    { path: "src/summary.mjs", content: original },
    { path: "src/cli.mjs", content: cli },
    { path: "src/check.mjs", content: checks },
  ]);
  const store = new LocalStore(home);
  const associated = store.registerRepository(git.root);
  const planner = new Planning(store, home, { async propose(input) { return input.draft; } });
  const feature = planner.createFeature(associated.id, "Keep valid JSON Lines when a line is malformed");
  const policyPath = join(home, "config", "planning-policy.json");
  mkdirSync(join(home, "config"), { recursive: true });
  writeFileSync(policyPath, JSON.stringify({
    schemaVersion: 1,
    limits: { maxActiveMinutes: 10, maxModelSpendUsdCents: 0, maxRepairCycles: 3 },
    allowedStrategies: ["single"], requireAtomicForMultiple: true,
    requiredChecks: [{
      id: "integration", command: "node src/check.mjs",
      execution: { argv: ["node", options.protectedCheck ? "src/summary.mjs" : "src/check.mjs"], timeoutMs: 4_000, criteria: ["AC-01", "AC-02"] },
    }],
    modelRouting: {
      maxRequests: 24, routes: [liveOllama], cloud: [],
      roles: {
        implementer: { alias: "code", routes: ["ollama"], fallback: false },
        repair: { alias: "code", routes: ["ollama"], fallback: false },
      },
    },
  }));
  const view = await planner.generate(planner.openSession(feature.id), {
    objective: "In summarize, skip malformed JSON lines and still count every valid line by its level",
    scope: options.scope ?? ["Use a try/catch around JSON.parse for each line so later valid lines still contribute", "Keep the current summarize(input) export and existing valid output"],
    nonGoals: ["Changing the CLI or its required tests", "Streaming input"],
    acceptanceCriteria: [
      { id: "AC-01", description: "Valid JSON lines keep their existing counts by level" },
      { id: "AC-02", description: "Malformed and blank lines are skipped, including before valid rows" },
    ],
    delivery: { strategy: "single", integrationMode: "direct" },
    workItems: [{ id: "WI-01", title: "Recover from malformed lines", dependsOn: [], criteria: ["AC-01", "AC-02"] }],
    testStrategy: ["Run the approved JavaScript assertions against the candidate"],
    risks: ["The CLI still buffers its input"],
    budget: { maxActiveMinutes: options.minutes ?? 4, maxModelSpendUsdCents: 0, maxRepairCycles: options.repair ?? 2 },
  });
  const binding: Binding = { featureId: feature.id, revision: view.revision, planHash: view.planHash, policyHash: view.policyHash };
  if (options.approve !== false) planner.approve(feature.id, binding);
  const api = await mockGitHub(git);
  return {
    binding, directory, home, store, git, api, baseline: { original, cli, checks },
    async close() { await api.close(); store.close(); rmSync(directory, { recursive: true, force: true }); },
  };
}

export async function temporal() {
  const directory = mkdtempSync(join(tmpdir(), "dh-e08-temporal-"));
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const port = listener.address();
  if (!port || typeof port === "string") throw new Error("Could not allocate Temporal fixture port");
  await new Promise<void>((resolve) => listener.close(() => resolve()));
  const address = `127.0.0.1:${port.port}`;
  const startServer = () => launch("sh", [serverScript], { ...process.env, DH_HOME: directory, DH_TEMPORAL_PORT: String(port.port) });
  let server = startServer();
  const connect = () => until(() => Connection.connect({ address, connectTimeout: "500ms" }), () => true, server.logs);
  let connection: Connection;
  try { connection = await connect(); }
  catch (error) {
    try { await server.stop(); } finally { rmSync(directory, { recursive: true, force: true }); }
    throw error;
  }
  const workers: ReturnType<typeof launch>[] = [];
  const client = () => new Client({ connection });
  return {
    address,
    async restart() {
      await connection.close();
      await server.stop();
      server = startServer();
      connection = await connect();
    },
    worker(s: Awaited<ReturnType<typeof fixture>>, taskQueue: string, hold?: string) {
      const worker = launch(process.execPath, [workerMain, s.home, s.git.root, s.api.origin, taskQueue, address],
        { ...process.env, DH_E08_HOLD: hold ?? "" });
      workers.push(worker);
      return worker;
    },
    handle(binding: Binding) { return client().workflow.getHandle(executionId(binding)); },
    async start(binding: Binding, taskQueue: string) {
      return client().workflow.start("ReportedFeatureWorkflow", {
        taskQueue, workflowId: executionId(binding), workflowExecutionTimeout: "5 minutes", args: [binding],
      });
    },
    cli(s: Awaited<ReturnType<typeof fixture>>, ...args: string[]) {
      return exec(process.execPath, [cliMain, ...args], { env: { ...process.env, DH_HOME: s.home, DH_TEMPORAL_ADDRESS: address } });
    },
    async close() {
      try { await Promise.all(workers.map((worker) => worker.stop())); } finally {
        try { await connection.close(); } finally {
          await server.stop();
          rmSync(directory, { recursive: true, force: true });
        }
      }
    },
  };
}
