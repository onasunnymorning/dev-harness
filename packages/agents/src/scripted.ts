import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import type { AgentRequest, AgentResult, Checkpoint, CodingAgent, SourceFile } from "./index.js";
import { LocalStore } from "@dh/storage";
import { z } from "zod";

// Each attempt maps paths to their complete new content. `null` deletes a file.
const scriptSchema = z.strictObject({
  attempts: z.array(z.strictObject({ files: z.record(z.string(), z.string().nullable()) })).min(1).max(4),
});
export type Script = z.infer<typeof scriptSchema>;

export function readScript(path: string): Script {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw new Error("The agent script must be a regular JSON file of at most 4 MiB");
  return scriptSchema.parse(JSON.parse(readFileSync(path, "utf8")));
}

/** A deterministic stand-in for a coding model. The last scripted attempt repeats when more are requested. */
export class ScriptedAgent implements Pick<CodingAgent, "execute" | "recover"> {
  constructor(private readonly home: string, private readonly script: Script) {}

  async execute(request: AgentRequest, _onEvent: unknown, signal: AbortSignal): Promise<AgentResult> {
    signal.throwIfAborted();
    if (!("files" in request.source)) throw new Error("The scripted agent needs source files");
    const { files } = this.script.attempts[Math.min(request.attempt, this.script.attempts.length - 1)]!;
    const workspace = new Map(request.source.files.map(({ path, content }) => [path, content]));
    for (const [path, content] of Object.entries(files)) {
      if (content === null) workspace.delete(path);
      else workspace.set(path, content);
    }
    const key = createHash("sha256").update(request.workspaceId).digest("hex").slice(0, 16);
    const evidence = `e09-${key}-agent-${request.attempt}.json`;
    const { context, role, allowedWrites, baseSha } = request;
    const store = new LocalStore(this.home);
    try {
      const { sha256 } = store.putArtifact(request.featureId, evidence, Buffer.from(JSON.stringify({
        agent: "scripted", role, baseSha, allowedWrites, context,
        files: Array.from(workspace, ([path, content]) => ({ path, content })),
      })));
      return {
        status: "succeeded", summary: "Scripted change applied", changedFiles: Object.keys(files), usage: { kind: "unknown" },
        evidence, checkpoint: { featureId: request.featureId, artifact: evidence, sha256 },
      };
    } finally { store.close(); }
  }

  async recover({ featureId, artifact, sha256 }: Checkpoint): Promise<SourceFile[]> {
    const store = new LocalStore(this.home);
    try {
      const saved = store.getArtifact(featureId, artifact);
      if (saved?.artifact.sha256 !== sha256) throw new Error("Scripted checkpoint is missing or changed");
      return (JSON.parse(saved.content.toString("utf8")) as { files: SourceFile[] }).files;
    } finally { store.close(); }
  }
}
