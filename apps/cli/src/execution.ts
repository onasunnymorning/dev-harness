import { userInfo } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { Client, Connection, WorkflowNotFoundError } from "@temporalio/client";
import type { Command } from "commander";
import { bindingSchema, digest } from "@dh/delivery";
import type { Binding, MergeApproval } from "@dh/delivery";
import { Planning } from "@dh/planning";
import {
  decisionSchema, decisionUpdate, executionId, executionQuery, mergeUpdate, pauseSignal, publicText, resumeSignal,
} from "@dh/reporting";
import type { ExecutionStatus } from "@dh/reporting";
import { listReports, renderReport } from "@dh/reporting/local";
import { harnessHome, LocalStore } from "@dh/storage";

function withStore<T>(action: (store: LocalStore) => T): T {
  const store = new LocalStore();
  try { return action(store); } finally { store.close(); }
}

export function registerExecution(program: Command): void {
  const workflow = (client: Client, binding: Binding) => client.workflow.getHandle(executionId(binding));

  function binding(store: LocalStore, featureId: string, requested?: string): Binding {
    const revision = requested === undefined ? undefined : Number(requested);
    if (revision !== undefined && (!/^\d+$/.test(requested!) || !Number.isSafeInteger(revision) || revision <= 0)) {
      throw new Error("Revision must be a positive integer");
    }
    const published = store.getPublishedPlan(featureId, revision);
    if (!published) throw new Error("No plan for the selected feature and revision");
    return bindingSchema.parse({ featureId, ...published });
  }

  const select = (id: string, options: { revision?: string }) => withStore((store) => binding(store, id, options.revision));

  function openConnection(): Promise<Connection> {
    const address = process.env.DH_TEMPORAL_ADDRESS ?? "127.0.0.1:7233";
    if (!/^127\.0\.0\.1:[0-9]+$/.test(address)) throw new Error("Expected a loopback Temporal address");
    return Connection.connect({ address, connectTimeout: "3 seconds" });
  }

  async function connect<T>(use: (client: Client) => Promise<T>) {
    const connection = await openConnection();
    try { return await use(new Client({ connection })); } finally { await connection.close(); }
  }

  function command(name: string, description: string, parent: Command = program): Command {
    return parent.command(name).description(description).argument("<feature>").option("--revision <number>");
  }

  command("run", "Start a reported disposable execution")
    .requiredOption("--task-queue <name>")
    .action(async (id: string, options: { revision?: string; taskQueue: string }) => {
      const approved = withStore((store) => {
        const request = binding(store, id, options.revision);
        const planning = new Planning(store, harnessHome(), {
          async propose() { throw new Error("Execution requires an approved plan"); },
        });
        planning.approvedForExecution(id, request);
        return request;
      });
      const handle = await connect((client) => client.workflow.start("ReportedFeatureWorkflow", {
        taskQueue: options.taskQueue, workflowId: executionId(approved),
        workflowIdReusePolicy: "REJECT_DUPLICATE",
        args: [approved],
      }));
      console.log(JSON.stringify({ workflowId: handle.workflowId }));
    });

  command("report", "Read the latest archived execution report")
    .option("--format <format>", "markdown or json", "markdown")
    .action((id: string, options: { revision?: string; format: string }) => {
      if (!["markdown", "json"].includes(options.format)) throw new Error("Expected markdown or json");
      const saved = withStore((store) => listReports(store, id, binding(store, id, options.revision).revision).at(-1));
      if (!saved) throw new Error("No execution report for this revision");
      process.stdout.write(options.format === "json" ? JSON.stringify(saved, null, 2) + "\n" : renderReport(saved.report));
    });

  command("status", "Read live execution status and the local notification inbox")
    .action(async (id: string, options: { revision?: string }) => {
      const request = select(id, options);
      const { status, temporalState } = await connect(async (client) => {
        const handle = workflow(client, request);
        const info = await handle.describe();
        const status = await handle.query<ExecutionStatus>(executionQuery);
        return { status, temporalState: info.status.name };
      });
      const inbox = withStore((store) => listReports(store, id, request.revision).flatMap(({ ref, report }) =>
        report.notification ? [{ ...report.notification, evidence: ref }] : []));
      console.log(JSON.stringify({ ...status, ...(status.reason !== undefined && { reason: publicText(status.reason) }), temporalState, inbox }));
    });

  command("logs", "Read execution events and notifications")
    .option("--follow", "Wait for execution events")
    .action(async (id: string, options: { revision?: string; follow?: boolean }) => {
      const request = select(id, options);
      let generation = 0;
      let connection: Connection | undefined;
      // A failed workflow publishes no final report, so its Temporal state decides when to stop waiting.
      async function closedAs(): Promise<string | undefined> {
        connection ??= await openConnection();
        try {
          const info = await workflow(new Client({ connection }), request).describe();
          return info.closeTime && info.status.name;
        } catch (error) {
          // The execution may not have started yet.
          if (error instanceof WorkflowNotFoundError) return undefined;
          throw error;
        }
      }
      const print = (events: ReturnType<typeof listReports>) => {
        for (const event of events) {
          if (event.report.generation <= generation) continue;
          console.log(JSON.stringify({
            generation: event.report.generation, at: event.report.at, phase: event.report.phase, stage: event.report.stage,
            reason: event.report.reason, notification: event.report.notification, evidence: event.ref,
          }));
          generation = event.report.generation;
        }
        const latest = events.at(-1)?.report;
        return latest?.phase === "COMPLETED" || latest?.phase === "CANCELLED"
          || (latest?.phase === "BLOCKED" && !latest.options?.length);
      };
      const read = () => withStore((store) => listReports(store, id, request.revision));
      try {
        while (!print(read()) && options.follow) {
          const state = await closedAs();
          // Reports published before the workflow closed may have arrived since the last read.
          if (state) {
            if (print(read())) return;
            throw new Error(`The execution ended as ${state} without a final report. Run dh status ${id} for its last known state`);
          }
          await delay(300);
        }
      } finally { await connection?.close(); }
    });

  command("decision", "Resolve an escalation by its report hash")
    .argument("<choice>").argument("<evidence-sha>")
    .action(async (id: string, choice: string, sha: string, options: { revision?: string }) => {
      const request = select(id, options);
      digest.parse(sha);
      const result = await connect(async (client) => {
        const handle = workflow(client, request);
        const status = await handle.query<ExecutionStatus>(executionQuery);
        if (status.report?.sha256 !== sha) throw new Error("Review the current decision report before submitting");
        const decision = decisionSchema.parse({ binding: request, evidence: status.report, choice, actor: userInfo().username });
        return handle.executeUpdate(decisionUpdate, { args: [decision] });
      });
      console.log(JSON.stringify(result));
    });

  command("approve", "Approve the exact mock integration by its evidence hash",
    program.command("merge").description("Manage simulated merge approval"))
    .argument("<evidence-sha>")
    .action(async (id: string, sha: string, options: { revision?: string }) => {
      const request = select(id, options);
      digest.parse(sha);
      const result = await connect(async (client) => {
        const handle = workflow(client, request);
        const status = await handle.query<ExecutionStatus>(executionQuery);
        if (status.phase !== "AWAITING_MERGE_APPROVAL" || status.delivery?.evidenceHash !== sha) {
          throw new Error("Review the current integration evidence before approving");
        }
        const approval: MergeApproval = {
          kind: "merge", schemaVersion: 1, featureId: id, planRevision: request.revision, planHash: request.planHash,
          actor: userInfo().username, approvedAt: new Date().toISOString(), evidenceHash: sha,
          integrationSha: status.delivery.integrationSha, baseSha: status.delivery.baseSha,
        };
        await handle.executeUpdate(mergeUpdate, { args: [approval] });
        return approval;
      });
      console.log(JSON.stringify(result));
    });

  for (const [verb, signal] of [["pause", pauseSignal], ["resume", resumeSignal]] as const) {
    command(verb, `${verb === "pause" ? "Pause" : "Resume"} at an execution boundary`)
      .action(async (id: string, options: { revision?: string }) => {
        const request = select(id, options);
        await connect((client) => workflow(client, request).signal(signal));
      });
  }
  command("cancel", "Cancel a running execution").action(async (id: string, options: { revision?: string }) => {
    const request = select(id, options);
    await connect((client) => workflow(client, request).cancel());
  });
}
