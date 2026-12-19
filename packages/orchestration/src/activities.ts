import { fork } from "node:child_process";
import { userInfo } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ApplicationFailure } from "@temporalio/common";
import { Context } from "@temporalio/activity";
import { actorSchema, assertActor, planApprovalSchema, planSchema } from "@dh/contracts";
import type { Plan } from "@dh/contracts";
import { canonicalizePlan } from "@dh/contracts/canonical";
import { LocalStore } from "@dh/storage";
import { baseRef, createCandidate, integrationRef, publishCandidate, readCandidate, readRef } from "./fixture.js";
import type { Fixture } from "./fixture.js";
import { blockChoices } from "./api.js";
import type {
  AcceptedItem, Attempt, Binding, BlockReport, Check, Evidence, FeatureResult, MergeApproval, PlanApproval, Run,
} from "./api.js";

type FixtureControls = {
  mockDelayMs?: number;
  holdAfterPublish?: boolean;
  alwaysFail?: boolean;
};

function mockProposal(attempt: Attempt, wait: number, lockPath: string, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const child = fork(fileURLToPath(new URL("./mock.js", import.meta.url)), [
      attempt.itemId, String(attempt.attempt), String(wait), lockPath,
    ], { env: {}, execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"] });
    console.log(`fixture mock started pid=${child.pid}`);
    let content: unknown;
    let error: Error | undefined;
    let hardStop: NodeJS.Timeout | undefined;
    const cancel = () => {
      child.kill("SIGTERM");
      hardStop = setTimeout(() => child.kill("SIGKILL"), 500);
    };
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    child.on("message", (message) => { content = message; });
    child.once("error", (failure) => { error = failure; });
    child.once("close", (code) => {
      signal.removeEventListener("abort", cancel);
      clearTimeout(hardStop);
      if (signal.aborted) reject(signal.reason);
      else if (error) reject(error);
      else if (code === 0 && typeof content === "string") resolve(content);
      else reject(new Error(`Fixture mock exited with code ${code} without a proposal`));
    });
  });
}

async function heartbeatDuring<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const context = Context.current();
  context.heartbeat();
  const interval = setInterval(() => context.heartbeat(), 250);
  try {
    return await work(context.cancellationSignal);
  } finally {
    clearInterval(interval);
  }
}

