import { fileURLToPath } from "node:url";
import { DefaultLogger, NativeConnection, Runtime, Worker } from "@temporalio/worker";
import { DisposableGit } from "@dh/delivery/git";
import { executionActivities } from "./e08-activities.js";

const [home, fixturePath, mockApi, taskQueue, address = "127.0.0.1:7233"] = process.argv.slice(2);
const ollamaOrigin = process.env.DH_OLLAMA_ORIGIN;
if (!home || !fixturePath || !mockApi || !taskQueue || !ollamaOrigin || !/^127\.0\.0\.1:[0-9]+$/.test(address)) {
  throw new Error("Usage: DH_OLLAMA_ORIGIN=http://127.0.0.1:11447 pnpm e08:worker <harness-home> <fixture-directory> <mock-api-url> <task-queue> [127.0.0.1:port]");
}
const hold = process.env.DH_E08_HOLD;
const activities = executionActivities(home, DisposableGit.open(fixturePath), mockApi, {
  ollamaOrigin, ...((hold === "checkpoint" || hold === "notification") && { hold }),
});
Runtime.install({ logger: new DefaultLogger("WARN") });
const connection = await NativeConnection.connect({ address });
try {
  const worker = await Worker.create({
    connection, taskQueue, shutdownGraceTime: "3 seconds", shutdownForceTime: "8 seconds",
    workflowsPath: fileURLToPath(new URL("./e08-workflow.js", import.meta.url)),
    activities,
  });
  console.log("E08 reporting and delivery worker ready");
  await worker.run();
} finally { await connection.close(); }
