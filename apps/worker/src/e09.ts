import { fileURLToPath } from "node:url";
import { DefaultLogger, NativeConnection, Runtime, Worker } from "@temporalio/worker";
import { projectActivities } from "./e09-activities.js";
import { readScript, ScriptedAgent } from "@dh/agents/scripted";

const [home, script, taskQueue, address = "127.0.0.1:7233"] = process.argv.slice(2);
if (!home || !script || !taskQueue || !/^127\.0\.0\.1:[0-9]+$/.test(address)) {
  throw new Error("Usage: pnpm e09:worker <harness-home> <agent-script.json> <task-queue> [127.0.0.1:port]");
}
const activities = projectActivities(home, new ScriptedAgent(home, readScript(script)));
Runtime.install({ logger: new DefaultLogger("WARN") });
const connection = await NativeConnection.connect({ address });
try {
  const worker = await Worker.create({
    connection, taskQueue, shutdownGraceTime: "3 seconds", shutdownForceTime: "8 seconds",
    workflowsPath: fileURLToPath(new URL("./e08-workflow.js", import.meta.url)),
    activities,
  });
  console.log("E09 project worker ready with a scripted agent");
  await worker.run();
} finally { await connection.close(); }
