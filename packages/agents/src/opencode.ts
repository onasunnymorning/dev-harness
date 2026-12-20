import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { redactCredentials } from "@dh/contracts/redaction";
import { LocalStore } from "@dh/storage";
import { DockerFixture } from "./docker.js";
import { z } from "zod";
import { checkpointRef, FixtureProtocol, ProtocolFailure, requestSchema, snapshot, sourcePath } from "./protocol.js";
import type { AgentEvent, AgentRequest, AgentResult, Checkpoint, CodingAgent, SourceFile } from "./index.js";

export type FixtureMode = "normal" | "project-config" | "provider-error" | "stall" | "malformed" | "unknown-usage";
type FixtureOptions = { mode?: FixtureMode; replacement?: string; responseDelayMs?: number };
export type ModelRelay = {
  binding: string;
  route: string;
  config: { provider: "openai" | "anthropic" | "ollama"; model: string; tools: boolean; empty: boolean };
  begin: (signal: AbortSignal) => Promise<void>;
  exchange: (value: unknown, signal: AbortSignal) => Promise<unknown>;
  usage: () => { requests: number; usage: AgentResult["usage"] };
};
const routedRequest = requestSchema.extend({
  role: z.enum(["architect", "implementer", "reviewer", "repair", "documentation"]),
  model: z.strictObject({ provider: z.literal("alias"), id: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/) }),
  allowedWrites: z.array(sourcePath).max(32),
});
export function parseRoutedRequest(input: AgentRequest): AgentRequest {
  const parsed = routedRequest.parse(input);
  const { maxModelSpendUsdCents, ...budget } = parsed.budget;
  return { ...parsed, budget: { ...budget, ...(maxModelSpendUsdCents !== undefined && { maxModelSpendUsdCents }) } };
}
type Accepted = {
  workspace: string;
  baseSha: string;
  files: SourceFile[];
  result: Omit<AgentResult, "checkpoint">;
};

function hash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function encode(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(value) + "\n");
}

function sortFiles(files: SourceFile[]): SourceFile[] {
  return [...files].sort((a, b) => a.path < b.path ? -1 : a.path === b.path ? 0 : 1);
}

export function workspaceIdentity(homePath: string, workspaceId: string): string {
  return hash(JSON.stringify([realpathSync(homePath), workspaceId]));
}

function changedPaths(before: SourceFile[], after: SourceFile[]): string[] {
  const old = new Map(before.map(({ path, content }) => [path, content]));
  const next = new Map(after.map(({ path, content }) => [path, content]));
  return [...new Set([...old.keys(), ...next.keys()])].filter((path) => old.get(path) !== next.get(path)).sort();
}

export class WorkspaceBusy extends Error {}

export class OpenCodeFixtureAgent implements CodingAgent {
  private readonly home: string;

  constructor(homePath: string, private readonly options: FixtureOptions = {}, private readonly relay?: ModelRelay) {
    if (!isAbsolute(homePath)) throw new Error("Agent storage path must be absolute");
    const delay = options.responseDelayMs ?? 0;
    if (!Number.isInteger(delay) || delay < 0 || delay > 10_000) throw new Error("Invalid fixture response delay");
    mkdirSync(join(homePath, "workspaces"), { recursive: true, mode: 0o700 });
    this.home = realpathSync(homePath);
  }

  capabilities() {
    return { roles: ["implementer", "repair"] as const, restartFromCheckpoint: true };
  }

  async recover(reference: Checkpoint): Promise<SourceFile[]> {
    const store = new LocalStore(this.home);
    try {
      return this.readCheckpoint(store, reference).files;
    } finally {
      store.close();
    }
  }

  private readCheckpoint(store: LocalStore, reference: Checkpoint): Accepted {
    const ref = checkpointRef.parse(reference);
    const found = store.getArtifact(ref.featureId, ref.artifact);
    if (!found || found.artifact.sha256 !== ref.sha256) throw new Error("Checkpoint does not match the reference");
    const entry = JSON.parse(found.content.toString()) as Accepted;
    entry.files = snapshot.parse(entry.files);
    return entry;
  }

