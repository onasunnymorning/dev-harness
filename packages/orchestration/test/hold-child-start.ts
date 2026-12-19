import { condition, defineSignal, setHandler } from "@temporalio/workflow";
import type { WorkflowInterceptorsFactory } from "@temporalio/workflow";

// Let Temporal start the child, but withhold its handle from the parent until
// the test has delivered its control signals. Only the fixture worker loads this.
export const interceptors: WorkflowInterceptorsFactory = () => ({
  outbound: [{
    async startChildWorkflowExecution(input, next) {
      const child = await next(input);
      if (input.seq === 1) {
        let released = false;
        setHandler(defineSignal("releaseChildStart"), () => { released = true; });
        await condition(() => released);
      }
      return child;
    },
  }],
});
