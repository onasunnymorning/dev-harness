import { repairFeedback } from "@dh/quality";
import type { Attempt } from "@dh/quality";
import { expect, it } from "vitest";
import { loadFailure } from "../../apps/worker/dist/load-failure.js";

const sha = "b".repeat(40);
const ref = { artifact: "synthetic.json", sha256: "a".repeat(64) };

it("retries storage and subprocess errors while loading, and stops on invalid input", () => {
  const busy = Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5 });
  expect(loadFailure(busy, "fallback")).toBe(busy);
  const wrapped = new Error("Cannot resolve the local base branch", { cause: Object.assign(new Error("spawnSync git"), { code: "ETIMEDOUT" }) });
  expect(loadFailure(wrapped, "fallback")).toBe(wrapped);
  for (const [error, message] of [[new Error("Plan is not approved"), "Plan is not approved"], ["odd", "fallback"]] as const) {
    const failure = loadFailure(error, "fallback");
    expect(failure).toMatchObject({ name: "ApplicationFailure", nonRetryable: true, message });
  }
});

it("names the failing checks and open findings within the limit", () => {
  const attempt: Attempt = {
    number: 0, sha,
    checks: [{ ...ref, id: "style", sha, status: "passed" }, { ...ref, id: "unit", sha, status: "failed" }],
  };
  expect(repairFeedback(attempt, 1_800)).toBe("Required check unit: failed");
  const unresolved = Array.from({ length: 24 }, (_, i) => ({
    id: `F-${i}`, severity: "blocking" as const, criterionId: "AC-01", reviewedSha: sha, summary: '"'.repeat(512),
  }));
  const reviewed: Attempt = { ...attempt, checks: [], review: { ...ref, reviewedSha: sha, unresolved, advisories: [] } };
  const text = repairFeedback(reviewed, 1_800);
  expect(text.length).toBeLessThanOrEqual(1_800);
  expect(text).toMatch(/^Open finding F-0 on AC-01/);
  expect(text).toMatch(/\d+ more problems omitted$/);
  expect(JSON.stringify(text).length).toBeLessThan(4_096);
});
