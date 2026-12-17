import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { AgentRequest, AgentResult } from "@dh/agents";
import { Planning } from "@dh/planning";
import type { Draft, ModelRoute, ModelRouting, PublishedPlan } from "@dh/planning";
import { RoutedCodingAgent } from "@dh/providers";
import type { Endpoints } from "@dh/providers";
import { LocalStore } from "@dh/storage";
import { Client, Connection } from "@temporalio/client";

export const replacement = "export const value = 2;\n";
export const restored = [{ path: "src/value.ts", content: replacement }];
const source = { files: [{ path: "src/value.ts", content: "export const value = 1;\n" }] };
const base = { tools: true, inputLimit: 32_768, outputLimit: 512 };
const price = { input: 1_000_000, output: 4_000_000 };
export const openai = { ...base, id: "openai", provider: "openai", model: "mock-gpt", price } as const satisfies ModelRoute;
export const anthropic = { ...base, id: "anthropic", provider: "anthropic", model: "mock-claude", price } as const satisfies ModelRoute;
export const ollama = {
  ...base, outputLimit: 2048, id: "ollama", provider: "ollama", model: "qwen3:4b-instruct-2507-q4_K_M",
  digest: "0edcdef34593eac1aa2be9c7d06c432dcf81945adca5eca2f27662c18f168ba0",
} as const satisfies ModelRoute;
export const liveOllama = process.env.DH_TEST_OLLAMA_FIXTURE === "cpu" ? {
  ...ollama, outputLimit: 512, model: "qwen3.5:2b-q4_K_M",
  digest: "1e2d21a4f03ab9e4a9c1976a4b7e88f21de61d65f2c5485d8fde8942be73f1e7",
} as const satisfies ModelRoute : ollama;

type Config = {
  routes: ModelRoute[]; fallback?: boolean; allowed?: string[]; requests?: number; cents?: number; approve?: boolean;
};
export async function scenario(options: Config) {
  const root = mkdtempSync(join(tmpdir(), "dh-e07-"));
  const home = join(root, "harness");
  const repo = join(root, "fixture");
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", [
    "-C", repo, "-c", "core.hooksPath=/dev/null", "-c", "user.name=E07 fixture", "-c", "user.email=fixture@example.invalid",
    ...args,
  ], { env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }, stdio: "pipe" });
  git("init", "-q", "--initial-branch=main", "--template=");
  git("commit", "-qm", "Synthetic fixture base", "--allow-empty");
  const store = new LocalStore(home);
  try {
    const repository = store.registerRepository(repo);
    const planning = new Planning(store, home, { async propose(input) { return input.draft; } });
    const feature = planning.createFeature(repository.id, "Set a synthetic fixture value");
    const routeIds = options.routes.map(({ id }) => id);
    const modelRouting: ModelRouting = {
      maxRequests: options.requests ?? 8,
      routes: options.routes,
      roles: {
        implementer: { alias: "code", routes: routeIds, fallback: options.fallback ?? false },
        repair: { alias: "code", routes: routeIds, fallback: options.fallback ?? false },
      },
      cloud: options.allowed?.length ? [{ repository: repository.id, routes: options.allowed }] : [],
    };
    const policyPath = join(home, "config", "planning-policy.json");
    mkdirSync(join(home, "config"), { recursive: true });
    const writePolicy = (routing: ModelRouting) => writeFileSync(policyPath, JSON.stringify({
      schemaVersion: 1, limits: { maxActiveMinutes: 10, maxModelSpendUsdCents: 100, maxRepairCycles: 3 },
      allowedStrategies: ["single"], requireAtomicForMultiple: true, requiredChecks: [], modelRouting: routing,
    }));
    writePolicy(modelRouting);
    const draft: Draft = {
      objective: "Set the synthetic fixture value to two", scope: ["Synthetic source file"], nonGoals: ["Live cloud access"],
      acceptanceCriteria: [{ id: "AC-01", description: "The exported value equals 2" }],
      delivery: { strategy: "single", integrationMode: "direct" },
      workItems: [{ id: "WI-01", title: "Edit the fixture", dependsOn: [], criteria: ["AC-01"] }],
      testStrategy: ["Check exact recovered source"], risks: [],
      budget: { maxActiveMinutes: 4, maxModelSpendUsdCents: options.cents ?? 100, maxRepairCycles: 3 },
    };
    const result = await planning.generate(planning.openSession(feature.id), draft);
    const approval: PublishedPlan = { revision: result.revision, planHash: result.planHash, policyHash: result.policyHash };
    if (options.approve !== false) planning.approve(feature.id, approval);
    const request: AgentRequest = {
      featureId: feature.id, planRevision: result.revision, workItemId: "WI-01", attempt: 0,
      workspaceId: "workspace", baseSha: result.plan.repository.baseSha, role: "implementer",
      model: { provider: "alias", id: "code" },
      context: 'First call the write tool with arguments {"path":"src/value.ts","content":"export const value = 2;\\n"}. After the tool reports success, reply Done.',
      criteria: ["The exported value equals 2"], allowedWrites: ["src/value.ts"], source,
      budget: { maxRequests: 4, timeoutMs: 45_000 },
    };
    return {
      home, request, approval, markdown: result.markdown, modelRouting, writePolicy,
      agent: (endpoints: Endpoints) => new RoutedCodingAgent(home, approval, endpoints),
      approve: () => planning.approve(feature.id, approval),
      close: () => { store.close(); rmSync(root, { recursive: true, force: true }); },
    };
  } catch (error) {
    store.close();
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

function launch(command: string, args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  const closed = once(child, "close");
  void closed.catch(() => {});
  let output = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8").on("data", (chunk: string) => { output = (output + chunk).slice(-8_000); });
  }
  return {
    output: () => output,
    async stop(signal: NodeJS.Signals = "SIGTERM") {
      child.kill(signal);
      const timer = setTimeout(() => child.kill("SIGKILL"), 8_000);
      try { await closed; } finally { clearTimeout(timer); }
    },
  };
}

