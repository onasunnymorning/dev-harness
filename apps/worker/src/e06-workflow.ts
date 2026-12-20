import { condition, defineQuery, defineUpdate, proxyActivities, setHandler, workflowInfo } from "@temporalio/workflow";
import { assertDeliveryApproval, checkStageTimeouts, deliveryApprovalUpdate, deliveryRetry, deliveryStatusQuery } from "@dh/delivery";
import type { Delivery, DeliveryRequest, DeliveryStatus, MergeApproval } from "@dh/delivery";

type Blocked = Extract<DeliveryStatus, { phase: "BLOCKED" }>;
type Finished = Extract<DeliveryStatus, { phase: "COMPLETED" }>;
const shared = {
  heartbeatTimeout: "3 seconds",
  cancellationType: "WAIT_CANCELLATION_COMPLETED",
  retry: deliveryRetry,
} as const;
const { deliver } = proxyActivities<{
  deliver(request: DeliveryRequest): Promise<Delivery | Blocked>;
}>({ ...shared, ...checkStageTimeouts });
const { finish } = proxyActivities<{
  finish(request: DeliveryRequest, delivery: Delivery, approval: MergeApproval): Promise<Finished | Blocked>;
}>({
  startToCloseTimeout: "90 seconds",
  scheduleToCloseTimeout: "180 seconds",
  ...shared,
});

const query = defineQuery<DeliveryStatus>(deliveryStatusQuery);
const approve = defineUpdate<void, [MergeApproval]>(deliveryApprovalUpdate);

export async function FixtureDeliveryWorkflow(request: DeliveryRequest): Promise<Finished | Blocked> {
  let status: DeliveryStatus = { phase: "DELIVERING" };
  let approved: MergeApproval | undefined;
  setHandler(query, () => status);
  setHandler(approve, (approval) => { approved = approval; }, {
    validator(approval) {
      if (status.phase !== "AWAITING_MERGE_APPROVAL" || approved) throw new Error("No pending integration approval");
      assertDeliveryApproval(request, status.delivery, approval);
    },
  });
  const delivery = await deliver(request);
  if ("phase" in delivery) {
    status = delivery;
    return delivery;
  }
  status = { phase: "AWAITING_MERGE_APPROVAL", delivery };
  await condition(() => approved !== undefined);
  if (!approved) throw new Error(`Missing approval for ${workflowInfo().workflowId}`);
  const result = await finish(request, delivery, approved);
  status = result;
  return result;
}
