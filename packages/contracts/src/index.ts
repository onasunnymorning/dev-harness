import { z } from "zod";

const version = z.literal(1);
const nonblank = z.string().min(1).refine((value) => value.trim().length > 0);
const timestamp = z.iso.datetime();
const revision = z.int().positive();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const gitSha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
export const featureIdSchema = z.string().regex(/^FEAT-[0-9]{3,}$/);
const criterionId = z.string().regex(/^AC-[0-9]{2,}$/);
const workItemId = z.string().regex(/^WI-[0-9]{2,}$/);

export const featureSchema = z.strictObject({
  schemaVersion: version,
  id: featureIdSchema,
  repositoryId: digest,
  title: nonblank,
  createdAt: timestamp,
});

export const planSchema = z.strictObject({
  schemaVersion: version,
  featureId: featureIdSchema,
  revision,
  objective: nonblank,
  repository: z.strictObject({
    id: digest,
    baseBranch: nonblank,
    baseSha: gitSha,
  }),
  scope: z.array(nonblank).min(1),
  nonGoals: z.array(nonblank),
  acceptanceCriteria: z.array(z.strictObject({
    id: criterionId,
    description: nonblank,
  })).min(1),
  delivery: z.strictObject({
    strategy: z.enum(["single", "stacked", "parallel"]),
    integrationMode: z.enum(["direct", "atomic"]),
  }),
  workItems: z.array(z.strictObject({
    id: workItemId,
    title: nonblank,
    dependsOn: z.array(workItemId),
    criteria: z.array(criterionId).min(1),
  })).min(1),
  testStrategy: z.array(nonblank).min(1),
  risks: z.array(nonblank),
  budget: z.strictObject({
    maxActiveMinutes: z.int().positive(),
    maxModelSpendUsdCents: z.int().nonnegative(),
    maxRepairCycles: z.int().nonnegative(),
  }),
  approvalRequirements: z.strictObject({
    plan: z.literal(true),
    merge: z.literal(true),
  }),
}).superRefine((plan, context) => {
  const issue = (message: string, path: (string | number)[]) => {
    context.addIssue({ code: "custom", path, message });
  };
  const criterionIds = new Set(plan.acceptanceCriteria.map(({ id }) => id));
  if (criterionIds.size !== plan.acceptanceCriteria.length) {
    issue("Acceptance criterion IDs must be unique", ["acceptanceCriteria"]);
  }

  const items = new Set(plan.workItems.map(({ id }) => id));
  if (items.size !== plan.workItems.length) {
    issue("Work item IDs must be unique", ["workItems"]);
  }

  const coveredCriteria = new Set<string>();
  const dependents = new Map<string, string[]>();
  const remainingDependencies = new Map<string, number>();
  const ready: string[] = [];
  let canCheckCycles = items.size === plan.workItems.length;
  for (const [index, item] of plan.workItems.entries()) {
    for (const criterion of item.criteria) {
      if (!criterionIds.has(criterion)) {
        issue(`Unknown criterion ${criterion}`, ["workItems", index, "criteria"]);
      }
      coveredCriteria.add(criterion);
    }

    const dependencies = new Set(item.dependsOn);
    if (dependencies.size !== item.dependsOn.length) {
      issue("Dependencies must be unique", ["workItems", index, "dependsOn"]);
    }
    remainingDependencies.set(item.id, dependencies.size);
    if (dependencies.size === 0) ready.push(item.id);
    for (const dependency of dependencies) {
      if (!items.has(dependency)) {
        issue(`Unknown dependency ${dependency}`, ["workItems", index, "dependsOn"]);
        canCheckCycles = false;
      }
      const next = dependents.get(dependency) ?? [];
      next.push(item.id);
      dependents.set(dependency, next);
    }
  }
  for (const id of criterionIds) {
    if (!coveredCriteria.has(id)) {
      issue(`Criterion ${id} has no work item`, ["acceptanceCriteria"]);
    }
  }

  // Array iteration visits items appended when their last prerequisite clears.
  for (const id of ready) {
    for (const dependent of dependents.get(id) ?? []) {
      const count = (remainingDependencies.get(dependent) ?? 0) - 1;
      remainingDependencies.set(dependent, count);
      if (count === 0) ready.push(dependent);
    }
  }
  if (canCheckCycles && ready.length !== items.size) {
    issue("Work item dependencies must be acyclic", ["workItems"]);
  }
});

// Keep historical records readable. Apply the local identity policy at authorization time.
export const actorSchema = z.string().regex(/^[A-Za-z0-9@._-]{1,100}$/);

export function assertActor(actor: unknown, expected: unknown): void {
  if (!actorSchema.safeParse(expected).success) {
    throw new Error("Missing or invalid trusted actor. Start a newly approved revision.");
  }
  if (actor !== expected) throw new Error("Actor must match the local plan approver");
}

const approvalFields = {
  schemaVersion: version,
  featureId: featureIdSchema,
  planRevision: revision,
  planHash: digest,
  actor: nonblank,
  approvedAt: timestamp,
};

export const planApprovalSchema = z.strictObject({
  ...approvalFields,
  kind: z.literal("plan"),
});

export const approvalSchema = z.discriminatedUnion("kind", [
  planApprovalSchema,
  z.strictObject({
    ...approvalFields,
    kind: z.literal("merge"),
    integrationSha: gitSha,
    baseSha: gitSha,
    evidenceHash: digest,
  }),
]);

export type Feature = z.infer<typeof featureSchema>;
export type Plan = z.infer<typeof planSchema>;
export type Approval = z.infer<typeof approvalSchema>;

// Keep delivery capabilities separate from the schema used to read archived revisions.
export function assertDeliveryStrategy(plan: Plan): void {
  const { strategy, integrationMode } = plan.delivery;
  if (strategy === "single") return;
  if (integrationMode !== "atomic") {
    throw new Error(`Multiple PRs require atomic integration. Use atomic mode for ${strategy} delivery.`);
  }
  for (const { id, dependsOn } of plan.workItems) {
    if (strategy === "stacked" && dependsOn.length > 1) {
      throw new Error(`Stacked delivery supports at most one immediate parent per child. ${id} depends on ${dependsOn.join(", ")}.`);
    }
    if (strategy === "parallel" && dependsOn.length > 0) {
      throw new Error(`Parallel delivery requires independent work items. ${id} depends on ${dependsOn.join(", ")}.`);
    }
  }
}
