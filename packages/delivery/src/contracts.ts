import { z } from "zod";
import { approvalSchema, assertActor, assertDeliveryStrategy, checkLimits, planLimits } from "@dh/contracts";
import type { Approval, Plan } from "@dh/contracts";

export const deliveryEvidenceFailure = "DeliveryEvidenceFailure";
export const deliveryRetry = { maximumAttempts: 3, maximumInterval: "3 seconds" } as const;

// One Activity runs every required check in sequence and keeps finished results between attempts.
// Allow the longest approved check set plus container setup. The three-second heartbeat still
// detects a lost worker, and E05 and E08 also bound the stage by the approved active time.
const checkStageMs = checkLimits.checks * (checkLimits.timeoutMs + 15_000);
export const checkStageTimeouts = {
  startToCloseTimeout: checkStageMs, scheduleToCloseTimeout: checkStageMs * deliveryRetry.maximumAttempts,
} as const;

export const oid = z.string().regex(/^[a-f0-9]{40}$/);
export const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const itemId = z.string().regex(/^WI-[0-9]{2,}$/).max(20);
export const artifactSchema = z.strictObject({
  artifact: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,127}$/),
  sha256: digest,
});
export const bindingSchema = z.strictObject({
  featureId: z.string().regex(/^FEAT-[0-9]{3,}$/).max(40),
  revision: z.int().positive(), planHash: digest, policyHash: digest,
});
export const deliveryRequestSchema = bindingSchema.extend({
  checkpoints: z.array(artifactSchema.extend({ itemId })).min(1).max(planLimits.workItems),
});
export type Binding = z.infer<typeof bindingSchema>;
export type DeliveryRequest = z.infer<typeof deliveryRequestSchema>;
export type ArtifactRef = z.infer<typeof artifactSchema>;
export type MergeApproval = Extract<Approval, { kind: "merge" }>;
export type MergeRetry = { decisionReport: ArtifactRef; rejection: ArtifactRef };
export type Evidence = Pick<MergeApproval, "baseSha" | "integrationSha" | "evidenceHash">;

export const branchName = z.string().regex(/^(?:main|codex\/feat-[0-9]+\/v[0-9]+\/(?:wi-[0-9]+|integration))$/).max(100);
export const remoteRepository = "fixture/delivery";

export type Pull = {
  number: number; url: string; state: "open" | "closed"; merged: boolean; draft: boolean;
  head: string; base: string; headSha: string; baseSha: string;
};
export type PullSpec = { head: string; base: string; headSha: string; baseSha: string; title: string };
export type Component = { itemId: string; sha: string; pull?: Pull; lineage: "checkpointed" | "incorporated" };
export type Delivery = Evidence & {
  pull: Pull; components: Component[]; report: ArtifactRef; planApprover: string;
};
export type DeliveryStatus =
  | { phase: "DELIVERING" }
  | { phase: "AWAITING_MERGE_APPROVAL"; delivery: Delivery }
  | { phase: "BLOCKED"; reason: string; report: ArtifactRef; retry?: ArtifactRef }
  | { phase: "COMPLETED"; delivery: Delivery; mergedSha: string; report: ArtifactRef };

export type Receipt = { operation: string; headSha: string; baseSha: string; evidenceHash: string; mergedSha: string };
export const deliveryStatusQuery = "deliveryStatus";
export const deliveryApprovalUpdate = "approveDeliveryMerge";

export function parseDeliveryApproval(binding: Binding, delivery: Evidence, approval: unknown): MergeApproval {
  const parsed = approvalSchema.safeParse(approval);
  const record = parsed.success ? parsed.data : undefined;
  if (record?.kind !== "merge" || record.featureId !== binding.featureId || record.planRevision !== binding.revision
    || record.planHash !== binding.planHash || record.baseSha !== delivery.baseSha
    || record.integrationSha !== delivery.integrationSha || record.evidenceHash !== delivery.evidenceHash) {
    throw new Error("Approval does not match the exact pending integration");
  }
  return record;
}

export function assertDeliveryApproval(binding: Binding, delivery: Delivery, approval: unknown): MergeApproval {
  const record = parseDeliveryApproval(binding, delivery, approval);
  assertActor(record.actor, delivery.planApprover);
  return record;
}

export function orderItems(plan: Plan): Plan["workItems"] {
  if (plan.workItems.length > planLimits.workItems) throw new Error(`E06 supports at most ${planLimits.workItems} fixture work items`);
  assertDeliveryStrategy(plan);
  const remaining = new Map(plan.workItems.map((item) => {
    itemId.parse(item.id);
    return [item.id, item];
  }));
  const ordered: Plan["workItems"] = [];
  while (remaining.size) {
    const id = [...remaining.keys()].sort().find((key) => remaining.get(key)?.dependsOn.every((dep) => !remaining.has(dep)));
    const next = id && remaining.get(id);
    if (!next) throw new Error("Cannot order delivery work items");
    ordered.push(next);
    remaining.delete(next.id);
  }
  return ordered;
}

export function branchFor(binding: Binding, role: string): string {
  return branchName.parse(`codex/${binding.featureId.toLowerCase()}/v${binding.revision}/${role.toLowerCase()}`);
}
