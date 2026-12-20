import { fileURLToPath } from "node:url";
import { ApplicationFailure, Context } from "@temporalio/activity";
import { DefaultLogger, NativeConnection, Runtime, Worker } from "@temporalio/worker";
import type { Delivery, DeliveryRequest, MergeApproval } from "@dh/delivery";
import { deliveryEvidenceFailure } from "@dh/delivery";
import { deliveryActivities, DeliveryEvidenceFailure } from "@dh/delivery/activities";
import { DisposableGit } from "@dh/delivery/git";

const [home, fixturePath, apiUrl, taskQueue, address = "127.0.0.1:7233"] = process.argv.slice(2);
if (!home || !fixturePath || !apiUrl || !taskQueue || !/^127\.0\.0\.1:[0-9]+$/.test(address)) {
  throw new Error("Usage: pnpm e06:worker <harness-home> <fixture-directory> <mock-api-url> <task-queue> [127.0.0.1:port]");
}
const git = DisposableGit.open(fixturePath);
const implementation = deliveryActivities(home, git, apiUrl, {
  holdAfterBranch: process.env.DH_E06_HOLD_AFTER_BRANCH === "1", attempt: () => Context.current().info.attempt,
});

async function heartbeat<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const context = Context.current();
  context.heartbeat();
  const interval = setInterval(() => context.heartbeat(), 250);
  try {
    return await fn(context.cancellationSignal);
  } catch (error) {
    if (error instanceof DeliveryEvidenceFailure) throw ApplicationFailure.nonRetryable(error.message, deliveryEvidenceFailure);
    throw error;
  } finally { clearInterval(interval); }
}

Runtime.install({ logger: new DefaultLogger("WARN") });
const connection = await NativeConnection.connect({ address });
try {
  const worker = await Worker.create({
    connection, taskQueue,
    shutdownGraceTime: "3 seconds",
    shutdownForceTime: "8 seconds",
    workflowsPath: fileURLToPath(new URL("./e06-workflow.js", import.meta.url)),
    activities: {
      deliver(request: DeliveryRequest) {
        return heartbeat((signal) => implementation.deliver(request, signal));
      },
      finish(request: DeliveryRequest, delivery: Delivery, approval: MergeApproval) {
        return heartbeat((signal) => implementation.finish(request, delivery, approval, signal));
      },
    },
  });
  console.log("offline E06 worker ready");
  await worker.run();
} finally { await connection.close(); }
