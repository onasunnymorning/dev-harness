import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  approvalSchema,
  assertActor,
  assertDeliveryStrategy,
  assertPlanLimits,
  checkLimits,
  featureSchema,
  planLimits,
  planSchema,
} from "@dh/contracts";
import type { Plan } from "@dh/contracts";
import { assertPlanApproval, canonicalizePlan } from "@dh/contracts/canonical";
import { checkStageTimeouts } from "@dh/delivery";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const digest = "a".repeat(64);
const baseSha = "b".repeat(40);
const approvedAt = "2026-12-16T12:00:00Z";
const featureId = "FEAT-001";

const plan: Plan = {
  schemaVersion: 1,
  featureId,
  revision: 1,
  objective: "Add a fixture\nwith two steps",
  repository: { id: digest, baseBranch: "main", baseSha },
  scope: ["Fixture only"],
  nonGoals: [],
  acceptanceCriteria: [
    { id: "AC-01", description: "Fixture exists" },
    { id: "AC-02", description: "Fixture can be read" },
  ],
  delivery: { strategy: "stacked", integrationMode: "atomic" },
  workItems: [
    { id: "WI-01", title: "Create fixture", dependsOn: [], criteria: ["AC-01"] },
    { id: "WI-02", title: "Check fixture", dependsOn: ["WI-01"], criteria: ["AC-02"] },
  ],
  testStrategy: ["Read the fixture"],
  risks: [],
  budget: { maxActiveMinutes: 15, maxModelSpendUsdCents: 0, maxRepairCycles: 1 },
  approvalRequirements: { plan: true, merge: true },
};

describe("delivery strategy", () => {
  it("preserves the canonical plan for valid single, stacked and parallel delivery", () => {
    const stack = structuredClone(plan);
    stack.workItems.push({ id: "WI-03", title: "Finish", dependsOn: ["WI-02"], criteria: ["AC-02"] });
    const single = structuredClone(stack);
    single.delivery = { strategy: "single", integrationMode: "direct" };
    single.workItems[2]!.dependsOn = ["WI-01", "WI-02"];
    const parallel = structuredClone(plan);
    parallel.delivery.strategy = "parallel";
    parallel.workItems[1]!.dependsOn = [];
    for (const valid of [single, stack, parallel]) {
      const original = canonicalizePlan(valid);
      assertDeliveryStrategy(valid);
      expect(canonicalizePlan(valid)).toEqual(original);
    }
  });

  it.each(["stacked", "parallel"] as const)("requires atomic integration for %s delivery", (strategy) => {
    const direct = structuredClone(plan);
    direct.delivery = { strategy, integrationMode: "direct" };
    if (strategy === "parallel") direct.workItems[1]!.dependsOn = [];
    expect(() => assertDeliveryStrategy(direct)).toThrow(/require atomic integration/);
  });
});

describe("plan limits", () => {
  it("rejects plans that could be approved but never executed, and keeps them readable", () => {
    expect(() => assertPlanLimits(plan)).not.toThrow();
    const repeated = structuredClone(plan);
    repeated.workItems[0]!.criteria = ["AC-01", "AC-01"];
    expect(() => assertPlanLimits(repeated)).toThrow(/WI-01 lists a criterion more than once/);

    const wordy = structuredClone(plan);
    const longest = planLimits.criterionLength - "AC-01: ".length;
    wordy.acceptanceCriteria[0]!.description = "x".repeat(longest);
    expect(() => assertPlanLimits(wordy)).not.toThrow();
    wordy.acceptanceCriteria[0]!.description += "x";
    expect(() => assertPlanLimits(wordy)).toThrow(/description of AC-01 has 506 characters. Use at most 505/);

    const crowded = structuredClone(plan);
    crowded.acceptanceCriteria = Array.from({ length: planLimits.criteria + 1 }, (_, i) =>
      ({ id: `AC-${String(i + 1).padStart(2, "0")}`, description: "Fixture" }));
    crowded.workItems[0]!.criteria = crowded.acceptanceCriteria.map(({ id }) => id);
    expect(() => assertPlanLimits(crowded)).toThrow(/at most 32 acceptance criteria/);

    const broad = structuredClone(plan);
    broad.workItems = Array.from({ length: planLimits.workItems + 1 }, (_, i) =>
      ({ id: `WI-${String(i + 1).padStart(2, "0")}`, title: "Fixture", dependsOn: [], criteria: ["AC-01", "AC-02"] }));
    expect(() => assertPlanLimits(broad)).toThrow(/at most 16 work items, found 17/);
    for (const archived of [repeated, wordy, crowded, broad]) expect(planSchema.safeParse(archived).success).toBe(true);
  });

  it("gives the check stage enough time for every check the policy allows", () => {
    expect(checkStageTimeouts.startToCloseTimeout).toBeGreaterThan(checkLimits.checks * checkLimits.timeoutMs);
    expect(checkStageTimeouts.scheduleToCloseTimeout).toBeGreaterThanOrEqual(checkStageTimeouts.startToCloseTimeout * 3);
  });
});

