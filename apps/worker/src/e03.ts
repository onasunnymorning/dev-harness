import { fileURLToPath } from "node:url";
import { Context, CancelledFailure } from "@temporalio/activity";
import { DefaultLogger, NativeConnection, Runtime, Worker } from "@temporalio/worker";
import { OpenCodeFixtureAgent } from "@dh/agents/opencode";
import type { AgentRequest } from "@dh/agents";

const [homePath, taskQueue, address = "127.0.0.1:7233"] = process.argv.slice(2);
if (!homePath || !taskQueue || !/^127\.0\.0\.1:[0-9]+$/.test(address)) {
  throw new Error("Usage: pnpm e03:worker <harness-home> <task-queue> [127.0.0.1:port]");
}
const agent = new OpenCodeFixtureAgent(homePath, { responseDelayMs: Number(process.env.DH_E03_FIXTURE_DELAY_MS ?? "0") });
Runtime.install({ logger: new DefaultLogger("WARN") });
const connection = await NativeConnection.connect({ address });
try {
  const worker = await Worker.create({
    connection, taskQueue,
    shutdownGraceTime: "3 seconds",
    shutdownForceTime: "8 seconds",
    workflowsPath: fileURLToPath(new URL("./e03-workflow.js", import.meta.url)),
    activities: {
      async executeOfflineOpenCode(request: AgentRequest) {
        const context = Context.current();
        context.heartbeat();
        const interval = setInterval(() => context.heartbeat(), 250);
        try {
          const result = await agent.execute(request, (event) => {
            context.heartbeat({ kind: event.kind });
            console.log(`offline fixture ${event.kind}`);
          }, context.cancellationSignal);
          if (result.status === "cancelled") throw new CancelledFailure("Offline fixture cancelled", [result.evidence]);
          return result;
        } finally {
          clearInterval(interval);
        }
      },
    },
  });
  console.log("offline OpenCode worker ready");
  await worker.run();
} finally {
  await connection.close();
}
