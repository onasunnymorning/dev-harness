import { CancellationScope, isCancellation, proxyActivities } from "@temporalio/workflow";
import { checkStageTimeouts } from "@dh/delivery";
import type { ArtifactRef, Attempt, CheckResult, Finding, QualityResult, ReviewResult, Run, RunRequest } from "@dh/quality";

const shared = {
  heartbeatTimeout: "3 seconds",
  cancellationType: "WAIT_CANCELLATION_COMPLETED",
  retry: { maximumAttempts: 3, maximumInterval: "3 seconds" },
} as const;
const { checks: runChecks } = proxyActivities<{
  checks(run: Run, number: number, sha: string): Promise<CheckResult[]>;
}>({ ...shared, ...checkStageTimeouts });
const activities = proxyActivities<{
  load(request: RunRequest): Promise<Run>;
  propose(run: Run, number: number, previous: Attempt | null): Promise<string>;
  review(run: Run, number: number, sha: string, checks: CheckResult[], prior: Finding[]): Promise<ReviewResult>;
  accept(run: Run, attempt: Attempt): Promise<ArtifactRef>;
  report(run: Run, attempts: Attempt[], status: QualityResult["status"], reason?: string, acceptance?: ArtifactRef): Promise<ArtifactRef>;
}>({
  startToCloseTimeout: "90 seconds",
  scheduleToCloseTimeout: "180 seconds",
  ...shared,
});

type Outcome = { acceptance: ArtifactRef } | { reason: string };

export async function QualityWorkItemWorkflow(request: RunRequest): Promise<QualityResult> {
  const run = await activities.load(request);
  const attempts: Attempt[] = [];
  let stage = "implementation";
  let outcome: Outcome;
  try {
    outcome = await CancellationScope.withTimeout(run.activeMs, async () => {
      let prior: Finding[] = [];
      for (let number = 0; number <= run.maxRepairCycles; number++) {
        stage = number ? "repair" : "implementation";
        const sha = await activities.propose(run, number, attempts.at(-1) ?? null);
        const attempt: Attempt = { number, sha, checks: [] };
        attempts.push(attempt);
        stage = "required checks";
        attempt.checks = await runChecks(run, number, sha);
        if (attempt.checks.some(({ status }) => status === "timeout" || status === "infrastructure")) {
          return { reason: "A required check timed out or could not run" };
        }
        if (attempt.checks.some(({ status }) => status !== "passed")) continue;
        stage = "independent review";
        attempt.review = await activities.review(run, number, sha, attempt.checks, prior);
        prior = attempt.review.unresolved;
        if (prior.length) continue;
        stage = "acceptance evidence";
        return { acceptance: await activities.accept(run, attempt) };
      }
      return { reason: "Repair budget exhausted with failing checks or open blocking findings" };
    });
  } catch (error) {
    if (isCancellation(error) && CancellationScope.current().consideredCancelled) throw error;
    outcome = { reason: isCancellation(error) ? "Active time budget exhausted" : `Could not verify ${stage}` };
  }
  if ("acceptance" in outcome) {
    return { status: "accepted", attempts, report: await activities.report(run, attempts, "accepted", undefined, outcome.acceptance) };
  }
  return {
    status: "blocked", attempts, reason: outcome.reason,
    report: await activities.report(run, attempts, "blocked", outcome.reason),
  };
}
