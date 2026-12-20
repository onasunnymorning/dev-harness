import { OpenCodeFixtureAgent } from "@dh/agents/opencode";
import type { SourceFile } from "@dh/agents";
import { Planning } from "@dh/planning";
import type { PlanningPolicy } from "@dh/planning";
import type { Plan } from "@dh/contracts";
import { LocalStore } from "@dh/storage";
import { mapEvidence, redactFindings, repairFeedback, runRequestSchema, validateReview } from "./contracts.js";
import type {
  ArtifactRef, Attempt, CheckDefinition, CheckResult, Finding, QualityResult, Review, ReviewResult, Run, RunRequest,
} from "./contracts.js";
import { candidateDiff, createCandidate, publishCandidate, readSource, sourcePath, valueSource } from "./fixture.js";
import type { Fixture } from "./fixture.js";
import { prepareGate, runGate, verifyObservation } from "./gate.js";
import { OfflineFixtureReviewer } from "./reviewer.js";
import type { Reviewer } from "./reviewer.js";

type ReviewRecord = {
  binding: ReturnType<typeof bind>; review: Review; prior: Finding[];
  checks: CheckResult[]; unresolved: Finding[]; advisories: Finding[];
};
type Observed = { status: CheckResult["status"] };
type CheckRecord = { binding: ReturnType<typeof bind>; checkId: string; observation: Observed };
/** One required check on one candidate: run it, or confirm that saved evidence still applies. */
export type CheckGate = {
  run(key: string, signal: AbortSignal): Promise<Observed>;
  verify(observation: unknown): Observed;
};
type Controls = { persistentFailure?: boolean; reviewer?: Reviewer };
export type QualityWorkspace = {
  artifactPrefix: "e05" | "e08";
  /** Return the approved checks, or throw when this workspace does not support the plan. */
  select(plan: Plan, policy: PlanningPolicy): CheckDefinition[];
  /** Prepare a candidate once. The result creates the gate for each check on it. */
  gates(run: Run, sha: string): (check: CheckDefinition) => CheckGate;
  diff(sha: string): string;
  publish(run: Run, sha: string): void;
};

function bind(run: Run, sha: string) {
  return {
    featureId: run.featureId, revision: run.revision, planHash: run.planHash, policyHash: run.policyHash,
    baseSha: run.baseSha, itemId: run.itemId, sha,
  };
}

