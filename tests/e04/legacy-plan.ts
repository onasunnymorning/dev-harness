import { userInfo } from "node:os";
import { canonicalizePlan } from "@dh/contracts/canonical";
import type { Draft, PlanningSession } from "@dh/planning";
import type { LocalStore } from "@dh/storage";

// Seed the original storage format without running today's planning policy.
export function publishLegacyPlan(store: LocalStore, session: PlanningSession, draft: Draft, approved: boolean, actor = userInfo().username) {
  const featureId = session.feature.id;
  const { yaml, hash } = canonicalizePlan({
    ...draft, schemaVersion: 1, featureId, revision: 1, repository: session.repository,
    approvalRequirements: { plan: true, merge: true },
  });
  const binding = store.publishPlan({
    featureId, expectedRevision: 0, operationId: "legacy-plan", inputHash: hash,
    yaml: Buffer.from(yaml), markdown: Buffer.from("# Historical plan\n"), policy: session.policy.bytes,
  });
  if (approved) {
    store.approvePublishedPlan(featureId, binding, () => {}, () => ({
      schemaVersion: 1, kind: "plan", featureId, planRevision: 1, planHash: hash,
      actor, approvedAt: "2026-12-16T12:00:00Z",
    }));
  }
  return binding;
}