async function poll<T>(sample: () => Promise<T>, logs: () => string): Promise<T> {
  for (let i = 0; i < 80; i++) {
    try { return await sample(); } catch { await delay(100); }
  }
  throw new Error(`Unable to start E07 Temporal fixture. ${logs()}`);
}

export async function temporalFixture() {
  const root = mkdtempSync(join(tmpdir(), "dh-e07-temporal-"));
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const port = listener.address();
  if (!port || typeof port === "string") throw new Error("Temporal fixture port unavailable");
  listener.close();
  const address = `127.0.0.1:${port.port}`;
  const temporal = launch("sh", [fileURLToPath(new URL("../../scripts/temporal-dev.sh", import.meta.url))], {
    ...process.env, DH_HOME: root, DH_TEMPORAL_PORT: String(port.port),
  });
  const workers = new Set<ReturnType<typeof launch>>();
  let connection: Connection;
  try {
    connection = await poll(() => Connection.connect({ address, connectTimeout: "500ms" }), temporal.output);
  } catch (error) {
    await temporal.stop();
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
  const client = new Client({ connection });
  return {
    startWorker(env: NodeJS.ProcessEnv, home: string, queue: string) {
      const worker = launch(process.execPath, [
        fileURLToPath(new URL("../../apps/worker/dist/e07.js", import.meta.url)), home, queue, address,
      ], { ...process.env, ...env });
      workers.add(worker);
      return worker;
    },
    start(s: Pick<Awaited<ReturnType<typeof scenario>>, "approval" | "request">, queue: string) {
      return client.workflow.start<(run: { approval: PublishedPlan; request: AgentRequest }) => Promise<AgentResult>>("RoutedModelWorkflow", {
        taskQueue: queue, workflowId: queue, args: [{ approval: s.approval, request: s.request }],
        workflowExecutionTimeout: "180 seconds",
      });
    },
    async close() {
      try { await Promise.all([...workers].map((worker) => worker.stop())); } finally {
        try { await connection.close(); } finally {
          await temporal.stop();
          rmSync(root, { recursive: true, force: true });
        }
      }
    },
  };
}
