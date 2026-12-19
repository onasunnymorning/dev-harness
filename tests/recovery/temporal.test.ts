import { Client, Connection } from "@temporalio/client";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

async function availablePort(): Promise<number> {
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
  await new Promise<void>((resolve, reject) =>
    listener.close((error) => error ? reject(error) : resolve()),
  );
  return address.port;
}

async function startDevServer(homePath: string, port: number) {
  const script = fileURLToPath(new URL("../../scripts/temporal-dev.sh", import.meta.url));
  const child = spawn("sh", [script], {
    env: { ...process.env, DH_HOME: homePath, DH_TEMPORAL_PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk: Buffer) => { logs = (logs + chunk.toString()).slice(-4_000); });
  }
  const closed = once(child, "close");
  // Attach a handler now for early spawn errors. Consumers still await closed.
  void closed.catch(() => {});
  async function stop(): Promise<void> {
    child.kill("SIGTERM");
    const force = setTimeout(() => child.kill("SIGKILL"), 4_000);
    try {
      await closed;
    } finally {
      clearTimeout(force);
    }
  }
  try {
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
      try {
        const connection = await Connection.connect({ address: `127.0.0.1:${port}`, connectTimeout: "500ms" });
        return { connection, stop };
      } catch {
        await delay(100);
      }
    }
    throw new Error(`Local Temporal server did not become ready.\n${logs}`);
  } catch (error) {
    await stop();
    throw error;
  }
}

it("finds the same pending workflow execution after the development server restarts", async () => {
  const homePath = mkdtempSync(join(tmpdir(), "dh-temporal-"));
  try {
    const port = await availablePort();
    const first = await startDevServer(homePath, port);
    const workflowId = "foundation-persistence-probe";
    let runId: string;
    try {
      const client = new Client({ connection: first.connection });
      const handle = await first.connection.withDeadline(Date.now() + 5_000, () =>
        client.workflow.start("foundationPersistenceProbe", {
          workflowId,
          taskQueue: "foundation-no-worker",
        }),
      );
      runId = handle.firstExecutionRunId;
    } finally {
      try { await first.connection.close(); } finally { await first.stop(); }
    }

    const restarted = await startDevServer(homePath, port);
    try {
      const client = new Client({ connection: restarted.connection });
      const execution = await restarted.connection.withDeadline(Date.now() + 5_000, () =>
        client.workflow.getHandle(workflowId).describe(),
      );
      expect(execution.runId).toBe(runId);
      expect(execution.status.name).toBe("RUNNING");
    } finally {
      try { await restarted.connection.close(); } finally { await restarted.stop(); }
    }
  } finally {
    rmSync(homePath, { recursive: true, force: true });
  }
}, 48_000);
