import { createHash } from "node:crypto";
import { stringify } from "yaml";
import { planApprovalSchema, planSchema } from "./index.js";
import type { Plan } from "./index.js";

function serialize(plan: Plan): { yaml: string; hash: string } {
  const yaml = stringify(plan, {
    version: "1.2",
    sortMapEntries: true,
    lineWidth: 0,
    blockQuote: false,
    aliasDuplicateObjects: false,
  });
  return { yaml, hash: createHash("sha256").update(yaml, "utf8").digest("hex") };
}

export function canonicalizePlan(input: unknown): { yaml: string; hash: string } {
  return serialize(planSchema.parse(input));
}

export function assertPlanApproval(input: unknown, approvalInput: unknown): void {
  const plan = planSchema.parse(input);
  const approval = planApprovalSchema.parse(approvalInput);
  if (
    approval.featureId !== plan.featureId ||
    approval.planRevision !== plan.revision ||
    approval.planHash !== serialize(plan).hash
  ) {
    throw new Error("Approval does not match the feature, revision, and hash of the plan");
  }
}
