import type { WorkflowInterceptorsFactory } from "@temporalio/workflow";

// Throw inside the workflow isolate, before an Activity exists to retry.
export const interceptors: WorkflowInterceptorsFactory = () => ({
  outbound: [{
    async scheduleActivity(input, next) {
      if (input.activityType === "propose") throw new Error("Synthetic workflow exception");
      return next(input);
    },
  }],
});
