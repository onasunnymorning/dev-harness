import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DockerFixture } from "@dh/agents/docker";
import { workspaceIdentity } from "@dh/agents/opencode";
import type { SourceFile } from "@dh/agents";
import { checkExecutionSchema } from "@dh/planning";
import { z } from "zod";
import { checkStatus } from "./contracts.js";
import type { CheckDefinition } from "./contracts.js";

const observationSchema = z.strictObject({
  status: checkStatus, exitCode: z.int().nonnegative().nullable(), log: z.string().max(8192), truncated: z.boolean(),
});
export type Observation = z.infer<typeof observationSchema>;
const infrastructure: Observation = { status: "infrastructure", exitCode: null, log: "", truncated: false };

function redact(log: string): string {
  return log.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/gu, "")
    .replace(/\b(Bearer\s+|(?:token|password|api[-_]?key)\s*[:=]\s*)\S+/gi, "$1[redacted]");
}

export async function runGate(
  home: string, key: string, definition: CheckDefinition, files: SourceFile[], cancellation: AbortSignal,
): Promise<Observation> {
  const execution = checkExecutionSchema.parse({
    argv: definition.argv, timeoutMs: definition.timeoutMs, criteria: definition.criteria,
  });
  mkdirSync(join(home, "workspaces"), { recursive: true, mode: 0o700 });
  const workspace = workspaceIdentity(home, `quality-check/${key}`);
  const lock = new DatabaseSync(join(home, "workspaces", `${workspace}.sqlite`), { timeout: 0 });
  const docker = new DockerFixture();
  try {
    lock.exec("BEGIN EXCLUSIVE");
    const previous = await docker.find(workspace);
    if (previous) await docker.remove(workspace, previous);
    let id: string | undefined;
    try {
      cancellation.throwIfAborted();
      id = await docker.create(workspace, "check");
      let output: Observation | undefined;
      const deadline = AbortSignal.any([cancellation, AbortSignal.timeout(execution.timeoutMs + 8_000)]);
      const exit = await docker.attach(id, { ...execution, files }, deadline, (line) => {
        const frame = JSON.parse(line) as { type?: unknown; value?: unknown };
        if (frame.type !== "check" || output) throw new Error("Invalid quality runner envelope");
        output = observationSchema.parse(frame.value);
      });
      if (exit !== 0 || !output || (output.status === "passed" && output.exitCode !== 0)
        || (output.status === "failed" && !output.exitCode)) return infrastructure;
      return { ...output, log: redact(output.log) };
    } catch {
      cancellation.throwIfAborted();
      return infrastructure;
    } finally {
      const remaining = id ?? await docker.find(workspace);
      if (remaining) await docker.remove(workspace, remaining);
    }
  } finally {
    try { docker.close(); } finally { lock.close(); }
  }
}
