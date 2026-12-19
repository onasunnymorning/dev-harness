import { fileURLToPath } from "node:url";
import { CancelledFailure, Context } from "@temporalio/activity";
import { DefaultLogger, NativeConnection, Runtime, Worker } from "@temporalio/worker";
import { RoutedCodingAgent } from "@dh/providers";
import type { Endpoints } from "@dh/providers";
import type { ModelRun } from "./e07-workflow.js";

const [home, taskQueue, address = "127.0.0.1:7233"] = process.argv.slice(2);
if (!home || !taskQueue || !/^127\.0\.0\.1:[0-9]+$/.test(address)) {
  throw new Error("Usage: pnpm e07:worker <harness-home> <task-queue> [127.0.0.1:port]");
}
const endpoints: Endpoints = {};
if (process.env.DH_OLLAMA_ORIGIN) endpoints.ollama = { origin: process.env.DH_OLLAMA_ORIGIN };
if (process.env.DH_OPENAI_MOCK_ORIGIN) {
  endpoints.openai = { origin: process.env.DH_OPENAI_MOCK_ORIGIN, mockKey: process.env.DH_OPENAI_MOCK_KEY ?? "" };
}
if (process.env.DH_ANTHROPIC_MOCK_ORIGIN) {
  endpoints.anthropic = { origin: process.env.DH_ANTHROPIC_MOCK_ORIGIN, mockKey: process.env.DH_ANTHROPIC_MOCK_KEY ?? "" };
}
Runtime.install({ logger: new DefaultLogger("WARN") });
const connection = await NativeConnection.connect({ address });
try {
  const worker = await Worker.create({
    connection, taskQueue, shutdownGraceTime: "3 seconds", shutdownForceTime: "8 seconds",
    workflowsPath: fileURLToPath(new URL("./e07-workflow.js", import.meta.url)),
    activities: {
      async executeModel(run: ModelRun) {
        const context = Context.current();
        context.heartbeat();
        const timer = setInterval(() => context.heartbeat(), 250);
        try {
          const agent = new RoutedCodingAgent(home, run.approval, endpoints);
          const result = await agent.execute(run.request, (event) => context.heartbeat({ kind: event.kind }), context.cancellationSignal);
          if (result.status === "cancelled") throw new CancelledFailure("Model attempt cancelled", [result.evidence]);
          return result;
        } finally {
          clearInterval(timer);
        }
      },
    },
  });
  console.log("Routed model worker ready");
  await worker.run();
} finally {
  await connection.close();
}
