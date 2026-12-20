import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { StringDecoder } from "node:string_decoder";
import { DockerFixture } from "@dh/agents/docker";
import { workspaceIdentity } from "@dh/agents/opencode";
import { redactCredentials } from "@dh/contracts/redaction";
import type { ProjectFile } from "@dh/contracts/project";
import { z } from "zod";
import { checkStatus, excerpt } from "./contracts.js";
import type { CheckDefinition } from "./contracts.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const logLimit = 16_384;
const outputLimit = 32 * 1024 * 1024;
const setupFailure = 97;

const observationSchema = z.strictObject({
  status: checkStatus, exitCode: z.int().nonnegative().nullable(), log: z.string().max(logLimit), truncated: z.boolean(),
  verification: z.strictObject({
    runner: z.literal("project-1"), environment: digest, image: z.string().regex(/^sha256:[a-f0-9]{64}$/), argv: z.array(z.string()).min(2).max(16),
  }),
}).refine(({ status, exitCode }) => status === "passed" ? exitCode === 0 : status === "failed" ? !!exitCode : exitCode === null);
export type ProjectObservation = z.infer<typeof observationSchema>;

/** Accept saved evidence only for the approved command in the environment of the approved base. */
export function verifyProjectObservation(input: unknown, check: CheckDefinition, environment: string): ProjectObservation {
  const observation = observationSchema.safeParse(input);
  if (!observation.success || observation.data.verification.environment !== environment
    || JSON.stringify(observation.data.verification.argv) !== JSON.stringify(check.argv)) {
    throw new Error("Project check evidence does not match the approved command and environment");
  }
  return observation.data;
}

/** Keep the start and the end of the output. Compilers report first and test runners report last. */
class OutputLog {
  private readonly decoder = new StringDecoder("utf8");
  private head = "";
  private tail = "";
  private dropped = false;
  bytes = 0;

  add(chunk: Buffer): void {
    this.bytes += chunk.length;
    let text = this.decoder.write(chunk);
    const room = 2 * logLimit - this.head.length;
    this.head += text.slice(0, Math.max(0, room));
    text = text.slice(Math.max(0, room));
    if (!text) return;
    this.tail += text;
    if (this.tail.length > 4 * logLimit) {
      this.tail = this.tail.slice(-2 * logLimit);
      this.dropped = true;
    }
  }

  finish(): { log: string; truncated: boolean } {
    // Drop the line that the cut went through, so that half a credential cannot avoid the redaction.
    const tail = this.dropped ? this.tail.slice(this.tail.indexOf("\n") + 1) : this.tail;
    const head = this.dropped ? this.head.slice(0, this.head.lastIndexOf("\n") + 1) : this.head;
    const text = redactCredentials(head + (this.dropped ? "[output omitted]\n" : "") + tail);
    const log = excerpt(text, logLimit);
    return { log, truncated: this.dropped || log !== text };
  }
}

export async function runProjectCheck(
  home: string, key: string, check: CheckDefinition, files: ProjectFile[],
  environment: { digest: string; image: string }, cancellation: AbortSignal,
): Promise<ProjectObservation> {
  const verification = { runner: "project-1" as const, environment: environment.digest, image: environment.image, argv: check.argv };
  mkdirSync(join(home, "workspaces"), { recursive: true, mode: 0o700 });
  const workspace = workspaceIdentity(home, `project-check/${key}`);
  const lock = new DatabaseSync(join(home, "workspaces", `${workspace}.sqlite`), { timeout: 0 });
  const docker = new DockerFixture();
  const remove = async () => {
    const previous = await docker.find(workspace);
    if (previous) await docker.remove(workspace, previous);
  };
  try {
    lock.exec("BEGIN EXCLUSIVE");
    // A killed worker can leave its container running. Remove it before starting the same check again.
    await remove();
    cancellation.throwIfAborted();
    const timeout = new AbortController();
    const overflow = new AbortController();
    const signal = AbortSignal.any([cancellation, timeout.signal, overflow.signal]);
    const output = new OutputLog();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unavailable = (status: "timeout" | "infrastructure"): ProjectObservation =>
      ({ status, exitCode: null, ...output.finish(), verification });
    try {
      const id = await docker.createProject(workspace, environment.image);
      timer = setTimeout(() => timeout.abort(), check.timeoutMs);
      const payload = { argv: check.argv, files: files.map(({ path, mode, data }) => ({ path, mode, data: data.toString("base64") })) };
      const exitCode = await docker.stream(id, payload, signal, (chunk) => {
        output.add(chunk);
        if (output.bytes > outputLimit) overflow.abort();
      });
      // `exited` is false after an out-of-memory kill, which says nothing about the candidate's behavior.
      if (!await docker.exited(id, exitCode) || exitCode === setupFailure) return unavailable("infrastructure");
      return { status: exitCode === 0 ? "passed" : "failed", exitCode, ...output.finish(), verification };
    } catch {
      cancellation.throwIfAborted();
      return unavailable(timeout.signal.aborted ? "timeout" : "infrastructure");
    } finally {
      clearTimeout(timer);
      await remove();
    }
  } finally {
    try { docker.close(); } finally { lock.close(); }
  }
}
