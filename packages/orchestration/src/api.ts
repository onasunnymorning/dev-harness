import type { Approval, Plan } from "@dh/contracts";
import { defineQuery, defineSignal, defineUpdate } from "@temporalio/workflow";

export type PlanApproval = Extract<Approval, { kind: "plan" }>;
export type MergeApproval = Extract<Approval, { kind: "merge" }>;
export type Binding = Pick<Approval, "featureId" | "planRevision" | "planHash">;
export type Evidence = Pick<MergeApproval, "integrationSha" | "baseSha" | "evidenceHash">;
export type Run = Binding & { baseSha: string };
export type Attempt = Run & { itemId: string; attempt: number; parentSha: string };
export type Check = { sha: string; passed: boolean; artifact: string; sha256: string };
export type AcceptedItem = { id: string; sha: string; checks: Check[] };
export const blockChoices = ["replan", "cancel"] as const;
export type BlockReport = { artifact: string; sha256: string };
export type FeatureDecision = Binding & {
  report: BlockReport;
  actor: string;
  choice: typeof blockChoices[number];
};
export type FeatureResult = {
  phase: "COMPLETED" | "BLOCKED" | "REPLAN_REQUIRED" | "CANCELLED";
  items: AcceptedItem[];
  evidence?: Evidence;
  reason?: string;
  failedItem?: { id: string; checks: Check[] };
  decision?: FeatureDecision & { decidedAt: string };
};
export type FeatureStatus = {
  phase: "PREPARING_PLAN" | "AWAITING_PLAN_APPROVAL" | "EXECUTING" | "PAUSED"
    | "AWAITING_MERGE_APPROVAL" | "FAILED" | FeatureResult["phase"];
  binding?: Binding;
  evidence?: Evidence;
  activeItem?: string;
  pauseRequested: boolean;
  items: AcceptedItem[];
  reason?: string;
  failedItem?: { id: string; checks: Check[] };
  report?: BlockReport;
  options?: typeof blockChoices;
};
export type FeatureInput = { plan: Plan };

export const featureStatus = defineQuery<FeatureStatus>("featureStatus");
export const workItemPaused = defineQuery<boolean>("workItemPaused");
export const approvePlan = defineUpdate<void, [PlanApproval]>("approvePlan");
export const approveMerge = defineUpdate<void, [MergeApproval]>("approveMerge");
export const resolveFeatureBlock = defineUpdate<void, [FeatureDecision]>("resolveFeatureBlock");
export const pause = defineSignal("pause");
export const resume = defineSignal("resume");
export const setItemPause = defineSignal<[boolean, number]>("setItemPause");
export const itemAtPause = defineSignal<[string, number]>("itemAtPause");

export function featureWorkflowId(featureId: string, revision: number): string {
  return `feature/${featureId}/v${revision}`;
}
