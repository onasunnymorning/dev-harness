import { createHash } from "node:crypto";
import { userInfo } from "node:os";
import { assertActor } from "@dh/contracts";
import { artifactSchema, bindingSchema } from "@dh/delivery";
import type { ArtifactRef, Binding, Delivery } from "@dh/delivery";
import { LocalStore } from "@dh/storage";
import { mergeStage, publicText } from "./contracts.js";
import type { Accounting, Choice, ExecutionReport, Snapshot } from "./contracts.js";

const prefix = (revision: number) => `e08-v${revision}-event-`;
const serialize = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const md = (value: string) => publicText(value).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!)
  .replace(/[\\`*_{}\[\]()#+!.|]/g, "\\$&");
const options: Record<Choice, string> = {
  retry: "Start another bounded attempt from the last available candidate. This uses one repair cycle.",
  replan: "Stop this revision and request a new plan approval before work resumes.",
  cancel: "Stop this run and retain its evidence.",
};

function matches(left: Binding, right: Binding) {
  return left.featureId === right.featureId && left.revision === right.revision
    && left.planHash === right.planHash && left.policyHash === right.policyHash;
}

function sameRef(left: ArtifactRef, right: ArtifactRef) {
  return left.artifact === right.artifact && left.sha256 === right.sha256;
}

function readRef(store: LocalStore, id: string, reference: ArtifactRef) {
  const ref = artifactSchema.parse({ artifact: reference.artifact, sha256: reference.sha256 });
  const stored = store.getArtifact(id, ref.artifact);
  if (!stored || stored.artifact.sha256 !== ref.sha256) throw new Error("Execution evidence is missing or invalid");
  return JSON.parse(stored.content.toString("utf8")) as Record<string, unknown>;
}

function scoped(store: LocalStore, binding: Binding, reference: ArtifactRef) {
  const data = readRef(store, binding.featureId, reference);
  const nested = data.binding ?? (data.expected as { binding?: unknown } | undefined)?.binding;
  const record = nested as Binding | undefined;
  if (!record || !matches(record, binding)) throw new Error("Execution evidence belongs to a different plan or repository");
  return { data, record };
}

function verify(store: LocalStore, snapshot: Snapshot, publishing: boolean): Pick<ExecutionReport, "coverage" | "integrationChecks"> {
  const { binding, planApproval, baseSha, itemId, attempts, acceptance, delivery, deliveryOutcome, proposals } = snapshot;
  const approval = readRef(store, binding.featureId, planApproval);
  const published = store.getPublishedPlan(binding.featureId, binding.revision);
  if (approval.featureId !== binding.featureId || approval.planRevision !== binding.revision
    || approval.planHash !== binding.planHash || approval.kind !== "plan"
    || published?.planHash !== binding.planHash || published.policyHash !== binding.policyHash
    || planApproval.artifact !== `plan-v${binding.revision}-approval.json`) {
    throw new Error("Execution plan approval evidence is invalid");
  }
  if (publishing) {
    assertActor(approval.actor, userInfo().username);
    if (snapshot.mergeApproval) assertActor(snapshot.mergeApproval.actor, approval.actor);
    for (const decision of snapshot.decisions) assertActor(decision.actor, approval.actor);
  }
  const candidate = (ref: ArtifactRef, sha: string) => {
    const { data, record } = scoped(store, binding, ref);
    const evidence = record as Binding & { baseSha: string; itemId: string; sha: string };
    if (evidence.baseSha !== baseSha || evidence.itemId !== itemId || evidence.sha !== sha) {
      throw new Error("Evidence belongs to a different candidate");
    }
    return data;
  };
  for (const attempt of attempts) {
    for (const check of attempt.checks) {
      const data = candidate(check, attempt.sha);
      if (data.checkId !== check.id || (data.observation as { status?: string } | undefined)?.status !== check.status) {
        throw new Error("Check result does not match recorded evidence");
      }
    }
    if (attempt.review) {
      const data = candidate(attempt.review, attempt.sha);
      if ((data.review as { reviewedSha?: string } | undefined)?.reviewedSha !== attempt.sha) {
        throw new Error("Review does not match recorded evidence");
      }
    }
  }
  for (const proposal of proposals) if (proposal.evidence) {
    const { data } = scoped(store, binding, proposal.evidence);
    if (data.attempt !== proposal.attempt || data.itemId !== itemId || data.baseSha !== baseSha
      || data.sha !== proposal.sha || serialize(data.model) !== serialize(proposal.model)
      || serialize(data.usage) !== serialize(proposal.usage)) throw new Error("Model evidence belongs to a different attempt");
    const routing = readRef(store, binding.featureId, artifactSchema.parse(data.routing));
    const result = routing.result as { route?: unknown; usage?: unknown } | undefined;
    if (!result || serialize(result.route) !== serialize(proposal.model) || serialize(result.usage) !== serialize(proposal.usage)) {
      throw new Error("Model observation does not match the stored routing result");
    }
  }
  const coverage: ExecutionReport["coverage"] = [];
  const integrationChecks: ExecutionReport["integrationChecks"] = [];
  if (acceptance) {
    const latest = attempts.at(-1);
    if (!latest?.review) throw new Error("Accepted execution requires a reviewed candidate");
    const data = candidate(acceptance, latest.sha);
    const mappings = data.criteria as { criterionId: string; checks: ArtifactRef[]; review: ArtifactRef }[];
    const expected = snapshot.criteria.map(({ id }) => id).sort();
    if (serialize(mappings.map(({ criterionId }) => criterionId).sort()) !== serialize(expected)) {
      throw new Error("Acceptance does not cover the approved criteria");
    }
    for (const mapping of mappings) {
      if (!sameRef(mapping.review, latest.review) || !mapping.checks.length) throw new Error("Acceptance has missing review or check evidence");
      const checks = mapping.checks.map((evidence) => {
        const check = latest.checks.find((check) => sameRef(evidence, check) && check.status === "passed");
        if (!check) throw new Error("Acceptance requires passing evidence from the reviewed candidate");
        return { id: check.id, evidence };
      });
      coverage.push({ criterionId: mapping.criterionId, checks, review: mapping.review, integrationChecks: [] });
    }
  }
  if (snapshot.localBranch && (!acceptance || snapshot.localBranch.sha !== attempts.at(-1)?.sha)) {
    throw new Error("Local branch does not match the accepted candidate");
  }
  if (delivery) {
    const { data } = scoped(store, binding, delivery.report);
    if (data.baseSha !== baseSha || data.integrationSha !== delivery.integrationSha
      || delivery.evidenceHash !== delivery.report.sha256
      || serialize(data.pull) !== serialize(delivery.pull) || serialize(data.components) !== serialize(delivery.components)) {
      throw new Error("Delivery evidence does not match the report");
    }
    for (const check of data.checks as (ArtifactRef & { id: string })[]) {
      const { data: record } = scoped(store, binding, check);
      const expected = record.expected as { baseSha?: string; integrationSha?: string; checkId?: string };
      if (expected.baseSha !== baseSha || expected.integrationSha !== delivery.integrationSha
        || expected.checkId !== check.id
        || (record.observation as { status?: string })?.status !== "passed") throw new Error("Integration check has stale evidence");
      integrationChecks.push({ id: check.id, evidence: { artifact: check.artifact, sha256: check.sha256 } });
    }
    for (const entry of coverage) {
      const criterion = (data.criteria as { id: string; checks: string[] }[]).find(({ id }) => id === entry.criterionId);
      if (!criterion?.checks.length || criterion.checks.some((id) => !integrationChecks.some((check) => check.id === id))) {
        throw new Error("Integration evidence does not cover an approved criterion");
      }
      entry.integrationChecks = criterion.checks;
    }
  }
  if (deliveryOutcome) {
    const { data } = scoped(store, binding, deliveryOutcome);
    if (snapshot.mergedSha) {
      const receipt = data.receipt as { mergedSha?: string; headSha?: string; baseSha?: string; evidenceHash?: string };
      if (receipt?.mergedSha !== snapshot.mergedSha || receipt.headSha !== delivery?.integrationSha
        || receipt.baseSha !== baseSha || receipt.evidenceHash !== delivery?.evidenceHash
        || serialize(data.approval) !== serialize(snapshot.mergeApproval)) throw new Error("Completion receipt does not match approval");
    }
  }
  return { coverage, integrationChecks };
}

function redactDiagnostics<T extends Snapshot>(snapshot: T): T {
  return {
    ...snapshot,
    stage: publicText(snapshot.stage),
    ...(snapshot.reason !== undefined && { reason: publicText(snapshot.reason) }),
    criteria: snapshot.criteria.map(({ id, description }) => ({ id, description: publicText(description) })),
    proposals: snapshot.proposals.map((proposal) => ({
      ...proposal, ...(proposal.problem !== undefined && { problem: publicText(proposal.problem) }),
    })),
    attempts: snapshot.attempts.map((attempt) => ({
      ...attempt,
      ...(attempt.review && { review: {
        ...attempt.review,
        unresolved: attempt.review.unresolved.map((finding) => ({ ...finding, summary: publicText(finding.summary) })),
        advisories: attempt.review.advisories.map((finding) => ({ ...finding, summary: publicText(finding.summary) })),
      } }),
    })),
  };
}

export function publishReport(
  store: LocalStore, generation: number, snapshot: Snapshot, readAccounting: () => Accounting,
): ArtifactRef {
  bindingSchema.parse(snapshot.binding);
  if (!Number.isInteger(generation) || generation < 1 || generation > 999_999) throw new Error("Invalid report generation");
  const { featureId, revision } = snapshot.binding;
  const stem = prefix(revision) + String(generation).padStart(6, "0");
  const name = stem + ".json";
  const operationHash = digest(serialize(snapshot));
  const found = store.getArtifact(featureId, name);
  let verified = snapshot;
  const latest = snapshot.attempts.at(-1);
  if (!found && !snapshot.acceptance && latest?.review) {
    const checkpoint = store.getArtifact(featureId, `e08-v${revision}-${snapshot.itemId.toLowerCase()}-acceptance.json`);
    if (checkpoint) verified = { ...snapshot, acceptance: { artifact: checkpoint.artifact.name, sha256: checkpoint.artifact.sha256 } };
  }
  const projection = verify(store, verified, !found);
  const kind = snapshot.phase === "AWAITING_MERGE_APPROVAL" ? "approval"
    : snapshot.phase === "BLOCKED" && snapshot.options?.length ? "decision"
    : snapshot.phase === "COMPLETED" ? "completed" : undefined;
  const report: ExecutionReport = found ? JSON.parse(found.content.toString("utf8")) as ExecutionReport : {
    ...redactDiagnostics(verified), ...projection, generation, operationHash, accounting: readAccounting(),
    ...(kind && { notification: { id: `${featureId}/${stem}/${kind}`, kind } }),
  };
  if (report.operationHash !== operationHash) throw new Error("Report operation already has different evidence");
  const saved = found?.artifact ?? store.putArtifact(featureId, name, Buffer.from(serialize(report)));
  const markdown = stem + ".md";
  if (!store.getArtifact(featureId, markdown)) store.putArtifact(featureId, markdown, Buffer.from(renderReport(report)));
  return { artifact: saved.name, sha256: saved.sha256 };
}

export function listReports(store: LocalStore, featureId: string, revision: number) {
  if (!Number.isSafeInteger(revision) || revision < 1) throw new Error("Invalid execution revision");
  return store.listArtifacts(featureId, prefix(revision)).filter(({ name }) => /^e08-v\d+-event-\d{6}\.json$/.test(name))
    .map(({ name, sha256 }) => {
      const report = readRef(store, featureId, { artifact: name, sha256 }) as unknown as ExecutionReport;
      if (report.binding.featureId !== featureId || report.binding.revision !== revision) {
        throw new Error("Report index and execution binding disagree");
      }
      return { ref: { artifact: name, sha256 }, report: redactDiagnostics(report) };
    });
}

export function renderReport(report: ExecutionReport): string {
  const { binding, accounting, delivery } = report;
  const pullLink = ({ url, number }: Delivery["pull"]) => {
    const label = `PR #${number}`;
    return /^http:\/\/127\.0\.0\.1:\d{1,5}\/fixture\/delivery\/pull\/\d+$/.test(url) ? `[${label}](${url})` : label;
  };
  return [
    `# ${binding.featureId} · Revision ${binding.revision}`, "",
    `${report.phase} · ${md(report.stage)} · ${report.at}`, "",
    `- Plan \`${binding.planHash}\` · policy \`${binding.policyHash}\``,
    `- Base \`${report.baseSha}\` · plan approval \`${report.planApproval.artifact}\``,
    `- Active time ${report.activeMs} / ${report.activeLimitMs} ms`,
    `- Model requests ${accounting.requests} · model time ${accounting.modelMillis} ms`,
    `- Reported tokens ${accounting.inputTokens} input / ${accounting.outputTokens} output · unknown usage on ${accounting.unknownUsage} requests`,
    `- Estimated spend ${accounting.estimatedMicros} µUSD · reserved ${accounting.reservedMicros} µUSD · ceiling ${report.modelLimitCents} USD cents`,
    `- Unresolved paid calls ${accounting.unresolved}`, "",
    ...(report.reason ? [md(report.reason), ""] : []),
    ...(report.options?.map((choice) => `- **${choice}** · ${choice === "retry" && report.stage === mergeStage
      ? "Recheck the approved integration and allow one more simulated merge submission within the remaining active time."
      : options[choice]}`) ?? []),
    ...(report.decisions.map((decision) => `- Decision ${decision.choice} by ${md(decision.actor)} · \`${decision.evidence.sha256}\``)),
    "", `## Work item ${report.itemId}`, "",
    ...report.criteria.map((criterion) => `- ${criterion.id} · ${md(criterion.description)}`), "",
    ...report.proposals.map((proposal) => `- Attempt ${proposal.attempt + 1} · ${proposal.model
      ? md(`${proposal.model.provider}/${proposal.model.model}`) : "model unavailable"}${proposal.problem ? ` · ${md(proposal.problem)}` : ""}`),
    ...report.attempts.flatMap((attempt) => [
      `### Attempt ${attempt.number + 1} · \`${attempt.sha}\``, "",
      ...attempt.checks.map((check) => `- ${md(check.id)} · ${check.status} · \`${check.artifact}\``),
      ...(attempt.review ? [
        `- Review \`${attempt.review.artifact}\``,
        ...[...attempt.review.unresolved, ...attempt.review.advisories].map((finding) =>
          `- ${finding.id} · ${finding.severity} · ${finding.criterionId} · ${md(finding.summary)}`),
      ] : []), "",
    ]),
    ...(report.acceptance ? [`Acceptance and criterion mapping \`${report.acceptance.artifact}\` · \`${report.acceptance.sha256}\``, ""] : []),
    ...report.coverage.map(({ criterionId, checks, review, integrationChecks }) =>
      `- ${criterionId} · ${checks.map(({ id }) => md(id)).join(", ")} passed · review \`${review.artifact}\``
      + (integrationChecks.length ? ` · integration ${integrationChecks.map(md).join(", ")}` : "")),
    ...(report.localBranch ? [
      "## Local branch", "", `\`${report.localBranch.name}\` at \`${report.localBranch.sha}\``,
      `Nothing was pushed, opened as a PR or merged. \`dh branch ${binding.featureId}\` shows how to fetch it.`,
    ] : []),
    ...(delivery ? [
      "## Delivery", "", `Integration \`${delivery.integrationSha}\` · evidence \`${delivery.evidenceHash}\``,
      `- Final ${pullLink(delivery.pull)}`,
      ...delivery.components.map((component) => `- ${component.itemId} · ${component.lineage} · \`${component.sha}\``
        + (component.pull ? ` · ${pullLink(component.pull)}` : "")),
      ...report.integrationChecks.map(({ id, evidence }) => `- Integration check ${md(id)} passed · \`${evidence.artifact}\``),
    ] : []),
    ...(report.mergeApproval ? [`- Merge approval by ${md(report.mergeApproval.actor)} · evidence \`${report.mergeApproval.evidenceHash}\``] : []),
    ...(report.mergedSha ? [`- Verified simulated merge \`${report.mergedSha}\``] : []),
    ...(report.deliveryOutcome ? [`- Delivery outcome \`${report.deliveryOutcome.artifact}\``] : []),
    "",
  ].join("\n");
}
