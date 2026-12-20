import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { assertDeliveryStrategy, assertPlanLimits, checkLimits } from "@dh/contracts";
import type { Plan } from "@dh/contracts";
import { modelRoutingSchema } from "./models.js";
import { projectsSchema } from "./projects.js";
import type { ProjectPolicy } from "./projects.js";

export const checkExecutionSchema = z.strictObject({
  argv: z.tuple([
    z.literal("node"),
    z.string().regex(/^src\/(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.mjs$/).max(180),
  ]).rest(z.string().max(200).refine((arg) => !arg.includes("\0"))).refine((argv) => argv.length <= 12),
  protectedPaths: z.array(z.string().regex(/^src\/(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*$/).max(180)).max(31)
    .refine((paths) => new Set(paths).size === paths.length, "Duplicate protected check paths").optional(),
  timeoutMs: z.int().min(100).max(checkLimits.timeoutMs),
  criteria: z.array(z.string().regex(/^AC-[0-9]{2,}$/)).min(1).max(30)
    .refine((ids) => new Set(ids).size === ids.length, "Duplicate criterion IDs"),
});

const policySchema = z.strictObject({
  schemaVersion: z.literal(1),
  limits: z.strictObject({
    maxActiveMinutes: z.int().positive(),
    maxModelSpendUsdCents: z.int().nonnegative(),
    maxRepairCycles: z.int().nonnegative(),
  }),
  allowedStrategies: z.array(z.enum(["single", "stacked", "parallel"])).min(1).max(3),
  requireAtomicForMultiple: z.boolean(),
  modelRouting: modelRoutingSchema.optional(),
  projects: projectsSchema.optional(),
  requiredChecks: z.array(z.strictObject({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
    command: z.string().min(1).max(512),
    execution: checkExecutionSchema.optional(),
  })).max(checkLimits.checks).refine((checks) => new Set(checks.map(({ id }) => id)).size === checks.length, "Duplicate check IDs"),
});

export const parsePlanningPolicy = (value: unknown) => policySchema.parse(value);

export type PlanningPolicy = z.infer<typeof policySchema>;
const defaults: PlanningPolicy = {
  schemaVersion: 1,
  limits: { maxActiveMinutes: 240, maxModelSpendUsdCents: 2000, maxRepairCycles: 3 },
  allowedStrategies: ["single", "stacked", "parallel"],
  requireAtomicForMultiple: true,
  requiredChecks: [],
};

export function digest(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

export function readPolicy(home: string) {
  const path = join(home, "config", "planning-policy.json");
  let value: unknown = defaults;
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat) {
    if (!stat.isFile() || stat.size > 32_768) throw new Error("Trusted planning policy must be a small regular file");
    value = JSON.parse(readFileSync(path, "utf8"));
  }
  const policy = policySchema.parse(value);
  const bytes = Buffer.from(JSON.stringify(policy, null, 2) + "\n");
  return { policy, bytes, hash: digest(bytes) };
}

export function projectPolicy(policy: PlanningPolicy, repositoryId: string): ProjectPolicy | undefined {
  return policy.projects?.find(({ repository }) => repository === repositoryId);
}

export function assertPolicy(plan: Plan, policy: PlanningPolicy): void {
  for (const key of Object.keys(policy.limits) as (keyof PlanningPolicy["limits"])[]) {
    if (plan.budget[key] > policy.limits[key]) throw new Error(`Plan budget exceeds trusted policy for ${key}`);
  }
  if (!policy.allowedStrategies.includes(plan.delivery.strategy)) throw new Error("Delivery strategy is disabled by trusted policy");
  if (policy.requireAtomicForMultiple && plan.delivery.strategy !== "single" && plan.delivery.integrationMode !== "atomic") {
    throw new Error("Trusted policy requires atomic integration for multiple deliveries");
  }
  assertDeliveryStrategy(plan);
  assertPlanLimits(plan);
  const ids = new Set(plan.acceptanceCriteria.map(({ id }) => id));
  for (const check of policy.requiredChecks) {
    if (check.execution?.criteria.some((id) => !ids.has(id))) {
      throw new Error(`Check ${check.id} maps to an unknown acceptance criterion`);
    }
  }
  const project = projectPolicy(policy, plan.repository.id);
  if (!project) return;
  // A project run does not execute fixture checks. Refuse the combination instead of skipping a required check.
  if (policy.requiredChecks.length) {
    throw new Error("Trusted policy lists requiredChecks, which project runs cannot execute. Use the project's own checks or a separate DH_HOME");
  }
  for (const check of project.checks) {
    const unknown = check.criteria?.find((id) => !ids.has(id));
    if (unknown) throw new Error(`Check ${check.id} maps to an unknown acceptance criterion ${unknown}`);
  }
}