describe("E01 contracts", () => {
  it("requires an exact valid actor and fails closed without a trusted identity", () => {
    expect(() => assertActor("local.owner-1", "local.owner-1")).not.toThrow();
    for (const actor of [undefined, null, 42, "", "  ", "owner ", "a\nb", "a".repeat(101), "local/owner"]) {
      expect(() => assertActor(actor, "owner")).toThrow();
      expect(() => assertActor(actor, actor)).toThrow();
    }
    expect(() => assertActor("Owner", "owner")).toThrow(/plan approver/);
  });

  it("rejects unsupported feature versions and missing merge evidence", () => {
    const feature = { schemaVersion: 1, id: featureId, repositoryId: digest, title: "Fixture", createdAt: approvedAt };
    expect(featureSchema.parse(feature)).toEqual(feature);
    expect(featureSchema.safeParse({ ...feature, schemaVersion: 2 }).success).toBe(false);
    const merge = {
      schemaVersion: 1, kind: "merge", featureId, planRevision: 1, planHash: digest,
      actor: "owner", approvedAt, integrationSha: "c".repeat(40), baseSha,
    };
    expect(approvalSchema.safeParse(merge).success).toBe(false);
    expect(approvalSchema.parse({ ...merge, evidenceHash: digest }).kind).toBe("merge");
  });

  it("rejects cycles, unknown dependencies, and uncovered or unknown criteria", () => {
    const cyclic = structuredClone(plan);
    cyclic.workItems[0]?.dependsOn.push("WI-02");
    expect(() => planSchema.parse(cyclic)).toThrow(/acyclic/);

    const invalid = structuredClone(plan);
    invalid.workItems[0]?.dependsOn.push("WI-99");
    invalid.workItems[0]?.criteria.splice(0, 1, "AC-99");
    expect(() => planSchema.parse(invalid)).toThrow(/Unknown dependency WI-99/);
    expect(() => planSchema.parse(invalid)).toThrow(/Unknown criterion AC-99/);
    expect(() => planSchema.parse(invalid)).toThrow(/Criterion AC-01 has no work item/);
  });
});

describe("canonical plan v1", () => {
  // The bytes and approval hash are independent compatibility references. See ADR 0030.
  const yaml = readFileSync(new URL("./fixtures/plan-v1.yaml", import.meta.url));
  const approval = {
    schemaVersion: 1, kind: "plan", featureId: "FEAT-001", planRevision: 1,
    planHash: "ebe46b8215d8593bf5422cac6dc5fb9b586c2b30bb87b9f973483c2d60ff534d",
    actor: "owner", approvedAt,
  } as const;

  it("matches the exact UTF-8 YAML bytes of the reference plan", () => {
    const canonical = canonicalizePlan(plan);
    expect(parse(canonical.yaml)).toEqual(plan);
    expect(Buffer.from(canonical.yaml, "utf8")).toEqual(yaml);
  });

  it("matches the approved SHA-256 for both the fixture and serializer", () => {
    expect(createHash("sha256").update(yaml).digest("hex")).toBe(approval.planHash);
    expect(canonicalizePlan(plan).hash).toBe(approval.planHash);
  });

  it("preserves the reference YAML, hash and approval when mapping keys are reordered", () => {
    const reversedKeys = Object.fromEntries(Object.entries(plan).reverse());
    reversedKeys.repository = { baseSha, baseBranch: "main", id: digest };
    expect(canonicalizePlan(reversedKeys)).toEqual({ yaml: yaml.toString("utf8"), hash: approval.planHash });
    expect(() => assertPlanApproval(reversedKeys, approval)).not.toThrow();
  });

  it("accepts the original approval for the input and archived YAML", () => {
    expect(() => assertPlanApproval(plan, approval)).not.toThrow();
    expect(() => assertPlanApproval(parse(yaml.toString("utf8")), approval)).not.toThrow();
  });

  it.each([
    ["content", { ...plan, objective: "Changed" }],
    ["revision", { ...plan, revision: 2 }],
    ["sequence order", { ...plan, acceptanceCriteria: [...plan.acceptanceCriteria].reverse() }],
  ] as const)("rejects the original approval after a change to %s", (_change, changed) => {
    expect(canonicalizePlan(changed).hash).not.toBe(approval.planHash);
    expect(() => assertPlanApproval(changed, approval)).toThrow(/does not match/);
  });
});
