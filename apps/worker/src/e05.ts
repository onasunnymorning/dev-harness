import { fileURLToPath } from "node:url";
import { ApplicationFailure, Context } from "@temporalio/activity";
import { DefaultLogger, NativeConnection, Runtime, Worker } from "@temporalio/worker";
import { qualityActivities } from "@dh/quality/activities";
import { openQualityFixture } from "@dh/quality/fixture";
import type { ArtifactRef, Attempt, CheckResult, Finding, QualityResult, Run, RunRequest } from "@dh/quality";

const [home, fixturePath, taskQueue, address = "127.0.0.1:7233"] = process.argv.slice(2);
if (!home || !fixturePath || !taskQueue || !/^127\.0\.0\.1:[0-9]+$/.test(address)) {
  throw new Error("Usage: pnpm e05:worker <harness-home> <fixture-directory> <task-queue> [127.0.0.1:port]");
}
const fixture = openQualityFixture(fixturePath);
const implementation = qualityActivities(home, fixture, { persistentFailure: process.env.DH_E05_PERSISTENT_FAILURE === "1" });

async function heartbeat<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const context = Context.current();
  context.heartbeat();
  const interval = setInterval(() => context.heartbeat(), 250);
  try { return await fn(context.cancellationSignal); } finally { clearInterval(interval); }
}

Runtime.install({ logger: new DefaultLogger("WARN") });
const connection = await NativeConnection.connect({ address });
try {
  const worker = await Worker.create({
    connection, taskQueue,
    shutdownGraceTime: "3 seconds",
    shutdownForceTime: "8 seconds",
    workflowsPath: fileURLToPath(new URL("./e05-workflow.js", import.meta.url)),
    activities: {
      async load(request: RunRequest) {
        try { return await heartbeat(() => implementation.load(request)); }
        catch (error) { throw ApplicationFailure.nonRetryable(error instanceof Error ? error.message : "Invalid quality input"); }
      },
      propose(run: Run, number: number, previous: Attempt | null) {
        return heartbeat((signal) => implementation.propose(run, number, previous ?? undefined, signal));
      },
      checks(run: Run, number: number, sha: string) {
        return heartbeat((signal) => implementation.checks(run, number, sha, signal));
      },
      review(run: Run, number: number, sha: string, checks: CheckResult[], prior: Finding[]) {
        return heartbeat((signal) => implementation.review(run, number, sha, checks, prior, signal));
      },
      accept(run: Run, attempt: Attempt) {
        return heartbeat((signal) => implementation.accept(run, attempt, signal));
      },
      report(run: Run, attempts: Attempt[], status: QualityResult["status"], reason?: string, acceptance?: ArtifactRef) {
        return heartbeat(() => implementation.report(run, attempts, status, reason, acceptance));
      },
    },
  });
  console.log("offline E05 worker ready");
  await worker.run();
} finally {
  await connection.close();
}
