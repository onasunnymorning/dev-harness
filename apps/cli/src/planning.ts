import { lstatSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { OfflineOpenCodeArchitect } from "@dh/agents/architect";
import { answersSchema, draftSchema, Planning, planLimits } from "@dh/planning";
import type { Answers, Draft, PlanningSession } from "@dh/planning";
import { harnessHome, LocalStore } from "@dh/storage";
import { InvalidArgumentError, Option } from "commander";
import type { Command } from "commander";

async function withPlanner<T>(action: (planner: Planning, store: LocalStore) => T | Promise<T>): Promise<T> {
  const home = harnessHome();
  const store = new LocalStore(home);
  try { return await action(new Planning(store, home, new OfflineOpenCodeArchitect(home)), store); }
  finally { store.close(); }
}

async function withInput<T>(action: (ask: (label: string, fallback?: string) => Promise<string>) => Promise<T>): Promise<T> {
  const reader = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const lines = reader[Symbol.asyncIterator]();
  try {
    return await action(async (label, fallback) => {
      process.stderr.write(`${label}${fallback === undefined ? "" : ` [${fallback}]`}: `);
      const line = await lines.next();
      if (line.done) throw new Error(`Input ended before answering ${label}`);
      return line.value.trim() || fallback || "";
    });
  } finally { reader.close(); }
}

function list(line: string): string[] {
  return line.split(";").map((item) => item.trim()).filter(Boolean);
}

function count(value: string): number {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new InvalidArgumentError("Expected a whole number");
  return Number(value);
}

function answersFile(path?: string): Answers {
  if (!path) return {};
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 32_768) throw new Error("Planning answers must be a small regular JSON file");
  return answersSchema.parse(JSON.parse(readFileSync(path, "utf8")));
}

async function interview(session: PlanningSession, answers: Answers): Promise<Draft> {
  return withInput(async (ask) => {
    const objective = answers.objective ?? await ask("Objective", session.feature.title.replace(/\s+/g, " "));
    const scope = answers.scope ?? list(await ask("In scope, separated by semicolons"));
    const nonGoals = answers.nonGoals ?? list(await ask("Non-goals, separated by semicolons; Enter for none"));
    const acceptanceCriteria = answers.acceptanceCriteria ?? list(await ask("Acceptance criteria, separated by semicolons"))
      .map((description, i) => ({ id: `AC-${String(i + 1).padStart(2, "0")}`, description }));
    const strategy = answers.delivery?.strategy ?? await ask("Delivery strategy (single, stacked, parallel)", "single");
    const integrationMode = answers.delivery?.integrationMode
      ?? await ask("Integration mode (direct, atomic)", strategy === "single" ? "direct" : "atomic");
    let workItems = answers.workItems;
    if (!workItems) {
      workItems = [];
      const length = count(await ask("Number of work items", "1"));
      if (length < 1 || length > planLimits.workItems) throw new Error(`Enter 1–${planLimits.workItems} work items`);
      const criteria = acceptanceCriteria.map(({ id }) => id).join("; ");
      for (let i = 0; i < length; i++) {
        const id = `WI-${String(i + 1).padStart(2, "0")}`;
        const title = await ask(`${id} title`);
        const dependsOn = list(await ask(`${id} prerequisite IDs, separated by semicolons; Enter for none`));
        const covered = list(await ask(`${id} criterion IDs, separated by semicolons (${criteria})`, length === 1 ? criteria : undefined));
        workItems.push({ id, title, dependsOn, criteria: covered });
      }
    }
    const testStrategy = answers.testStrategy ?? list(await ask("Test steps, separated by semicolons"));
    const risks = answers.risks ?? list(await ask("Risks, separated by semicolons; Enter for none"));
    const limits = session.policy.policy.limits;
    return draftSchema.parse({
      objective, scope, nonGoals, acceptanceCriteria, workItems, testStrategy, risks,
      delivery: { strategy, integrationMode },
      budget: {
        maxActiveMinutes: answers.budget?.maxActiveMinutes
          ?? count(await ask("Active time budget in minutes", String(limits.maxActiveMinutes))),
        maxModelSpendUsdCents: answers.budget?.maxModelSpendUsdCents ?? count(await ask("Model budget in USD cents", "0")),
        maxRepairCycles: answers.budget?.maxRepairCycles ?? count(await ask("Repair cycles", String(limits.maxRepairCycles))),
      },
    });
  });
}

