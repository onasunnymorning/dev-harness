import { z } from "zod";
import { actorSchema, assertActor } from "@dh/contracts";
import { redactCredentials } from "@dh/contracts/redaction";
import { artifactSchema, bindingSchema } from "@dh/delivery";
import type { ArtifactRef, Binding, Delivery, MergeApproval } from "@dh/delivery";
import type { Attempt, Run } from "@dh/quality";

export const executionQuery = "executionStatus";
export const decisionUpdate = "resolveExecutionDecision";
export const mergeUpdate = "approveExecutionMerge";
export const mergeStage = "simulated merge";
export const pauseSignal = "pauseExecution";
export const resumeSignal = "resumeExecution";
export const executionId = (binding: Binding) => `execution/${binding.featureId}/v${binding.revision}`;
export const phases = [
  "EXECUTING", "VALIDATING", "REVIEWING", "PAUSED", "DELIVERING",
  "AWAITING_MERGE_APPROVAL", "MERGING", "BLOCKED", "COMPLETED", "CANCELLED",
] as const;
export type Phase = typeof phases[number];
const choiceSchema = z.enum(["retry", "replan", "cancel"]);
export type Choice = z.infer<typeof choiceSchema>;
export const decisionSchema = z.strictObject({
  binding: bindingSchema, evidence: artifactSchema,
  choice: choiceSchema, actor: actorSchema,
});
export type Decision = z.infer<typeof decisionSchema>;
export type Proposal = {
  attempt: number;
  sha?: string;
  model?: { id: string; provider: string; model: string };
  requests?: number;
  usage?: { kind: "unknown" } | { kind: "reported"; inputTokens: number; outputTokens: number };
  evidence?: ArtifactRef;
  problem?: string;
  retryable?: boolean;
};
export type Snapshot = {
  binding: Binding;
  phase: Phase;
  stage: string;
  at: string;
  activeMs: number;
  activeLimitMs: number;
  modelLimitCents: number;
  repairLimit: number;
  itemId: string;
  baseSha: string;
  criteria: Run["criteria"];
  attempts: Attempt[];
  proposals: Proposal[];
  decisions: Decision[];
  planApproval: ArtifactRef;
  acceptance?: ArtifactRef;
  localBranch?: { name: string; sha: string };
  delivery?: Delivery;
  mergeApproval?: MergeApproval;
  mergedSha?: string;
  deliveryOutcome?: ArtifactRef;
  reason?: string;
  options?: Choice[];
};
export type Accounting = {
  requests: number; modelMillis: number; estimatedMicros: number; reservedMicros: number;
  inputTokens: number; outputTokens: number; unknownUsage: number; unresolved: number;
};
export type ExecutionReport = Snapshot & {
  generation: number;
  operationHash: string;
  accounting: Accounting;
  coverage: { criterionId: string; checks: { id: string; evidence: ArtifactRef }[]; review: ArtifactRef; integrationChecks: string[] }[];
  integrationChecks: { id: string; evidence: ArtifactRef }[];
  notification?: { id: string; kind: "approval" | "decision" | "completed" };
};

// Preserve report inputs while replaying histories recorded before credential redaction was expanded.
export function legacyPublicText(value: string): string {
  return value.replace(/\b(Bearer\s+|(?:token|password|secret|api[-_]?key)\s*[:=]\s*)\S+/gi, "$1[redacted]")
    .replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu, " ").slice(0, 1_000);
}

export function publicText(value: string): string {
  return redactCredentials(value).replace(/[\t\n]/gu, " ").slice(0, 1_000);
}
export type ExecutionStatus = {
  phase: Phase;
  binding: Binding;
  report?: ArtifactRef;
  reason?: string;
  options?: Choice[];
  delivery?: Delivery;
};

export function parseDecision(status: ExecutionStatus, payload: unknown): Decision {
  const value = decisionSchema.parse(payload);
  const { binding, report } = status;
  if (status.phase !== "BLOCKED" || !status.options?.includes(value.choice) || !report
    || value.binding.featureId !== binding.featureId || value.binding.revision !== binding.revision
    || value.binding.planHash !== binding.planHash || value.binding.policyHash !== binding.policyHash
    || value.evidence.artifact !== report.artifact || value.evidence.sha256 !== report.sha256) {
    throw new Error("Decision does not match the current escalation and evidence");
  }
  return value;
}

export function validateDecision(status: ExecutionStatus, payload: unknown, planApprover: string): Decision {
  const value = parseDecision(status, payload);
  assertActor(value.actor, planApprover);
  return value;
}
