import { z } from "zod";
import { redactCredentials } from "@dh/contracts/redaction";

export const revisionHash = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const criterion = z.string().regex(/^AC-[0-9]{2,}$/);
const findingId = z.string().regex(/^F-[A-Z0-9][A-Z0-9-]{0,55}$/);
const note = z.string().trim().min(1).max(512).refine((text) => !/[\x00-\x1f\x7f-\x9f]/u.test(text));
export const runRequestSchema = z.strictObject({
  featureId: z.string().regex(/^FEAT-[0-9]{3,}$/).max(40),
  revision: z.int().positive(), planHash: digest, policyHash: digest,
});
export type RunRequest = z.infer<typeof runRequestSchema>;
export type CheckDefinition = { id: string; argv: string[]; timeoutMs: number; criteria: string[]; protectedPaths?: string[] | undefined };
export type Run = RunRequest & {
  baseSha: string; itemId: string; criteria: { id: string; description: string }[];
  checks: CheckDefinition[]; maxRepairCycles: number; activeMs: number;
};
export type ArtifactRef = { artifact: string; sha256: string };
export const checkStatus = z.enum(["passed", "failed", "timeout", "infrastructure"]);
export type CheckStatus = z.infer<typeof checkStatus>;
export type CheckResult = ArtifactRef & { id: string; sha: string; status: CheckStatus };

const findingSchema = z.strictObject({
  id: findingId, severity: z.enum(["blocking", "advisory"]), criterionId: criterion, reviewedSha: revisionHash, summary: note,
});
const resolutionSchema = z.strictObject({
  id: findingId, reviewedSha: revisionHash, checkId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/), note,
});
export const reviewSchema = z.strictObject({
  reviewedSha: revisionHash,
  findings: z.array(findingSchema).max(24),
  resolutions: z.array(resolutionSchema).max(24),
});
export type Finding = z.infer<typeof findingSchema>;
export type Review = z.infer<typeof reviewSchema>;
export type ReviewResult = ArtifactRef & { reviewedSha: string; unresolved: Finding[]; advisories: Finding[] };
export type Attempt = { number: number; sha: string; checks: CheckResult[]; review?: ReviewResult };
export type QualityResult = {
  status: "accepted" | "blocked";
  attempts: Attempt[];
  report: ArtifactRef;
  reason?: string;
};
export type CriterionEvidence = { criterionId: string; checks: ArtifactRef[]; review: ArtifactRef };

function diagnosticNote(text: string): string {
  return redactCredentials(text).slice(0, 512).trim() || "[redacted]";
}

export function redactFindings(findings: Finding[]): Finding[] {
  return findings.map((finding) => ({ ...finding, summary: diagnosticNote(finding.summary) }));
}

/** Shorten text to whole lines from its start and end, with more room for the end. */
export function excerpt(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const marker = "[output omitted]\n";
  const room = limit - marker.length;
  const start = text.slice(0, Math.floor(room / 3));
  const end = text.slice(text.length - Math.floor(2 * room / 3));
  // A single very long line has no line break to cut at.
  const cut = end.indexOf("\n") + 1;
  return start.slice(0, start.lastIndexOf("\n") + 1 || undefined) + marker + end.slice(cut < end.length ? cut : 0);
}

/** Describe what the previous attempt got wrong, blocking problems first, within a character limit. */
export function repairFeedback(previous: Attempt, limit: number): string {
  const lines = [
    ...previous.checks.filter(({ status }) => status !== "passed").map(({ id, status }) => `Required check ${id}: ${status}`),
    ...(previous.review?.unresolved ?? []).map(({ id, criterionId, summary }) => `Open finding ${id} on ${criterionId}: ${summary}`),
  ];
  const full = lines.join("\n");
  if (full.length <= limit) return full;
  // Give every problem a share, and say how many did not fit.
  const share = Math.max(80, Math.floor((limit - 40) / lines.length) - 1);
  const kept: string[] = [];
  let used = 40;
  for (const line of lines) {
    const text = line.length > share ? line.slice(0, share - 1) + "…" : line;
    if (used + text.length + 1 > limit) break;
    kept.push(text);
    used += text.length + 1;
  }
  if (kept.length < lines.length) kept.push(`${lines.length - kept.length} more problems omitted`);
  return kept.join("\n");
}

export function validateReview(run: Run, sha: string, input: unknown, checks: CheckResult[], prior: Finding[]) {
  const parsed = reviewSchema.parse(input);
  const review = {
    ...parsed, findings: redactFindings(parsed.findings),
    resolutions: parsed.resolutions.map((resolution) => ({ ...resolution, note: diagnosticNote(resolution.note) })),
  };
  if (review.reviewedSha !== sha) throw new Error("Review was produced for a different revision");
  const history = new Map(prior.map((finding) => [finding.id, finding]));
  const open = new Map(history);
  const seen = new Set<string>();
  const criteria = new Set(run.criteria.map(({ id }) => id));
  const advisories: Finding[] = [];
  for (const finding of review.findings) {
    if (seen.has(finding.id)) throw new Error("Duplicate finding ID");
    seen.add(finding.id);
    if (finding.reviewedSha !== sha || !criteria.has(finding.criterionId)) throw new Error("Finding has stale or unknown evidence");
    const original = history.get(finding.id);
    if (original && (finding.severity !== original.severity || finding.criterionId !== original.criterionId)) {
      throw new Error("A prior blocker cannot change severity or criterion");
    }
    if (finding.severity === "blocking") open.set(finding.id, finding);
    else advisories.push(finding);
  }
  for (const resolution of review.resolutions) {
    const original = history.get(resolution.id);
    const definition = run.checks.find(({ id }) => id === resolution.checkId);
    if (!original || seen.has(resolution.id) || resolution.reviewedSha !== sha
      || !definition?.criteria.includes(original.criterionId)
      || !checks.some((check) => check.id === resolution.checkId && check.sha === sha && check.status === "passed")) {
      throw new Error("Resolution does not have passing evidence on the reviewed revision");
    }
    seen.add(resolution.id);
    open.delete(resolution.id);
  }
  return { review, unresolved: Array.from(open.values()), advisories };
}

export function mapEvidence(run: Run, attempt: Attempt): CriterionEvidence[] {
  const { review, sha, checks } = attempt;
  if (review?.reviewedSha !== sha || review.unresolved.length) throw new Error("Candidate lacks a clear review on its exact revision");
  const byId = new Map(checks.map((check) => [check.id, check]));
  if (checks.length !== run.checks.length || byId.size !== checks.length || run.checks.some(({ id }) => {
    const check = byId.get(id);
    return !check || check.sha !== sha || check.status !== "passed";
  })) throw new Error("Candidate lacks passing checks on its exact revision");
  return run.criteria.map(({ id }) => {
    const evidence = run.checks.filter(({ criteria }) => criteria.includes(id)).map((check) => byId.get(check.id)!);
    if (!evidence.length) throw new Error(`Missing check evidence for ${id}`);
    return {
      criterionId: id,
      checks: evidence.map(({ artifact, sha256 }) => ({ artifact, sha256 })),
      review: { artifact: review.artifact, sha256: review.sha256 },
    };
  });
}
