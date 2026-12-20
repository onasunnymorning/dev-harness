import {
  ActivityCancellationType, ActivityFailure, ApplicationFailure, CancellationScope, condition, defineQuery, defineSignal, defineUpdate,
  isCancellation, patched, proxyActivities, setHandler, workflowInfo,
} from "@temporalio/workflow";
import { assertDeliveryApproval, bindingSchema, checkStageTimeouts, deliveryEvidenceFailure, deliveryRetry, parseDeliveryApproval } from "@dh/delivery";
import type { ArtifactRef, Binding, Delivery, DeliveryRequest, MergeApproval } from "@dh/delivery";
import type { Attempt } from "@dh/quality";
import {
  decisionUpdate, executionId, executionQuery, legacyPublicText, mergeStage, mergeUpdate, parseDecision,
  pauseSignal, publicText, resumeSignal, validateDecision,
} from "@dh/reporting";
import type { Choice, Decision, ExecutionStatus, Phase, Proposal, Snapshot } from "@dh/reporting";
import type { ExecutionActivities } from "./e08-activities.js";
import { policyFailureReasons } from "./e08-failures.js";
import type { PolicyFailureType } from "./e08-failures.js";

const activityOptions = {
  startToCloseTimeout: "220 seconds",
  scheduleToCloseTimeout: "460 seconds",
  heartbeatTimeout: "3 seconds",
  cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
} as const;
const retry = { maximumAttempts: 3, maximumInterval: "3 seconds" } as const;
const activities = proxyActivities<Omit<ExecutionActivities, "load" | "checks" | "deliver" | "finish" | "reconcileMerge">>({
  ...activityOptions, retry,
});
// A failed load closes the execution, and its ID cannot start again. Outlast a short storage outage.
const { load } = proxyActivities<Pick<ExecutionActivities, "load">>({
  ...activityOptions, retry: { maximumAttempts: 10, maximumInterval: "10 seconds" },
});
const { checks: runChecks } = proxyActivities<Pick<ExecutionActivities, "checks">>({ ...activityOptions, ...checkStageTimeouts, retry });
const { deliver } = proxyActivities<Pick<ExecutionActivities, "deliver">>({
  ...activityOptions, ...checkStageTimeouts, retry: deliveryRetry,
});
const { finish, reconcileMerge } = proxyActivities<Pick<ExecutionActivities, "finish" | "reconcileMerge">>({
  ...activityOptions, retry: deliveryRetry,
});
const statusQuery = defineQuery<ExecutionStatus>(executionQuery);
const decide = defineUpdate<Decision, [Decision]>(decisionUpdate);
const approveMerge = defineUpdate<void, [MergeApproval]>(mergeUpdate);
const pause = defineSignal(pauseSignal);
const resume = defineSignal(resumeSignal);
type Terminal = "COMPLETED" | "BLOCKED" | "CANCELLED";

class ActiveTimeExhausted extends Error {}
class StageFailed extends Error {}

