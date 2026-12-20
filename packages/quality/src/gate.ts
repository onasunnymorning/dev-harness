import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DockerFixture } from "@dh/agents/docker";
import { workspaceIdentity } from "@dh/agents/opencode";
import type { SourceFile } from "@dh/agents";
import { redactCredentials } from "@dh/contracts/redaction";
import { checkExecutionSchema } from "@dh/planning";
import { z } from "zod";
import { checkStatus } from "./contracts.js";
import type { CheckDefinition } from "./contracts.js";

const pathSchema = z.string().max(180).regex(/^src\/(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*$/);
const program = pathSchema.refine((path) => path.endsWith(".mjs"));
const requestSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("read"), path: pathSchema }),
  z.strictObject({ kind: z.literal("script"), path: program, stdin: z.string().max(8192) }),
  z.strictObject({ kind: z.literal("export"), path: program, name: z.string().max(80), args: z.array(z.json()).max(12) }),
]);
const logSchema = z.object({ log: z.string().max(8192), truncated: z.boolean() });
const verdictSchema = logSchema.extend({ passed: z.boolean() }).strict();
const verificationSchema = z.strictObject({
  verifierVersion: z.literal(1),
  checkFiles: z.array(z.strictObject({ path: pathSchema, sha256: z.string().regex(/^[a-f0-9]{64}$/) })).min(1).max(32),
});
const observationSchema = logSchema.extend({
  status: checkStatus, exitCode: z.int().nonnegative().nullable(), verification: verificationSchema,
}).strict().refine(({ status, exitCode }) => status === "passed" ? exitCode === 0 : status === "failed" ? !!exitCode : exitCode === null);
export type Observation = z.infer<typeof observationSchema>;
type Verification = z.infer<typeof verificationSchema>;

export function prepareGate(definition: CheckDefinition, base: SourceFile[], files: SourceFile[]) {
  const { id, ...options } = definition;
  const execution = checkExecutionSchema.parse(options);
  const paths = [...new Set([execution.argv[1], ...(execution.protectedPaths ?? [])])].sort();
  const approved = new Map(base.map(({ path, content }) => [path, content]));
  const candidate = new Map(files.map(({ path, content }) => [path, content]));
  const verifierFiles = paths.map((path) => {
    const content = approved.get(path);
    if (content === undefined || content !== candidate.get(path)) {
      throw new Error(`Required check ${id} has a missing or changed protected file: ${path}`);
    }
    candidate.delete(path);
    return { path, content };
  });
  // The candidate may share unchanged helpers with the verifier. Its container gets them, but never the
  // check entry point, and the verifier cannot observe or run a protected file as candidate code.
  const helpers = verifierFiles.filter(({ path }) => path !== execution.argv[1]);
  const verification: Verification = {
    verifierVersion: 1,
    checkFiles: verifierFiles.map(({ path, content }) => ({ path, sha256: createHash("sha256").update(content).digest("hex") })),
  };
  return { execution, verification, verifierFiles, candidate, helpers };
}

export function verifyObservation(input: unknown, expected: Verification): Observation {
  const observation = observationSchema.safeParse(input);
  if (!observation.success || JSON.stringify(observation.data.verification) !== JSON.stringify(expected)) {
    throw new Error("Required check evidence needs current verifier results for the approved check files and revision");
  }
  return observation.data;
}

export async function runGate(
  home: string, key: string, gate: ReturnType<typeof prepareGate>, cancellation: AbortSignal,
): Promise<Observation> {
  const { execution, verification, verifierFiles, candidate, helpers } = gate;
  const unavailable = (status: "timeout" | "infrastructure"): Observation => ({
    status, exitCode: null, log: "", truncated: false, verification,
  });
  mkdirSync(join(home, "workspaces"), { recursive: true, mode: 0o700 });
  const workspace = workspaceIdentity(home, `quality-check/${key}`);
  const candidateWorkspace = workspaceIdentity(home, `quality-check/${key}/candidate`);
  const lock = new DatabaseSync(join(home, "workspaces", `${workspace}.sqlite`), { timeout: 0 });
  const docker = new DockerFixture();
  async function remove(workspace: string) {
    const previous = await docker.find(workspace);
    if (previous) await docker.remove(workspace, previous);
  }
  try {
    lock.exec("BEGIN EXCLUSIVE");
    await remove(candidateWorkspace);
    await remove(workspace);
    cancellation.throwIfAborted();
    const timeout = new AbortController();
    const signal = AbortSignal.any([cancellation, timeout.signal]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const id = await docker.create(workspace, "verify");
      timer = setTimeout(() => timeout.abort(), execution.timeoutMs);
      let verdict: z.infer<typeof verdictSchema> | undefined;
      let observations = 0;
      const exitCode = await docker.attach(id, { argv: execution.argv, files: verifierFiles }, signal, async (line) => {
        const frame = JSON.parse(line) as { type?: unknown; value?: unknown };
        if (verdict) throw new Error("Verifier output followed its verdict");
        if (frame.type === "verdict") {
          verdict = verdictSchema.parse(frame.value);
          return;
        }
        if (frame.type !== "observation" || ++observations > 16) throw new Error("Invalid verifier observation");
        const request = requestSchema.parse(frame.value);
        if (request.kind === "read") return candidate.get(request.path) ?? null;
        if (!candidate.has(request.path) || Buffer.byteLength(JSON.stringify(request)) > 8192) {
          throw new Error("Verifier requested an unavailable candidate program or oversized input");
        }
        const runner = await docker.create(candidateWorkspace, "candidate");
        try {
          const files = [...Array.from(candidate, ([path, content]) => ({ path, content })), ...helpers];
          const result = await docker.capture(runner, { files, request }, signal);
          if (!await docker.exited(runner, result.exitCode)) throw new Error("Candidate container exit could not be verified");
          // A nonzero exit can be the expected behavior. The approved verifier asserts on it.
          return result;
        } finally { await docker.remove(candidateWorkspace, runner); }
      }, true);
      const exited = await docker.exited(id, exitCode);
      signal.throwIfAborted();
      if (!exited || !verdict || exitCode !== (verdict.passed ? 0 : 1)) {
        return unavailable("infrastructure");
      }
      const completeLog = verdict.truncated ? verdict.log.slice(0, verdict.log.lastIndexOf("\n") + 1) : verdict.log;
      const log = redactCredentials(completeLog);
      return {
        status: verdict.passed ? "passed" : "failed", exitCode,
        log: log.slice(0, 8192), truncated: verdict.truncated || log.length > 8192, verification,
      };
    } catch {
      cancellation.throwIfAborted();
      return unavailable(timeout.signal.aborted ? "timeout" : "infrastructure");
    } finally {
      clearTimeout(timer);
      try { await remove(candidateWorkspace); } finally { await remove(workspace); }
    }
  } finally {
    try { docker.close(); } finally { lock.close(); }
  }
}
