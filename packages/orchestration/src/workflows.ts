import { approvalSchema, planSchema } from "@dh/contracts";
import {
  ActivityCancellationType, ApplicationFailure, CancellationScope, ChildWorkflowCancellationType,
  allHandlersFinished, condition, getExternalWorkflowHandle, isCancellation, proxyActivities,
  setHandler, startChild, workflowInfo,
} from "@temporalio/workflow";
import type { ChildWorkflowHandle } from "@temporalio/workflow";
import {
  approveMerge, approvePlan, featureStatus, featureWorkflowId, itemAtPause, pause, resume, setItemPause, workItemPaused,
} from "./api.js";
import type {
  AcceptedItem, Attempt, Binding, Check, Evidence, FeatureInput, FeatureResult,
  FeatureStatus, MergeApproval, PlanApproval, Run,
} from "./api.js";
import type { Activities } from "./activities.js";

const activities = proxyActivities<Activities>({
  startToCloseTimeout: "15 seconds",
  scheduleToCloseTimeout: "45 seconds",
  heartbeatTimeout: "3 seconds",
  cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
  retry: { maximumAttempts: 3, maximumInterval: "3 seconds" },
});

function activeBudget(limit: number) {
  let remaining = limit;
  function charge(ms: number) {
    remaining = Math.max(0, remaining - ms);
  }
  return {
    remaining: () => remaining,
    spent: () => limit - remaining,
    charge,
    async run<T>(action: () => Promise<T>): Promise<T> {
      if (remaining === 0) throw ApplicationFailure.nonRetryable("Active time budget exhausted");
      const started = Date.now();
      try {
        return await CancellationScope.withTimeout(remaining, action);
      } catch (error) {
        if (isCancellation(error) && !CancellationScope.current().consideredCancelled) {
          throw ApplicationFailure.nonRetryable("Active time budget exhausted");
        }
        throw error;
      } finally {
        charge(Date.now() - started);
      }
    },
  };
}

type ItemInput = Run & {
  itemId: string;
  parentSha: string;
  activeMs: number;
  maxRepairCycles: number;
};
type ItemResult =
  | { accepted: AcceptedItem; spentMs: number }
  | { checks: Check[]; spentMs: number };

export async function WorkItemWorkflow(input: ItemInput): Promise<ItemResult> {
  let paused = false;
  let pauseVersion = 0;
  let atPause = false;
  setHandler(workItemPaused, () => atPause);
  setHandler(setItemPause, (next, version) => {
    if (version > pauseVersion) {
      paused = next;
      pauseVersion = version;
    }
  });
  async function checkpoint() {
    if (!paused) return;
    atPause = true;
    const parent = workflowInfo().parent;
    if (parent) {
      await getExternalWorkflowHandle(parent.workflowId, parent.runId).signal(itemAtPause, input.itemId, pauseVersion);
    }
    await condition(() => !paused);
    atPause = false;
  }
  const budget = activeBudget(input.activeMs);
  const checks: Check[] = [];
  for (let attempt = 0; attempt <= input.maxRepairCycles; attempt++) {
    const candidate: Attempt = {
      featureId: input.featureId, planRevision: input.planRevision, planHash: input.planHash,
      baseSha: input.baseSha, parentSha: input.parentSha, itemId: input.itemId, attempt,
    };
    await checkpoint();
    const sha = await budget.run(() => activities.propose(candidate));
    await checkpoint();
    const check = await budget.run(() => activities.check(candidate, sha));
    checks.push(check);
    if (check.passed) {
      await checkpoint();
      await budget.run(() => activities.accept(candidate, sha));
      return { accepted: { id: input.itemId, sha, checks }, spentMs: budget.spent() };
    }
  }
  return { checks, spentMs: budget.spent() };
}

function matchesApproval(binding: Binding, approval: Binding): boolean {
  return binding.featureId === approval.featureId && binding.planRevision === approval.planRevision
    && binding.planHash === approval.planHash;
}

function reasonOf(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return error.cause instanceof Error ? reasonOf(error.cause) : error.message;
}