  async execute(request: AgentRequest, onEvent: (event: AgentEvent) => void, cancellation: AbortSignal): Promise<AgentResult> {
    const input = (this.relay ? routedRequest : requestSchema).parse(request);
    const workspace = workspaceIdentity(this.home, input.workspaceId);
    const operation = hash(JSON.stringify([
      workspace, input.featureId, input.planRevision, input.workItemId, input.attempt,
      ...(this.relay ? [this.relay.route] : []),
    ]));
    const lock = new DatabaseSync(join(this.home, "workspaces", `${workspace}.sqlite`), { timeout: 0 });
    try {
      try { lock.exec("BEGIN EXCLUSIVE"); } catch (error) {
        if ((error as { errcode?: number }).errcode === 5) throw new WorkspaceBusy("Workspace already has a live owner");
        throw error;
      }
      return await this.run(input, workspace, operation, onEvent, cancellation);
    } finally {
      lock.close();
    }
  }

  private async run(
    input: ReturnType<typeof routedRequest.parse> | ReturnType<typeof requestSchema.parse>, workspace: string, operation: string,
    onEvent: (event: AgentEvent) => void, cancellation: AbortSignal,
  ): Promise<AgentResult> {
    const store = new LocalStore(this.home);
    const docker = new DockerFixture();
    try {
      const { featureId } = input;
      const relay = this.relay;
      const prefix = `${relay ? "e07" : "e03"}-${operation}`;
      const name = `${prefix}-checkpoint.json`;
      const evidence = `${prefix}-${randomUUID()}-events.json`;
      const fixtureMode = this.options.mode ?? "normal";
      const replacement = this.options.replacement ?? "export const value = 2;\n";
      store.putArtifact(featureId, `${prefix}-input.json`, encode({
        digest: hash(JSON.stringify({ input, fixtureMode, replacement, ...(relay && { binding: relay.binding }) })),
      }));
      const events: AgentEvent[] = [];
      const emit = (event: AgentEvent) => {
        if (events.length >= 512) throw new ProtocolFailure("Too many OpenCode events");
        events.push(event);
        onEvent(event);
      };
      const prior = await docker.find(workspace);
      if (prior) {
        await docker.remove(workspace, prior);
        emit({ kind: "reconciled", detail: "Prior fixture container removed" });
      }
      const existing = store.getArtifact(featureId, name);
      if (existing) {
        const checkpoint = { featureId, artifact: name, sha256: existing.artifact.sha256 };
        return { ...this.readCheckpoint(store, checkpoint).result, checkpoint };
      }
      let before: SourceFile[];
      if ("files" in input.source) before = sortFiles(input.source.files);
      else {
        const checkpoint = this.readCheckpoint(store, input.source.checkpoint);
        if (input.source.checkpoint.featureId !== featureId
          || checkpoint.workspace !== workspace || checkpoint.baseSha !== input.baseSha) {
          throw new Error("Checkpoint belongs to another workspace or base revision");
        }
        before = checkpoint.files;
      }
      const timeout = AbortSignal.timeout(input.budget.timeoutMs);
      const signal = AbortSignal.any([cancellation, timeout]);
      const protocol = new FixtureProtocol();
      let container: string | undefined;
      let result: Omit<AgentResult, "checkpoint">;
      let after: SourceFile[] | undefined;
      let cleanupFailure: unknown;
      const metadata = () => ({
        ...(relay ? { requests: relay.usage().requests } : protocol.result && { requests: protocol.result.requests }),
        ...(protocol.sessionId && { sessionId: protocol.sessionId }),
      });
      const usage = () => relay?.usage().usage ?? protocol.usage();
      try {
        signal.throwIfAborted();
        if (relay) await relay.begin(signal);
        container = await docker.create(workspace, relay ? "relay" : "implementer");
        emit({ kind: "started", detail: "Isolated OpenCode fixture started" });
        const code = await docker.attach(container, {
          files: before, ...(relay ? { relay: relay.config, allowedWrites: input.allowedWrites, timeoutMs: input.budget.timeoutMs } : {
            target: input.allowedWrites[0], replacement, fixtureMode,
          }),
          responseDelayMs: this.options.responseDelayMs ?? 0,
          maxRequests: input.budget.maxRequests,
          prompt: `${input.context}\n\nAcceptance criteria:\n${input.criteria.join("\n")}`,
        }, signal, relay ? async (line) => {
          if (line.startsWith('{"type":"model",')) {
            return relay.exchange((JSON.parse(line) as { value: unknown }).value, signal);
          }
          protocol.receive(line, emit);
          return undefined;
        } : (line) => protocol.receive(line, emit), Boolean(relay), relay ? input.budget.maxRequests : 0);
        const output = protocol.result;
        if (output?.limited) throw new ProtocolFailure("Fixture request budget exhausted");
        if (output?.failed) throw new ProtocolFailure("Fixture provider failed");
        if (!output) throw new ProtocolFailure("Docker fixture exited without a result");
        if (code !== 0 || output.code !== 0 || protocol.failed || !protocol.sessionId
          || !(relay?.usage().requests ?? output.requests)) {
          throw new ProtocolFailure("OpenCode did not complete the fixture request");
        }
        after = sortFiles(output.files);
        const changedFiles = changedPaths(before, after);
        if (changedFiles.some((path) => !input.allowedWrites.includes(path))
          || (!relay && !after.some((file) => file.path === input.allowedWrites[0] && file.content === replacement))) {
          throw new ProtocolFailure("Fixture output failed the independent source check");
        }
        result = { status: "succeeded", summary: relay ? "Isolated model attempt completed" : "Offline fixture source check passed",
          changedFiles, usage: usage(), ...metadata(), evidence, ...(relay && { text: redactCredentials(protocol.text) }) };
      } catch (error) {
        const status = cancellation.aborted ? "cancelled" : "failed";
        const summary = cancellation.aborted ? "Agent attempt cancelled"
          : timeout.aborted ? "Agent attempt timed out"
          : error instanceof ProtocolFailure ? error.message : "Docker fixture execution failed";
        events.push({ kind: "error", detail: summary });
        result = { status, summary, changedFiles: [], usage: usage(), ...metadata(), evidence };
      } finally {
        // An ambiguous create can leave a container before the CLI returns its ID.
        try {
          const found = container ?? await docker.find(workspace);
          if (found) await docker.remove(workspace, found);
        } catch (error) {
          cleanupFailure = error;
        }
      }
      if (cleanupFailure) {
        const summary = "Fixture container cleanup could not be confirmed";
        events.push({ kind: "error", detail: summary });
        result = { ...result, status: "failed", summary, changedFiles: [] };
      } else if (signal.aborted && result.status === "succeeded") {
        const summary = cancellation.aborted ? "Agent attempt cancelled" : "Agent attempt timed out";
        events.push({ kind: "error", detail: summary });
        result = { ...result, status: cancellation.aborted ? "cancelled" : "failed", summary, changedFiles: [] };
      }
      store.putArtifact(featureId, evidence, encode({ events, result }));
      if (cleanupFailure) throw new Error(result.summary, { cause: cleanupFailure });
      if (result.status !== "succeeded" || !after) return result;
      const saved = store.putArtifact(featureId, name, encode({ workspace, baseSha: input.baseSha, files: after, result }));
      return { ...result, checkpoint: { featureId, artifact: name, sha256: saved.sha256 } };
    } finally {
      try { docker.close(); } finally { store.close(); }
    }
  }
}