export async function ReportedFeatureWorkflow(input: Binding): Promise<ExecutionStatus> {
  const binding = bindingSchema.parse(input);
  if (workflowInfo().workflowId !== executionId(binding)) {
    throw ApplicationFailure.nonRetryable("Execution ID does not match its approved revision");
  }
  let status: ExecutionStatus = { binding, phase: "EXECUTING" };
  setHandler(statusQuery, () => status);
  const { run, planApproval, planApprover, modelLimitCents, localBranch } = await load(binding);
  const attempts: Attempt[] = [];
  const proposals: Proposal[] = [];
  const decisions: Decision[] = [];
  let activeMs = 0;
  let generation = 0;
  let paused = false;
  let mergeApproval: MergeApproval | undefined;
  let decision: Decision | undefined;
  let acceptance: ArtifactRef | undefined;
  let delivery: Delivery | undefined;
  let deliveryOutcome: ArtifactRef | undefined;
  let mergedSha: string | undefined;
  let request: DeliveryRequest | undefined;
  let mergeStarted = false;
  let stage = "implementation";
  setHandler(pause, () => { paused = true; });
  setHandler(resume, () => { paused = false; });
  // Temporal replays accepted Updates without running their validators. Preserve
  // the original parsing order for recorded payloads and gate new submissions.
  setHandler(decide, (input) => {
    const validated = parseDecision(status, input);
    decision = validated;
    decisions.push(validated);
    return validated;
  }, { validator(input) {
    if (decision) throw new Error("A decision was already recorded for this escalation");
    validateDecision(status, input, planApprover);
  } });
  setHandler(approveMerge, (approval) => {
    mergeApproval = parseDeliveryApproval(binding, delivery!, approval);
  }, { validator(approval) {
    if (status.phase !== "AWAITING_MERGE_APPROVAL" || !delivery || mergeApproval) {
      throw new Error("No pending integration approval");
    }
    if (delivery.planApprover !== planApprover) throw new Error("Delivery does not match the plan approver");
    assertDeliveryApproval(binding, delivery, approval);
  } });

  async function record(phase: Phase, reason?: string, options?: Choice[]): Promise<void> {
    const summary = reason && (patched("e08-credential-redaction") ? publicText(reason) : legacyPublicText(reason));
    const snapshot: Snapshot = {
      binding, phase, stage, at: new Date().toISOString(), activeMs, activeLimitMs: run.activeMs, modelLimitCents, repairLimit: run.maxRepairCycles,
      baseSha: run.baseSha, itemId: run.itemId, criteria: run.criteria, attempts, proposals, decisions, planApproval,
      ...(acceptance && { acceptance }), ...(delivery && { delivery }), ...(mergeApproval && { mergeApproval }),
      ...(deliveryOutcome && { deliveryOutcome }), ...(mergedSha && { mergedSha }),
      ...(localBranch && acceptance && { localBranch: { name: localBranch, sha: attempts.at(-1)!.sha } }),
      ...(summary && { reason: summary }), ...(options && { options }),
    };
    const report = await activities.report(++generation, snapshot);
    status = { phase, binding, report, ...(summary && { reason: summary }), ...(options && { options }), ...(delivery && { delivery }) };
  }

  async function active<T>(phase: Phase, name: string, action: (remainingMs: number) => Promise<T>): Promise<T> {
    stage = name;
    if (paused) {
      await record("PAUSED");
      await condition(() => !paused);
    }
    const remaining = run.activeMs - activeMs;
    if (remaining <= 0) throw new ActiveTimeExhausted();
    await record(phase);
    const started = Date.now();
    try {
      return await CancellationScope.withTimeout(remaining, () => action(remaining));
    } catch (error) {
      if (isCancellation(error) && !CancellationScope.current().consideredCancelled) throw new ActiveTimeExhausted();
      if (isCancellation(error)) throw error;
      const cause = error instanceof ActivityFailure ? error.cause : undefined;
      if (cause instanceof ApplicationFailure && cause.type === deliveryEvidenceFailure) throw error;
      if (cause instanceof ApplicationFailure && cause.nonRetryable && cause.type && Object.hasOwn(policyFailureReasons, cause.type)) {
        throw new StageFailed(policyFailureReasons[cause.type as PolicyFailureType]);
      }
      throw new StageFailed(`Could not verify ${name}. Any recorded checkpoint or operation receipt is retained.`);
    } finally {
      activeMs += Date.now() - started;
    }
  }

  async function resolve(reason: string, canRetry = false): Promise<Choice> {
    decision = undefined;
    const options: Choice[] = canRetry && activeMs < run.activeMs ? ["retry", "replan", "cancel"] : ["replan", "cancel"];
    await record("BLOCKED", reason, options);
    await condition(() => decision !== undefined);
    return decision!.choice;
  }

  async function end(phase: Terminal, reason?: string) {
    await record(phase, reason);
    return status;
  }

  function endDecision(choice: Choice, reason: string) {
    return end(choice === "cancel" ? "CANCELLED" : "BLOCKED",
      choice === "replan" ? "A newly approved plan is required. " + reason : reason);
  }

  async function stop(reason: string) {
    return endDecision(await resolve(reason), reason);
  }

  async function quality(): Promise<ExecutionStatus | undefined> {
    let prior: NonNullable<Attempt["review"]>["unresolved"] = [];
    for (let number = 0; number <= run.maxRepairCycles; number++) {
      const proposal = await active("EXECUTING", number ? "repair" : "implementation",
        (remaining) => activities.propose(run, number, attempts.at(-1) ?? null, remaining));
      proposals.push(proposal);
      if (!proposal.sha) {
        const reason = proposal.problem ?? "No candidate checkpoint was produced";
        if (proposal.retryable && number < run.maxRepairCycles) {
          const choice = await resolve(reason, true);
          if (choice === "retry") continue;
          return end(choice === "cancel" ? "CANCELLED" : "BLOCKED", reason);
        }
        return stop(reason);
      }
      const attempt: Attempt = { number, sha: proposal.sha, checks: [] };
      attempts.push(attempt);
      attempt.checks = await active("VALIDATING", "required checks", () => runChecks(run, number, attempt.sha));
      if (attempt.checks.some(({ status }) => status === "timeout" || status === "infrastructure")) {
        const reason = "A required check timed out or could not run";
        const choice = await resolve(reason, number < run.maxRepairCycles);
        if (choice === "retry") continue;
        return end(choice === "cancel" ? "CANCELLED" : "BLOCKED", reason);
      }
      if (attempt.checks.some(({ status }) => status !== "passed")) continue;
      attempt.review = await active("REVIEWING", "independent review", () => activities.review(run, attempt, prior));
      prior = attempt.review.unresolved;
      if (prior.length) continue;
      acceptance = await active("VALIDATING", "checkpoint acceptance", () => activities.accept(run, attempt));
      return undefined;
    }
    return stop("Repair budget exhausted with failing checks or open findings");
  }

  /** An interrupted merge may have landed. Returns undefined when it did, or a note for the stop reason. */
  async function interruptedMerge(): Promise<string | undefined> {
    if (!mergeStarted || !patched("e08-interrupted-merge")) return "";
    try {
      const outcome = await reconcileMerge(request!, delivery!, mergeApproval!);
      if (outcome.phase === "NOT_MERGED") return "";
      if (outcome.phase === "COMPLETED") {
        mergedSha = outcome.mergedSha;
        deliveryOutcome = outcome.report;
        stage = "archived delivery";
        return undefined;
      }
    } catch (error) {
      if (isCancellation(error)) throw error;
    }
    return " A merge was submitted and its outcome is unconfirmed. Check the base branch before continuing.";
  }

  try {
    const stopped = await quality();
    if (stopped) return stopped;
    if (localBranch) {
      stage = "local branch";
      return await end("COMPLETED");
    }
    const pending = { ...binding, checkpoints: [{ ...acceptance!, itemId: run.itemId }] };
    request = pending;
    const pushed = await active("DELIVERING", "integration and pull request", () => deliver(pending));
    if ("phase" in pushed) {
      deliveryOutcome = pushed.report;
      return await stop(pushed.reason);
    }
    delivery = pushed;
    stage = "integration approval";
    await record("AWAITING_MERGE_APPROVAL");
    await condition(() => mergeApproval !== undefined);
    let result = await active("MERGING", mergeStage, () => {
      mergeStarted = true;
      return finish(pending, pushed, mergeApproval!);
    });
    deliveryOutcome = result.report;
    if (result.phase === "BLOCKED" && result.retry && patched("e08-confirmed-merge-retry")) {
      const choice = await resolve(result.reason, true);
      if (choice !== "retry") return await endDecision(choice, result.reason);
      const retry = { decisionReport: decision!.evidence, rejection: result.retry };
      result = await active("MERGING", mergeStage, () => finish(pending, pushed, mergeApproval!, retry));
      deliveryOutcome = result.report;
    }
    if (result.phase === "BLOCKED") return await stop(result.reason);
    mergedSha = result.mergedSha;
    stage = "archived delivery";
    return await end("COMPLETED");
  } catch (error) {
    if (isCancellation(error) && CancellationScope.current().consideredCancelled) {
      return CancellationScope.nonCancellable(async () => {
        const note = await interruptedMerge();
        return note === undefined ? end("COMPLETED") : end("CANCELLED", "Execution cancelled. Prior evidence is retained." + note);
      });
    }
    // Report publication failures must surface as failures. Generating another report would hide the missing evidence.
    if (!(error instanceof ActiveTimeExhausted) && !(error instanceof StageFailed)) throw error;
    const reason = error instanceof ActiveTimeExhausted ? "Active time budget exhausted" : error.message;
    const note = await CancellationScope.nonCancellable(interruptedMerge);
    try {
      if (note === undefined) return await CancellationScope.nonCancellable(() => end("COMPLETED"));
      return await stop(note ? `${reason.replace(/\.?$/, ".")}${note}` : reason);
    } catch (decisionError) {
      if (isCancellation(decisionError) && CancellationScope.current().consideredCancelled) {
        return CancellationScope.nonCancellable(() => end("CANCELLED", "Execution cancelled after the active time limit." + (note ?? "")));
      }
      throw decisionError;
    }
  }
}
