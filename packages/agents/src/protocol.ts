import { planLimits } from "@dh/contracts";
import { z } from "zod";
import type { AgentEvent, AgentUsage } from "./index.js";

export const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
export const featureId = z.string().regex(/^FEAT-[0-9]{3,}$/).max(40);
export const sourcePath = z.string().regex(/^src\/(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*$/).max(220);
const files = z.array(z.strictObject({ path: sourcePath, content: z.string().max(65_536) })).max(32);
export const snapshot = files.refine(
  (entries) => new Set(entries.map(({ path }) => path)).size === entries.length
    && entries.reduce((sum, file) => sum + Buffer.byteLength(file.content), 0) <= 65_536,
  "Duplicate paths or source snapshot too large",
);
const artifactName = z.string().regex(/^e0[37]-[a-f0-9]{64}-checkpoint\.json$/);
export const checkpointRef = z.strictObject({ featureId, artifact: artifactName, sha256 });
export const requestSchema = z.strictObject({
  featureId, planRevision: z.int().positive(),
  workItemId: z.string().regex(/^WI-[0-9]{2,}$/).max(40),
  attempt: z.int().nonnegative(),
  workspaceId: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
  baseSha: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
  role: z.enum(["implementer", "repair"]),
  model: z.strictObject({ provider: z.literal("fixture"), id: z.literal("coder") }),
  context: z.string().min(1).max(4096),
  criteria: z.array(z.string().min(1).max(planLimits.criterionLength)).min(1).max(planLimits.criteria),
  allowedWrites: z.array(sourcePath).min(1).max(32),
  source: z.union([z.strictObject({ files: snapshot }), z.strictObject({ checkpoint: checkpointRef })]),
  budget: z.strictObject({
    maxRequests: z.int().min(1).max(8), timeoutMs: z.int().min(500).max(60_000),
    maxModelSpendUsdCents: z.int().nonnegative().optional(),
  }),
});

const resultSchema = z.strictObject({
  code: z.int().nullable(), stderrBytes: z.int().nonnegative(),
  requests: z.int().nonnegative(), limited: z.boolean(), failed: z.boolean(), files: snapshot,
  usageReports: z.int().nonnegative(),
  providerTokens: z.object({ input: z.int().nonnegative(), output: z.int().nonnegative() }),
});
const frameSchema = z.strictObject({ type: z.string(), value: z.unknown() });
const rawEvent = z.object({
  type: z.string(),
  sessionID: z.string().regex(/^[a-zA-Z0-9_-]{1,120}$/).optional(),
  part: z.object({
    tokens: z.object({ input: z.int().nonnegative(), output: z.int().nonnegative() }).optional(),
    text: z.string().max(65_536).optional(),
  }).optional(),
});

export class ProtocolFailure extends Error {}

export class FixtureProtocol {
  result: z.infer<typeof resultSchema> | undefined;
  sessionId: string | undefined;
  failed = false;
  text = "";

  receive(line: string, emit: (event: AgentEvent) => void): void {
    try {
      this.parse(line, emit);
    } catch (error) {
      if (error instanceof ProtocolFailure) throw error;
      throw new ProtocolFailure("Malformed OpenCode fixture output");
    }
  }

  private parse(line: string, emit: (event: AgentEvent) => void): void {
    const frame = frameSchema.parse(JSON.parse(line));
    if (this.result) throw new ProtocolFailure("Fixture sent output after its result");
    if (frame.type === "result") {
      this.result = resultSchema.parse(frame.value);
      return;
    }
    if (frame.type === "runner-error") throw new ProtocolFailure("Offline fixture runner failed");
    if (frame.type !== "opencode" || typeof frame.value !== "string") {
      throw new ProtocolFailure("Unexpected fixture frame");
    }
    const event = rawEvent.parse(JSON.parse(frame.value));
    if (event.sessionID) {
      if (this.sessionId && event.sessionID !== this.sessionId) throw new ProtocolFailure("Unexpected OpenCode session");
      this.sessionId = event.sessionID;
    }
    switch (event.type) {
      case "step_start": emit({ kind: "step", detail: "OpenCode step started" }); break;
      case "step_finish": {
        const tokens = event.part?.tokens;
        emit({ kind: "step", detail: "OpenCode step finished", ...(tokens && { tokens }) });
        break;
      }
      case "tool_use": emit({ kind: "tool", detail: "OpenCode tool finished" }); break;
      case "text":
        this.text += event.part?.text ?? "";
        if (Buffer.byteLength(this.text) > 65_536) throw new ProtocolFailure("OpenCode response text is too large");
        break;
      case "error":
        this.failed = true;
        emit({ kind: "error", detail: "OpenCode reported an error" });
        break;
    }
  }

  usage(): AgentUsage {
    if (!this.result || !this.result.requests || this.result.usageReports !== this.result.requests) {
      return { kind: "unknown" };
    }
    return { kind: "reported", inputTokens: this.result.providerTokens.input, outputTokens: this.result.providerTokens.output };
  }
}
