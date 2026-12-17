import { proxyActivities } from "@temporalio/workflow";
import type { AgentRequest, AgentResult } from "@dh/agents";
import type { PublishedPlan } from "@dh/planning";

export type ModelRun = { approval: PublishedPlan; request: AgentRequest };
const activity = proxyActivities<{ executeModel(run: ModelRun): Promise<AgentResult> }>({
  startToCloseTimeout: "220 seconds",
  scheduleToCloseTimeout: "450 seconds",
  heartbeatTimeout: "3 seconds",
  cancellationType: "WAIT_CANCELLATION_COMPLETED",
  retry: { maximumAttempts: 2, maximumInterval: "3 seconds" },
});

export async function RoutedModelWorkflow(run: ModelRun): Promise<AgentResult> {
  return activity.executeModel(run);
}
