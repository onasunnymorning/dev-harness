import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DefaultLogger, NativeConnection, Runtime, Worker } from "@temporalio/worker";
import { makeActivities } from "@dh/orchestration/activities";
import { openFixture } from "@dh/orchestration/fixture";

const [fixturePath, taskQueue, address = "127.0.0.1:7233"] = process.argv.slice(2);
if (!fixturePath || !taskQueue || !/^127\.0\.0\.1:[0-9]+$/.test(address)) {
  throw new Error("Usage: pnpm e02:worker <fixture-directory> <task-queue> [127.0.0.1:port]");
}
const mockDelayMs = Number(process.env.DH_E02_MOCK_DELAY_MS ?? "10");
if (!Number.isInteger(mockDelayMs) || mockDelayMs < 0 || mockDelayMs > 10_000) {
  throw new Error("Fixture mock delay must be an integer between 0 and 10000 ms");
}

const fixture = openFixture(fixturePath);
Runtime.install({ logger: new DefaultLogger("WARN") });
const connection = await NativeConnection.connect({ address });
try {
  const worker = await Worker.create({
    connection, taskQueue,
    shutdownGraceTime: "3 seconds",
    shutdownForceTime: "8 seconds",
    workflowsPath: fileURLToPath(import.meta.resolve("@dh/orchestration/workflows")),
    activities: makeActivities(fixture, join(fixture.root, "harness"), {
      mockDelayMs,
      holdAfterPublish: process.env.DH_E02_HOLD_AFTER_PUBLISH === "1",
      alwaysFail: process.env.DH_E02_ALWAYS_FAIL === "1",
    }),
  });
  console.log("fixture worker ready");
  await worker.run();
} finally {
  await connection.close();
}