export function registerPlanning(program: Command, repositoryRoot: () => string): void {
  const feature = program.command("feature").description("Manage feature requests");
  feature.command("new")
    .description("Create a feature request for a registered repository")
    .argument("<title>")
    .option("--repo <id>", "Registered repository ID")
    .option("--request <text>", "Request description")
    .option("--operation-id <id>", "Reuse this ID when retrying creation")
    .action(async (title: string, options: { repo?: string; request?: string; operationId?: string }) => {
      await withPlanner((planner, store) => {
        const root = options.repo ? undefined : repositoryRoot();
        const id = options.repo ?? store.listRepositories().find(({ path }) => path === root)?.id;
        if (!id) throw new Error("Register this repository first or select --repo");
        console.log(JSON.stringify(planner.createFeature(id, title, options.request, options.operationId)));
      });
    });

  const plan = program.command("plan").description("Draft, inspect, and approve feature plans");
  plan.command("generate")
    .description("Draft and publish a new immutable plan revision through offline OpenCode")
    .argument("<feature-id>")
    .option("--base <branch>", "Local Git base branch")
    .option("--context <paths...>", "Additional committed text files for the architect")
    .option("--answers <file>", "JSON answers to prefill the interactive interview")
    .option("--operation-id <id>", "Reuse this ID when retrying publication")
    .action(async (id: string, options: { base?: string; context?: string[]; answers?: string; operationId?: string }) => {
      await withPlanner(async (planner) => {
        const session = planner.openSession(id, options);
        const draft = await interview(session, answersFile(options.answers));
        const preview = await planner.generate(session, draft, options.operationId);
        process.stdout.write(preview.markdown);
      });
    });

  plan.command("show")
    .description("Show a published plan and its review binding")
    .argument("<feature-id>")
    .option("--revision <n>", "Show a historical revision", count)
    .addOption(new Option("--format <format>", "Output format").choices(["markdown", "yaml", "json", "approvals"]).default("markdown"))
    .action(async (id: string, options: { revision?: number; format: string }) => {
      await withPlanner((planner) => {
        if (options.format === "approvals") {
          for (const record of planner.approvals(id)) console.log(JSON.stringify(record));
          return;
        }
        const { yaml, markdown, ...preview } = planner.show(id, options.revision);
        if (options.format === "json") console.log(JSON.stringify(preview));
        else process.stdout.write(options.format === "yaml" ? yaml : markdown);
      });
    });

  plan.command("approve")
    .description("Approve the exact current revision as the local user")
    .argument("<feature-id>")
    .option("--revision <n>", "Reviewed revision number", count)
    .option("--hash <sha256>", "Reviewed canonical plan SHA-256")
    .action(async (id: string, options: { revision?: number; hash?: string }) => {
      await withPlanner(async (planner) => {
        if ((options.revision === undefined) !== (options.hash === undefined)) {
          throw new Error("Provide both --revision and --hash for explicit approval");
        }
        const preview = planner.show(id, options.revision);
        if (options.hash !== undefined) {
          if (options.hash !== preview.planHash) throw new Error("Plan hash does not match the reviewed revision");
        } else {
          process.stderr.write(preview.markdown);
          const confirmation = await withInput((ask) => ask("Type approve to record approval"));
          if (confirmation !== "approve") throw new Error("Plan approval cancelled");
        }
        console.log(JSON.stringify(planner.approve(id, preview)));
      });
    });
}