export function makeActivities(fixture: Fixture, homePath: string, controls: FixtureControls = {}) {
  const name = (run: Binding, suffix: string) => `v${run.planRevision}-${suffix}`;
  function withStore<T>(action: (store: LocalStore) => T): T {
    const store = new LocalStore(homePath);
    try {
      return action(store);
    } finally {
      store.close();
    }
  }
  function save(run: Binding, suffix: string, content: string) {
    return withStore((store) => store.putArtifact(run.featureId, name(run, suffix), Buffer.from(content)));
  }
  const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
  const prefix = (attempt: Attempt) => `${attempt.itemId.toLowerCase()}-try-${attempt.attempt}`;

  function checkActor(run: Run, actor: string, initial?: PlanApproval) {
    // Let transient store and OS errors follow the normal Activity retry policy.
    const saved = initial ? undefined : withStore((store) => store.getArtifact(run.featureId, name(run, "plan-approval.json")));
    const expected = userInfo().username;
    try {
      const record = planApprovalSchema.parse(initial ?? JSON.parse(saved?.content.toString() ?? "null"));
      if (record.featureId !== run.featureId || record.planRevision !== run.planRevision || record.planHash !== run.planHash) {
        throw new Error("Plan approval binding changed");
      }
      assertActor(record.actor, expected);
      assertActor(actor, record.actor);
    } catch {
      throw ApplicationFailure.nonRetryable("Cannot verify the local plan approver");
    }
  }

  return {
    async preparePlan(input: unknown): Promise<Run & { localActor: string }> {
      const plan = planSchema.parse(input);
      if (plan.repository.id !== fixture.repositoryId || plan.repository.baseBranch !== "main"
        || plan.repository.baseSha !== fixture.baseSha
        || plan.delivery.strategy !== "single" || plan.delivery.integrationMode !== "direct") {
        throw ApplicationFailure.nonRetryable("E02 requires a single delivery plan for this disposable fixture");
      }
      const { yaml, hash } = canonicalizePlan(plan);
      const run = {
        featureId: plan.featureId, planRevision: plan.revision, planHash: hash, baseSha: fixture.baseSha,
      };
      save(run, "plan.yaml", yaml);
      return { ...run, localActor: actorSchema.parse(userInfo().username) };
    },

    async recordPlanApproval(run: Run, approval: PlanApproval): Promise<void> {
      checkActor(run, approval.actor, approval);
      save(run, "plan-approval.json", json(approval));
    },

    async propose(attempt: Attempt): Promise<string> {
      return heartbeatDuring(async (signal) => {
        let content = await mockProposal(attempt, controls.mockDelayMs ?? 10,
          join(fixture.root, "mock-slot.sqlite"), signal);
        if (controls.alwaysFail) content = `broken ${attempt.itemId}\n`;
        signal.throwIfAborted();
        return createCandidate(fixture, attempt.parentSha, attempt.itemId, content,
          `${attempt.featureId}/v${attempt.planRevision}/${attempt.itemId}/try-${attempt.attempt}`);
      });
    },

    async check(attempt: Attempt, sha: string): Promise<Check> {
      const observed = readCandidate(fixture, sha, attempt.itemId);
      const expected = `ok ${attempt.itemId}`;
      const passed = observed === expected;
      const result = save(attempt, `${prefix(attempt)}-check.json`, json({ sha, passed, observed, expected }));
      return { sha, passed, artifact: result.name, sha256: result.sha256 };
    },

    async accept(attempt: Attempt, sha: string): Promise<void> {
      await heartbeatDuring(async (signal) => {
        signal.throwIfAborted();
        const written = publishCandidate(fixture, attempt, attempt.parentSha, sha);
        if (written && controls.holdAfterPublish) {
          console.log(`fixture checkpoint published sha=${sha}`);
          await delay(60_000, undefined, { signal });
        }
        signal.throwIfAborted();
        save(attempt, `${attempt.itemId.toLowerCase()}-accepted.json`, json({ sha, parentSha: attempt.parentSha }));
      });
    },

    async report(run: Run, items: AcceptedItem[]): Promise<Evidence> {
      const integrationSha = items.at(-1)?.sha;
      if (!integrationSha) throw ApplicationFailure.nonRetryable("Expected at least one accepted item");
      const summary = { integrationSha, baseSha: run.baseSha };
      const checks = items.flatMap((item) => [
        `## ${item.id} · ${item.sha}`,
        ...item.checks.map((check) => `- ${check.passed ? "Passed" : "Failed"} · ${check.sha} · ${check.artifact} · ${check.sha256}`),
      ]);
      const evidence = save(run, "report.md", [
        `# ${run.featureId} fixture report`, "",
        `Plan revision ${run.planRevision} · ${run.planHash}`, "",
        `Base \`${run.baseSha}\` · Integration \`${integrationSha}\``, "",
        ...checks, "",
      ].join("\n"));
      return { ...summary, evidenceHash: evidence.sha256 };
    },

    async finish(run: Run, approval: MergeApproval): Promise<boolean> {
      const suffix = "simulated-completion.json";
      const content = json({ approval, simulated: true });
      const previous = withStore((store) => store.getArtifact(run.featureId, name(run, suffix)));
      if (previous) {
        if (previous.content.toString() !== content) {
          throw ApplicationFailure.nonRetryable("Simulated completion already has different approval evidence");
        }
        return true;
      }
      checkActor(run, approval.actor);
      if (readRef(fixture, baseRef) !== approval.baseSha
        || readRef(fixture, integrationRef(run)) !== approval.integrationSha) return false;
      save(run, suffix, content);
      return true;
    },

    async reportBlock(run: Run, result: FeatureResult, activeMs: number, limits: Plan["budget"]): Promise<BlockReport> {
      const report = save(run, "blocked.json", json({
        ...result, run, activeMs, limits, options: blockChoices,
        guidance: "Replan to request a newly approved revision, or cancel to stop and retain the evidence.",
      }));
      return { artifact: report.name, sha256: report.sha256 };
    },

    async outcome(run: Run, result: FeatureResult): Promise<void> {
      if (result.decision) {
        checkActor(run, result.decision.actor);
        const { report } = result.decision;
        const current = withStore((store) => store.getArtifact(run.featureId, name(run, "blocked.json")));
        if (current?.artifact.name !== report.artifact || current.artifact.sha256 !== report.sha256) {
          throw ApplicationFailure.nonRetryable("The blocked report no longer matches the decision");
        }
      }
      save(run, `${result.phase.toLowerCase()}.json`, json(result));
    },
  };
}

export type Activities = ReturnType<typeof makeActivities>;
