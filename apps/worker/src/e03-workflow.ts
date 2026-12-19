import { ActivityCancellationType, proxyActivities } from "@temporalio/workflow";
import type { AgentRequest, AgentResult } from "@dh/agents";

const activities = proxyActivities<{
  executeOfflineOpenCode(request: AgentRequest): Promise<AgentResult>;
}>({
  startToCloseTimeout: "90 seconds",
  scheduleToCloseTimeout: "180 seconds",
  heartbeatTimeout: "3 seconds",
  cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
  retry: { maximumAttempts: 3, maximumInterval: "3 seconds" },
});

export async function OfflineOpenCodeWorkflow(request: AgentRequest): Promise<AgentResult> {
  return activities.executeOfflineOpenCode(request);
}
