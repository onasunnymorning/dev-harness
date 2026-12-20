import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { assertActor } from "@dh/contracts";
import { redactCredentials } from "@dh/contracts/redaction";
import { Planning, parsePlanningPolicy } from "@dh/planning";
import type { PlanningPolicy } from "@dh/planning";
import { prepareGate, runGate, verifyObservation } from "@dh/quality/gate";
import type { Observation } from "@dh/quality/gate";
import type { LocalStore } from "@dh/storage";
import { z } from "zod";
import { artifactSchema, branchFor, deliveryRequestSchema, oid, orderItems, parseDeliveryApproval } from "./contracts.js";
import { retryOrBlockReason, transientFailure, TransientDeliveryFailure } from "./failures.js";
import type {
  ArtifactRef, Binding, Component, Delivery, DeliveryRequest, DeliveryStatus, MergeApproval, MergeRetry, Pull, Receipt,
} from "./contracts.js";
import { DisposableGit, IntegrationConflict } from "./git.js";
import { GitHubFixturePullRequests, SimulatedMerge } from "./github.js";
import { deliveryStore, OperationBlocked, WriteRejected } from "./journal.js";

export { deliveryStore };

const reviewedCheckpoint = z.strictObject({
  binding: z.strictObject({
    featureId: z.string(), revision: z.int(), planHash: z.string(), policyHash: z.string(),
    baseSha: oid, itemId: z.string(), sha: oid,
  }),
  criteria: z.array(z.strictObject({
    criterionId: z.string(), checks: z.array(artifactSchema).min(1), review: artifactSchema,
  })),
  advisories: z.array(z.unknown()),
});

type CheckEvidence = ArtifactRef & { id: string; status: Observation["status"] };
type Report = {
  binding: Binding; baseSha: string; integrationSha: string;
  checkpoints: DeliveryRequest["checkpoints"]; components: Component[];
  pull: Pull; checks: CheckEvidence[]; criteria: { id: string; checks: string[] }[];
};
type Stopped = Extract<DeliveryStatus, { phase: "BLOCKED" }>;
type Finished = Extract<DeliveryStatus, { phase: "COMPLETED" }>;
export type MergeOutcome = Finished | { phase: "NOT_MERGED" } | { phase: "UNCONFIRMED" };
type Retained = Record<string, unknown> & { conflict?: { left: string; right: string; details: string } };

function redactBlocked<T extends { reason: string; retained: Retained }>(record: T): T {
  const { conflict } = record.retained;
  return {
    ...record, reason: redactCredentials(record.reason),
    ...(conflict && { retained: { ...record.retained, conflict: { ...conflict, details: redactCredentials(conflict.details) } } }),
  };
}

function same(a: unknown, b: unknown): boolean { return JSON.stringify(a) === JSON.stringify(b); }
function bindingOf({ featureId, revision, planHash, policyHash }: Binding): Binding {
  return { featureId, revision, planHash, policyHash };
}

function prefix(binding: Binding) { return `e06-v${binding.revision}`; }

function requiredChecks(policy: PlanningPolicy) {
  return policy.requiredChecks.map(({ id, execution }) => {
    if (!execution) throw new OperationBlocked(`Required check ${id} has no approved executable definition`);
    return { id, ...execution };
  });
}

export class DeliveryEvidenceFailure extends Error {}

type DeliveryOptions = {
  holdAfterBranch?: boolean;
  attempt?: () => number;
  validateMergeRetry?: (request: DeliveryRequest, delivery: Delivery, approval: MergeApproval, retry: MergeRetry) => void;
};

