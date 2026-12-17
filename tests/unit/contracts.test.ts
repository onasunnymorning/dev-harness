import {
  approvalSchema,
  featureSchema,
  planSchema,
} from "@dh/contracts";
import type { Plan } from "@dh/contracts";
import { assertPlanApproval, canonicalizePlan } from "@dh/contracts/canonical";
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

describe("E01 contracts", () => {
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

  it("produces canonical YAML and rejects an approval after plan content or revision changes", () => {
    const canonical = canonicalizePlan(plan);
    expect(parse(canonical.yaml)).toEqual(plan);
    const reversedKeys = Object.fromEntries(Object.entries(plan).reverse());
    reversedKeys.repository = { baseSha, baseBranch: "main", id: digest };
    expect(canonicalizePlan(reversedKeys)).toEqual(canonical);
    const approval = {
      schemaVersion: 1, kind: "plan", featureId, planRevision: 1, planHash: canonical.hash,
      actor: "owner", approvedAt,
    };
    expect(() => assertPlanApproval(plan, approval)).not.toThrow();
    expect(() => assertPlanApproval({ ...plan, objective: "Changed" }, approval)).toThrow(/does not match/);
    expect(() => assertPlanApproval({ ...plan, revision: 2 }, approval)).toThrow(/does not match/);
  });
});
