import { condition, defineQuery, defineUpdate, proxyActivities, setHandler, workflowInfo } from "@temporalio/workflow";
import { assertDeliveryApproval, deliveryApprovalUpdate, deliveryStatusQuery } from "@dh/delivery";
import type { Delivery, DeliveryRequest, DeliveryStatus, MergeApproval } from "@dh/delivery";

type Blocked = Extract<DeliveryStatus, { phase: "BLOCKED" }>;
type Finished = Extract<DeliveryStatus, { phase: "COMPLETED" }>;
const activities = proxyActivities<{
  deliver(request: DeliveryRequest): Promise<Delivery | Blocked>;
  finish(request: DeliveryRequest, delivery: Delivery, approval: MergeApproval): Promise<Finished | Blocked>;
}>({
  startToCloseTimeout: "90 seconds",
  scheduleToCloseTimeout: "180 seconds",
  heartbeatTimeout: "3 seconds",
  cancellationType: "WAIT_CANCELLATION_COMPLETED",
  retry: { maximumAttempts: 3, maximumInterval: "3 seconds" },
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
  const delivery = await activities.deliver(request);
  if ("phase" in delivery) {
    status = delivery;
    return delivery;
  }
  status = { phase: "AWAITING_MERGE_APPROVAL", delivery };
  await condition(() => approved !== undefined);
  if (!approved) throw new Error(`Missing approval for ${workflowInfo().workflowId}`);
  const result = await activities.finish(request, delivery, approved);
  status = result;
  return result;
}