export function deliveryActivities(home: string, git: DisposableGit, apiUrl: string, options: DeliveryOptions = {}) {
  const prs = new GitHubFixturePullRequests(home, apiUrl);
  const merges = new SimulatedMerge(home, apiUrl);

  function withStore<T>(use: (store: LocalStore) => T): T {
    const store = deliveryStore(home);
    try { return use(store); } finally { store.close(); }
  }
  function save(binding: Binding, name: string, data: unknown): ArtifactRef {
    return withStore((store) => {
      const saved = store.putArtifact(binding.featureId, `${prefix(binding)}-${name}.json`,
        Buffer.from(JSON.stringify(data) + "\n"));
      return { artifact: saved.name, sha256: saved.sha256 };
    });
  }
  function read<T>(binding: Binding, reference: ArtifactRef): T {
    return withStore((store) => {
      const record = store.getArtifact(binding.featureId, reference.artifact);
      if (!record || record.artifact.sha256 !== reference.sha256) throw new OperationBlocked("Delivery evidence is missing or stale");
      return JSON.parse(record.content.toString()) as T;
    });
  }
  function approved(binding: Binding) {
    return withStore((store) => {
      const planning = new Planning(store, home, { async propose() { throw new Error("Delivery cannot generate plans"); } });
      return planning.approvedForExecution(binding.featureId, binding);
    });
  }
  function validateCheckpoint(
    binding: Binding, reference: DeliveryRequest["checkpoints"][number], criteria: string[],
    definitions: ReturnType<typeof requiredChecks>, base: ReturnType<DisposableGit["snapshot"]>,
  ): string {
    const record = reviewedCheckpoint.parse(read(binding, reference));
    const { sha } = record.binding;
    if (!same(bindingOf(record.binding), binding) || record.binding.itemId !== reference.itemId || record.binding.baseSha !== git.baseSha
      || !same(record.criteria.map(({ criterionId }) => criterionId).sort(), [...criteria].sort())) {
      throw new OperationBlocked("Work item checkpoint does not match the approved delivery");
    }
    const files = git.snapshot(sha);
    const checks = new Map(definitions.map((check) => [check.id, prepareGate(check, base, files).verification]));
    for (const criterion of record.criteria) {
      const review = read<{ binding: unknown; review?: { reviewedSha: string }; unresolved?: unknown[] }>(binding, criterion.review);
      if (!same(review.binding, record.binding) || review.review?.reviewedSha !== sha || review.unresolved?.length !== 0) {
        throw new OperationBlocked("Work item lacks clear review evidence on its checkpoint");
      }
      const required = new Set(definitions.filter((check) => check.criteria.includes(criterion.criterionId)).map(({ id }) => id));
      for (const pointer of criterion.checks) {
        const check = read<{ binding: unknown; checkId: string; observation?: unknown }>(binding, pointer);
        const verification = checks.get(check.checkId);
        if (!same(check.binding, record.binding) || !verification || !required.delete(check.checkId)
          || verifyObservation(check.observation, verification).status !== "passed") {
          throw new OperationBlocked("Work item lacks passing check evidence on its checkpoint");
        }
      }
      if (required.size) throw new OperationBlocked("Work item lacks complete required check evidence");
    }
    return sha;
  }
  async function publish(branch: string, sha: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (git.publish(branch, sha) && options.holdAfterBranch) {
      console.log(`delivery branch published branch=${branch} sha=${sha}`);
      await delay(60_000, undefined, { signal });
    }
  }
  function blocked(binding: Binding, stage: "delivery" | "merge", reason: string, retained: Retained, retry?: ArtifactRef): Stopped {
    try {
      return persistBlock(binding, stage, reason, retained, retry);
    } catch {
      // A missing report cannot be advertised as a durable decision or trigger another dispatch.
      throw new DeliveryEvidenceFailure(`Could not persist ${stage} failure evidence`);
    }
  }
  function persistBlock(binding: Binding, stage: "delivery" | "merge", reason: string, retained: Retained, retry?: ArtifactRef): Stopped {
    const name = `blocked-${stage}`;
    const record = redactBlocked({ binding, stage, reason, retained });
    const existing = withStore((store) => store.getArtifact(binding.featureId, `${prefix(binding)}-${name}.json`));
    const report = existing && same(redactBlocked(JSON.parse(existing.content.toString()) as typeof record), record)
      ? { artifact: existing.artifact.name, sha256: existing.artifact.sha256 }
      : save(binding, stage === "merge" || existing ? `${name}-${createHash("sha256").update(JSON.stringify(record)).digest("hex")}` : name, record);
    return { phase: "BLOCKED", reason: record.reason, report, ...(retry && { retry }) };
  }

  return {
    async deliver(input: DeliveryRequest, signal: AbortSignal): Promise<Delivery | Stopped> {
      const request = deliveryRequestSchema.parse(input);
      const binding = bindingOf(request);
      const components: Component[] = [];
      let integrationSha = git.baseSha;
      const checks: CheckEvidence[] = [];
      try {
        const { plan, policy, approval } = approved(binding);
        if (plan.repository.id !== git.id || plan.repository.baseBranch !== "main" || plan.repository.baseSha !== git.baseSha
          || git.branch("main") !== git.baseSha) throw new OperationBlocked("Delivery requires the approved disposable fixture and base");
        const definitions = requiredChecks(policy);
        if (!definitions.length || plan.acceptanceCriteria.some(({ id }) => !definitions.some((check) => check.criteria.includes(id)))) {
          throw new OperationBlocked("Integration requires approved executable coverage for every criterion");
        }
        const ordered = orderItems(plan);
        const base = git.snapshot(git.baseSha);
        const byId = new Map(request.checkpoints.map((checkpoint) => [checkpoint.itemId, checkpoint]));
        if (byId.size !== ordered.length || byId.size !== request.checkpoints.length) {
          throw new OperationBlocked("Exactly one reviewed checkpoint is required for each work item");
        }
        const heads = new Map<string, string>();
        for (const item of ordered) {
          const checkpoint = byId.get(item.id);
          if (!checkpoint) throw new OperationBlocked("Missing work item checkpoint");
          const sha = validateCheckpoint(binding, checkpoint, item.criteria, definitions, base);
          const parents = git.parents(sha);
          const parent = parents[0];
          const prereqs = item.dependsOn.map((id) => heads.get(id)!);
          const expected = plan.delivery.strategy === "stacked" ? prereqs[0] ?? git.baseSha : git.baseSha;
          if (parents.length !== 1 || !parent ||
            (plan.delivery.strategy === "single"
              ? ((parent !== git.baseSha && !Array.from(heads.values()).includes(parent))
                || prereqs.some((dependency) => !git.contains(parent, dependency)))
              : parent !== expected)) {
            throw new OperationBlocked("Work item checkpoint ancestry does not match the approved PR topology");
          }
          heads.set(item.id, sha);
        }

        const component = async (item: typeof ordered[number]): Promise<Component> => {
          const sha = heads.get(item.id)!;
          const parent = item.dependsOn[0];
          const head = branchFor(binding, item.id);
          const base = parent ? branchFor(binding, parent) : "main";
          const baseSha = parent ? heads.get(parent)! : git.baseSha;
          approved(binding);
          await publish(head, sha, signal);
          return {
            itemId: item.id, sha, lineage: "checkpointed",
            pull: await prs.ensure(binding, item.id, {
              head, base, headSha: sha, baseSha, title: `${binding.featureId} ${item.id}`,
            }, signal, () => checkPublication(binding, head, sha, base, baseSha)),
          };
        };
        if (plan.delivery.strategy === "parallel") {
          // Drain every independent delivery before returning, including on partial failure.
          const results = await Promise.allSettled(ordered.map(component));
          for (const value of results) if (value.status === "fulfilled") components.push(value.value);
          const failures = results.filter((value) => value.status === "rejected");
          const failed = failures.find(({ reason }) => !transientFailure(reason)) ?? failures[0];
          if (failed) throw failed.reason;
        } else if (plan.delivery.strategy === "stacked") {
          for (const item of ordered) components.push(await component(item));
        } else {
          for (const item of ordered) components.push({ itemId: item.id, sha: heads.get(item.id)!, lineage: "checkpointed" });
        }

        for (const item of ordered) {
          signal.throwIfAborted();
          integrationSha = git.integrate(integrationSha, heads.get(item.id)!, `${binding.featureId}/v${binding.revision}/integration/${item.id}`);
        }
        const final = branchFor(binding, "integration");
        const files = git.snapshot(integrationSha);
        for (const check of definitions) {
          const gate = prepareGate(check, base, files);
          const name = `integration-${check.id}`;
          const expected = { binding, baseSha: git.baseSha, integrationSha, checkId: check.id };
          const stored = withStore((store) => store.getArtifact(binding.featureId, `${prefix(binding)}-${name}.json`));
          if (stored) {
            const saved = JSON.parse(stored.content.toString()) as { expected: unknown; observation: unknown };
            if (!same(saved.expected, expected)) throw new OperationBlocked("Integration check belongs to a different revision");
            const observation = verifyObservation(saved.observation, gate.verification);
            checks.push({ artifact: stored.artifact.name, sha256: stored.artifact.sha256, id: check.id, status: observation.status });
          } else {
            const observation = await runGate(home, `${binding.featureId}/v${binding.revision}/${name}`, gate, signal);
            // These outcomes say nothing about the code. An immutable record would repeat them on every later attempt.
            if (observation.status === "timeout" || observation.status === "infrastructure") {
              throw new TransientDeliveryFailure(`Integration check ${check.id} ${observation.status === "timeout" ? "timed out" : "could not run"}`);
            }
            checks.push({ ...save(binding, name, { expected, observation }), id: check.id, status: observation.status });
          }
        }
        if (checks.some((check) => check.status !== "passed")) throw new OperationBlocked("A required integration check did not pass");
        const previous = withStore((store) => store.getArtifact(binding.featureId, `${prefix(binding)}-integration.json`));
        if (previous && (JSON.parse(previous.content.toString()) as Report).pull.draft !== false) {
          throw new OperationBlocked("Archived draft evidence requires a new approved revision");
        }
        approved(binding);
        await publish(final, integrationSha, signal);
        const pull = await prs.ensureReadyIntegration(binding, {
          head: final, base: "main", headSha: integrationSha, baseSha: git.baseSha, title: `${binding.featureId} integration`,
        }, signal, () => checkPublication(binding, final, integrationSha, "main", git.baseSha));
        const incorporated = components.map((entry) => ({ ...entry, lineage: "incorporated" as const }));
        const details: Report = {
          binding, baseSha: git.baseSha, integrationSha, checkpoints: request.checkpoints, components: incorporated, pull, checks,
          criteria: plan.acceptanceCriteria.map(({ id }) => ({
            id, checks: definitions.filter((check) => check.criteria.includes(id)).map((check) => check.id),
          })),
        };
        const report = save(binding, "integration", details);
        return { integrationSha, baseSha: git.baseSha, evidenceHash: report.sha256, report, pull,
          components: incorporated, planApprover: approval.actor };
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof IntegrationConflict) {
          return blocked(binding, "delivery", error.message, {
            checkpoints: request.checkpoints, components, conflict: { left: error.left, right: error.right, details: error.details },
          });
        }
        return blocked(binding, "delivery", retryOrBlockReason(error, "Delivery", options.attempt?.() ?? 1),
          { checkpoints: request.checkpoints, components, integrationSha, checks });
      }
    },

    async finish(request: DeliveryRequest, delivery: Delivery, approval: MergeApproval, signal: AbortSignal, retry?: MergeRetry): Promise<Finished | Stopped> {
      const binding = bindingOf(request);
      try {
        if (retry) options.validateMergeRetry?.(request, delivery, approval, retry);
        parseDeliveryApproval(binding, delivery, approval);
        if (delivery.report.sha256 !== delivery.evidenceHash) throw new OperationBlocked("Exact integration approval is required");
        const report = read<Report>(binding, delivery.report);
        if (!same(report.binding, binding) || !same(report.pull, delivery.pull)
          || report.baseSha !== delivery.baseSha || report.integrationSha !== delivery.integrationSha
          || !same(report.checkpoints, request.checkpoints) || !same(report.components, delivery.components)) {
          throw new OperationBlocked("Integration report does not match the approved delivery");
        }
        // The approved snapshot stays available when recovering a merge that already advanced main.
        const policy = read<unknown>(binding, { artifact: `plan-v${binding.revision}-policy.json`, sha256: binding.policyHash });
        const definitions = requiredChecks(parsePlanningPolicy(policy));
        const ids = definitions.map(({ id }) => id);
        if (!ids.length || !same(report.checks.map(({ id }) => id), ids) || report.baseSha !== git.baseSha) {
          throw new OperationBlocked("Integration evidence does not include every approved check on the approved base");
        }
        const base = git.snapshot(report.baseSha);
        const files = git.snapshot(report.integrationSha);
        const verified = new Map(definitions.map((check) => [check.id, prepareGate(check, base, files).verification]));
        for (const check of report.checks) {
          const record = read<{ expected: unknown; observation: unknown }>(binding, check);
          if (!same(record.expected, { binding, baseSha: report.baseSha, integrationSha: report.integrationSha, checkId: check.id })
            || check.status !== "passed" || verifyObservation(record.observation, verified.get(check.id)!).status !== "passed") {
            throw new OperationBlocked("Integration checks do not match the approved head and base");
          }
        }
        const receipt = await merges.apply(binding, delivery, ids, () => {
          // Reconcile existing receipts first. Never trust the supplied delivery for a new write.
          const { approval: planApproval } = approved(binding);
          assertActor(delivery.planApprover, planApproval.actor);
          assertActor(approval.actor, planApproval.actor);
        }, signal, retry);
        return complete(binding, delivery, approval, receipt);
      } catch (error) {
        signal.throwIfAborted();
        return blocked(binding, "merge", retryOrBlockReason(error, "Merge", options.attempt?.() ?? 1), {
          delivery, approval, ...(retry && { retry }), ...(error instanceof WriteRejected && { rejection: error.evidence }),
        }, !retry && error instanceof WriteRejected && error.attempt === 1 ? error.evidence : undefined);
      }
    },

    /** Establish what an interrupted `finish` left behind. Only reads the remote state, so it can never submit a merge. */
    async reconcileMerge(request: DeliveryRequest, delivery: Delivery, approval: MergeApproval, signal: AbortSignal): Promise<MergeOutcome> {
      const binding = bindingOf(request);
      parseDeliveryApproval(binding, delivery, approval);
      if (!merges.submitted(binding)) return { phase: "NOT_MERGED" };
      const receipt = await merges.receipt(binding, delivery, signal);
      return receipt ? complete(binding, delivery, approval, receipt) : { phase: "UNCONFIRMED" };
    },
  };

  function complete(binding: Binding, delivery: Delivery, approval: MergeApproval, receipt: Receipt): Finished {
    const current = git.branch("main");
    if (!current || !git.contains(current, receipt.mergedSha)) {
      throw new OperationBlocked("Protected fixture base does not contain the recorded merge");
    }
    const report = save(binding, "completion", {
      binding, approval, receipt, integrationReport: delivery.report,
      components: delivery.components.map(({ itemId, sha, pull }) => ({
        itemId, sha, ...(pull && { pull: pull.number }), lineage: "incorporated",
      })),
    });
    return { phase: "COMPLETED", delivery, mergedSha: receipt.mergedSha, report };
  }

  function checkPublication(binding: Binding, head: string, headSha: string, base: string, baseSha: string): void {
    approved(binding);
    if (git.branch(head) !== headSha || git.branch(base) !== baseSha) {
      throw new OperationBlocked("PR refs changed before submission");
    }
  }
}