export async function FeatureWorkflow({ plan: input }: FeatureInput): Promise<FeatureResult> {
  const parsed = planSchema.safeParse(input);
  if (!parsed.success) throw ApplicationFailure.nonRetryable("Invalid E02 plan", "InvalidPlan");
  const plan = parsed.data;
  const expectedId = featureWorkflowId(plan.featureId, plan.revision);
  if (workflowInfo().workflowId !== expectedId || plan.budget.maxRepairCycles > 3
    || plan.budget.maxActiveMinutes > 240) {
    throw ApplicationFailure.nonRetryable("The fixture workflow ID or execution budget is invalid");
  }
  const budget = activeBudget(plan.budget.maxActiveMinutes * 60_000);
  let run: Run | undefined;
  let planApproval: PlanApproval | undefined;
  let mergeApproval: MergeApproval | undefined;
  let evidence: Evidence | undefined;
  let phase: FeatureStatus["phase"] = "PREPARING_PLAN";
  let paused = false;
  let pauseVersion = 0;
  let childAtPause = false;
  let activeItem: string | undefined;
  let child: ChildWorkflowHandle<typeof WorkItemWorkflow> | undefined;
  const items: AcceptedItem[] = [];

  setHandler(featureStatus, () => ({
    phase: phase === "EXECUTING" && childAtPause ? "PAUSED" : phase,
    pauseRequested: paused, items,
    ...(run && { binding: { featureId: run.featureId, planRevision: run.planRevision, planHash: run.planHash } }),
    ...(evidence && { evidence }),
    ...(activeItem && { activeItem }),
  }));
  async function sendPause(target: ChildWorkflowHandle<typeof WorkItemWorkflow>, value: boolean, version: number) {
    try {
      await target.signal(setItemPause, value, version);
    } catch (error) {
      // The child may close while the signal is in flight.
      if (child === target && !isCancellation(error)) throw error;
    }
  }
  async function setPause(value: boolean) {
    if (paused === value) return;
    paused = value;
    childAtPause = false;
    const version = ++pauseVersion;
    if (child) await sendPause(child, value, version);
  }
  setHandler(pause, () => setPause(true));
  setHandler(resume, () => setPause(false));
  setHandler(itemAtPause, (id, version) => {
    if (paused && activeItem === id && pauseVersion === version) childAtPause = true;
  });

  setHandler(approvePlan, (approval) => { planApproval = approval; }, {
    validator(approval) {
      approvalSchema.parse(approval);
      if (approval.kind !== "plan" || phase !== "AWAITING_PLAN_APPROVAL"
        || planApproval || !run || !matchesApproval(run, approval)) {
        throw new Error("Plan approval does not match the pending feature, revision, and hash");
      }
    },
  });
  setHandler(approveMerge, (approval) => { mergeApproval = approval; }, {
    validator(approval) {
      approvalSchema.parse(approval);
      if (approval.kind !== "merge" || phase !== "AWAITING_MERGE_APPROVAL" || mergeApproval || !run
        || !matchesApproval(run, approval) || !evidence || approval.integrationSha !== evidence.integrationSha
        || approval.baseSha !== evidence.baseSha || approval.evidenceHash !== evidence.evidenceHash) {
        throw new Error("Merge approval does not match the pending plan, integration, base, and evidence");
      }
    },
  });

  async function checkpoint(resumePhase: FeatureStatus["phase"]) {
    if (paused) {
      phase = "PAUSED";
      await condition(() => !paused);
      phase = resumePhase;
    }
  }

  async function finish(result: FeatureResult): Promise<FeatureResult> {
    phase = result.phase;
    if (run && result.phase !== "COMPLETED") await activities.outcome(run, result);
    await condition(allHandlersFinished);
    return result;
  }

  try {
    const prepared = await activities.preparePlan(plan);
    run = prepared;
    phase = "AWAITING_PLAN_APPROVAL";
    await condition(() => planApproval !== undefined);
    if (!planApproval) throw ApplicationFailure.nonRetryable("Missing plan approval");
    await activities.recordPlanApproval(prepared, planApproval);
    phase = "EXECUTING";

    const remaining = [...plan.workItems];
    const completed = new Set<string>();
    let parentSha = prepared.baseSha;
    while (remaining.length) {
      await checkpoint("EXECUTING");
      const index = remaining.findIndex((item) => item.dependsOn.every((id) => completed.has(id)));
      const next = remaining[index];
      if (!next) throw ApplicationFailure.nonRetryable("No work item has all prerequisites");
      remaining.splice(index, 1);
      activeItem = next.id;
      const handle = await startChild(WorkItemWorkflow, {
        workflowId: `${expectedId}/${next.id}`,
        cancellationType: ChildWorkflowCancellationType.WAIT_CANCELLATION_COMPLETED,
        args: [{
          ...prepared, parentSha, itemId: next.id, activeMs: budget.remaining(),
          maxRepairCycles: plan.budget.maxRepairCycles,
        }],
      });
      child = handle;
      // The start command was already issued if a pause arrived while it was starting.
      if (paused) await sendPause(handle, true, pauseVersion);
      let result: ItemResult;
      try {
        result = await handle.result();
      } finally {
        child = undefined;
        activeItem = undefined;
        childAtPause = false;
      }
      budget.charge(result.spentMs);
      if (!("accepted" in result)) {
        return await finish({
          phase: "BLOCKED", items, reason: "Repair budget exhausted",
          failedItem: { id: next.id, checks: result.checks },
        });
      }
      items.push(result.accepted);
      parentSha = result.accepted.sha;
      completed.add(next.id);
    }

    await checkpoint("EXECUTING");
    evidence = await budget.run(() => activities.report(prepared, items));
    phase = "AWAITING_MERGE_APPROVAL";
    await condition(() => mergeApproval !== undefined);
    await checkpoint("AWAITING_MERGE_APPROVAL");
    const approved = mergeApproval;
    if (!approved) throw ApplicationFailure.nonRetryable("Missing merge approval");
    if (!await activities.finish(prepared, approved)) {
      return await finish({ phase: "BLOCKED", items, evidence, reason: "Fixture head or base changed after review" });
    }
    return await finish({ phase: "COMPLETED", items, evidence });
  } catch (error) {
    if (isCancellation(error)) {
      await CancellationScope.nonCancellable(() => finish({ phase: "CANCELLED", items }));
      throw error;
    }
    return await finish({ phase: "BLOCKED", items, reason: reasonOf(error) });
  }
}