function same(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** Support for the disposable fixtures: isolated verifiers on one known base. */
export function fixtureWorkspace(
  home: string, fixture: { repositoryId: string; baseSha: string }, snapshot: (sha: string) => SourceFile[],
): Pick<QualityWorkspace, "select" | "gates"> {
  return {
    select(plan, policy) {
      if (plan.repository.id !== fixture.repositoryId || plan.repository.baseBranch !== "main"
        || plan.repository.baseSha !== fixture.baseSha) {
        throw new Error("Quality execution requires one work item and the approved disposable fixture base");
      }
      return policy.requiredChecks.map(({ id, execution }) => {
        if (!execution) throw new Error(`Required check ${id} needs an approved executable definition`);
        return { id, ...execution };
      });
    },
    gates(run, sha) {
      const files = snapshot(sha);
      const base = snapshot(run.baseSha);
      return (check) => {
        const gate = prepareGate(check, base, files);
        return {
          run: (key, signal) => runGate(home, key, gate, signal),
          verify: (observation) => verifyObservation(observation, gate.verification),
        };
      };
    },
  };
}

export function qualityActivities(home: string, fixture: Fixture, controls: Controls = {}) {
  const reviewer = controls.reviewer ?? new OfflineFixtureReviewer(home, fixture);
  const pipeline = qualityPipeline(home, {
    ...fixtureWorkspace(home, fixture, (sha) => readSource(fixture, sha)),
    artifactPrefix: "e05",
    diff: (sha) => candidateDiff(fixture, sha),
    publish: (run, sha) => publishCandidate(fixture, run.featureId, run.revision, sha),
  }, reviewer);
  return {
    ...pipeline,
    async propose(run: Run, number: number, previous: Attempt | undefined, signal: AbortSignal) {
      const before = previous?.sha ?? fixture.baseSha;
      const replacement = valueSource(controls.persistentFailure ? 1 : [1, 2, 3][Math.min(number, 2)] ?? 3);
      const agent = new OpenCodeFixtureAgent(home, { replacement });
      const result = await agent.execute({
        featureId: run.featureId, planRevision: run.revision, workItemId: run.itemId, attempt: number,
        workspaceId: `e05-${run.featureId}-v${run.revision}-${run.itemId}`, baseSha: before,
        role: number ? "repair" : "implementer", model: { provider: "fixture", id: "coder" },
        context: JSON.stringify({
          task: "Update the synthetic fixture source", approvedPlan: run.planHash, approvedPolicy: run.policyHash,
          // JSON escaping can double the length. The agent request allows 4,096 characters in total.
          ...(previous && { feedback: repairFeedback(previous, 1_800) }),
        }),
        criteria: run.criteria.map(({ id, description }) => `${id}: ${description}`),
        allowedWrites: [sourcePath], source: { files: readSource(fixture, before) },
        budget: { maxRequests: 6, timeoutMs: 12_000, maxModelSpendUsdCents: 0 },
      }, () => {}, signal);
      signal.throwIfAborted();
      if (result.status !== "succeeded" || !result.checkpoint) throw new Error("Offline implementer did not produce a checkpoint");
      const recovered = await agent.recover(result.checkpoint);
      const source = recovered.find(({ path }) => path === sourcePath);
      if (!source) throw new Error("Implementer checkpoint is missing its source file");
      signal.throwIfAborted();
      return createCandidate(fixture, source.content, `${run.featureId}/v${run.revision}/${run.itemId}/try-${number}`);
    },
  };
}

export function qualityPipeline(home: string, workspace: QualityWorkspace, reviewer: Reviewer) {
  const plannerFor = (store: LocalStore) => new Planning(store, home, {
    async propose() { throw new Error("Execution cannot draft a plan"); },
  });
  const runPrefix = (run: Run) => `${workspace.artifactPrefix}-v${run.revision}-${run.itemId.toLowerCase()}`;
  const resultPrefix = (run: Run, number: number) => `${runPrefix(run)}-try-${number}`;
  return {
    async load(request: RunRequest): Promise<Run> {
      const binding = runRequestSchema.parse(request);
      const store = new LocalStore(home);
      try {
        const { plan, policy } = plannerFor(store).approvedForExecution(binding.featureId, binding);
        const checks = workspace.select(plan, policy);
        if (plan.delivery.strategy !== "single"
          || plan.workItems.length !== 1 || !plan.workItems[0] || plan.workItems[0].id.length > 20) {
          throw new Error("Quality execution requires one work item and the approved disposable fixture base");
        }
        if (plan.budget.maxActiveMinutes > 240 || plan.budget.maxRepairCycles > 3) {
          throw new Error("E05 fixture execution budget exceeds its supported limits");
        }
        const item = plan.workItems[0];
        if (!checks.length || plan.acceptanceCriteria.some(({ id }) => !checks.some((check) => check.criteria.includes(id)))) {
          throw new Error("Every criterion requires approved executable check coverage");
        }
        return {
          ...binding, baseSha: plan.repository.baseSha, itemId: item.id, criteria: plan.acceptanceCriteria,
          checks, maxRepairCycles: plan.budget.maxRepairCycles,
          activeMs: plan.budget.maxActiveMinutes * 60_000,
        };
      } finally { store.close(); }
    },

    async checks(run: Run, number: number, sha: string, signal: AbortSignal): Promise<CheckResult[]> {
      workspace.diff(sha);
      const gateFor = workspace.gates(run, sha);
      const output: CheckResult[] = [];
      for (const check of run.checks) {
        const key = resultPrefix(run, number);
        const name = `${key}-check-${check.id}.json`;
        const gate = gateFor(check);
        const found = read<CheckRecord>(run, name);
        if (found) {
          assertCheck(run, sha, check, found.value);
          const observation = gate.verify(found.value.observation);
          output.push({ ...found.ref, id: check.id, sha, status: observation.status });
          continue;
        }
        signal.throwIfAborted();
        const observation = await gate.run(`${run.featureId}/${key}/${check.id}`, signal);
        const ref = save(run, name, { binding: bind(run, sha), checkId: check.id, observation });
        output.push({ ...ref, id: check.id, sha, status: observation.status });
      }
      return output;
    },

    async review(
      run: Run, number: number, sha: string, checks: CheckResult[], prior: Finding[], signal: AbortSignal,
    ): Promise<ReviewResult> {
      const diff = workspace.diff(sha);
      const safePrior = redactFindings(prior);
      const name = `${resultPrefix(run, number)}-review.json`;
      const found = read<ReviewRecord>(run, name);
      if (found) {
        if (!same(found.value.binding, bind(run, sha)) || !same(redactFindings(found.value.prior), safePrior)
          || !same(found.value.checks, checks)) throw new Error("Cached review does not match the candidate and evidence");
        return reviewResult(found.ref, found.value);
      }
      const raw = await reviewer.review({
        operationId: `${run.featureId}/${resultPrefix(run, number)}`, run, sha, diff, prior: safePrior, checks,
      }, signal);
      const decision = validateReview(run, sha, raw, checks, safePrior);
      const record = { binding: bind(run, sha), prior: safePrior, checks, ...decision };
      const ref = save(run, name, record);
      return reviewResult(ref, record);
    },

    async accept(run: Run, attempt: Attempt, signal: AbortSignal): Promise<ArtifactRef> {
      const { featureId, revision, planHash, policyHash } = run;
      const current = await qualityPipeline(home, workspace, reviewer).load({ featureId, revision, planHash, policyHash });
      if (!same(run, current)) throw new Error("Approved execution binding changed");
      const { sha, review, number } = attempt;
      const refs = mapEvidence(run, attempt);
      workspace.diff(sha);
      const gateFor = workspace.gates(run, sha);
      for (const check of attempt.checks) {
        const definition = run.checks.find(({ id }) => id === check.id)!;
        const name = `${resultPrefix(run, number)}-check-${check.id}.json`;
        const saved = read<CheckRecord>(run, name);
        if (!saved || !matchesRef(saved.ref, check) || saved.value.observation.status !== "passed") {
          throw new Error("Passing check artifact is missing or invalid");
        }
        assertCheck(run, sha, definition, saved.value);
        gateFor(definition).verify(saved.value.observation);
      }
      const name = `${resultPrefix(run, number)}-review.json`;
      const saved = read<ReviewRecord>(run, name);
      if (!review || !saved || !matchesRef(saved.ref, review) || !same(saved.value.binding, bind(run, sha))
        || !same(saved.value.checks, attempt.checks) || !same(reviewResult(saved.ref, saved.value), review)) {
        throw new Error("Current review artifact is missing or invalid");
      }
      const verified = validateReview(run, sha, saved.value.review, attempt.checks, saved.value.prior);
      if (verified.unresolved.length) throw new Error("Current review contains unresolved findings");
      const store = new LocalStore(home);
      try {
        return store.withCurrentApproval(run.featureId, run, () => {
          plannerFor(store).approvedForExecution(run.featureId, run);
          signal.throwIfAborted();
          workspace.publish(run, sha);
          const name = `${runPrefix(run)}-acceptance.json`;
          const expected = { binding: bind(run, sha), criteria: refs, advisories: verified.advisories };
          const existing = store.getArtifact(run.featureId, name);
          if (existing) {
            const record = JSON.parse(existing.content.toString()) as typeof expected;
            if (!same({ ...record, advisories: redactFindings(record.advisories) }, expected)) {
              throw new Error("Existing acceptance does not match the candidate and evidence");
            }
            return { artifact: existing.artifact.name, sha256: existing.artifact.sha256 };
          }
          const artifact = store.putArtifact(run.featureId, name, Buffer.from(JSON.stringify(expected) + "\n"));
          return { artifact: artifact.name, sha256: artifact.sha256 };
        });
      } finally { store.close(); }
    },

    async report(run: Run, attempts: Attempt[], status: QualityResult["status"], reason?: string,
      acceptance?: ArtifactRef): Promise<ArtifactRef> {
      return save(run, `${runPrefix(run)}-${status}.json`, {
        run, attempts, status, ...(reason && { reason }), ...(acceptance && { acceptance }),
      });
    },
  };

  function save(run: Run, name: string, value: unknown): ArtifactRef {
    const store = new LocalStore(home);
    try {
      const artifact = store.putArtifact(run.featureId, name, Buffer.from(JSON.stringify(value) + "\n"));
      return { artifact: artifact.name, sha256: artifact.sha256 };
    } finally { store.close(); }
  }

  function read<T>(run: Run, name: string): { value: T; ref: ArtifactRef } | undefined {
    const store = new LocalStore(home);
    try {
      const item = store.getArtifact(run.featureId, name);
      return item ? { value: JSON.parse(item.content.toString()) as T, ref: { artifact: name, sha256: item.artifact.sha256 } } : undefined;
    } finally { store.close(); }
  }
}

function matchesRef(expected: ArtifactRef, received: ArtifactRef): boolean {
  return expected.artifact === received.artifact && expected.sha256 === received.sha256;
}
function assertCheck(run: Run, sha: string, check: CheckDefinition, record: CheckRecord): void {
  if (!same(record.binding, bind(run, sha)) || record.checkId !== check.id) throw new Error("Check artifact is from a different execution");
}
function reviewResult(ref: ArtifactRef, record: ReviewRecord): ReviewResult {
  return { ...ref, reviewedSha: record.review.reviewedSha, unresolved: record.unresolved, advisories: record.advisories };
}

export type QualityActivities = ReturnType<typeof qualityActivities>;
