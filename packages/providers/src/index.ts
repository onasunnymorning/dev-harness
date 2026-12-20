import { createHash, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { isAbsolute } from "node:path";
import type { AgentEvent, AgentRequest, AgentResult, Checkpoint, CodingAgent, SourceFile } from "@dh/agents";
import { OpenCodeFixtureAgent, parseRoutedRequest } from "@dh/agents/opencode";
import type { ModelRelay } from "@dh/agents/opencode";
import { redactCredentials } from "@dh/contracts/redaction";
import { modelRoles, Planning } from "@dh/planning";
import type { ModelRoute, PublishedPlan } from "@dh/planning";
import { LocalStore } from "@dh/storage";
import { lockOperation, ModelBudgetError, ModelLedger } from "./ledger.js";
import type { Limits, Tokens } from "./ledger.js";
import { checkEndpoint, modelResponse, usageFromStream, validateCall, verifyOllama } from "./transport.js";
import type { Endpoint, Endpoints } from "./transport.js";

export { ModelLedger } from "./ledger.js";
export { usageFromStream, validateCall } from "./transport.js";
export type { Endpoints } from "./transport.js";

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function price(route: ModelRoute, input: number, output: number): number {
  if (route.provider === "ollama") return 0;
  return Math.ceil((input * route.price.input + output * route.price.output) / 1_000_000);
}

function rejection(id: number) {
  return {
    id, status: 400, contentType: "application/json",
    body: '{"error":{"type":"invalid_request_error","message":"Host model policy stopped this attempt"}}',
  };
}

class Attempt {
  private started: number | undefined;
  // Calls and time recorded by an earlier worker that lost this attempt.
  private earlier = { calls: 0, millis: 0 };
  private seen = 0;
  private sent = 0;
  private reports = 0;
  private readonly tokens: Tokens = { input: 0, output: 0 };
  problem: string | undefined;
  fallback = false;

  constructor(
    private readonly ledger: ModelLedger, private readonly id: string, private readonly input: AgentRequest,
    private readonly limits: Limits, private readonly route: ModelRoute, private readonly endpoint: Endpoint | undefined,
    private readonly revalidate: () => void,
  ) {}

  async begin(signal: AbortSignal): Promise<void> {
    try {
      const begun = this.ledger.begin(this.id, this.input.featureId, this.input.budget.timeoutMs, this.limits);
      if (begun === "fallback") {
        this.fallback = true;
        throw new ModelBudgetError("Prior attempt reached an approved fallback condition");
      }
      this.earlier = begun;
      this.started = performance.now();
      if (!this.endpoint) {
        this.fallback = true;
        throw new ModelBudgetError("The approved model endpoint is unavailable");
      }
      checkEndpoint(this.endpoint, this.route);
      if (this.route.provider === "ollama") {
        try {
          await verifyOllama(this.endpoint, this.route, signal);
        } catch (error) {
          this.fallback = !signal.aborted;
          throw error instanceof ModelBudgetError ? error
            : new ModelBudgetError("Ollama availability or pinned model capability check failed");
        }
      }
    } catch (error) {
      this.problem = error instanceof ModelBudgetError ? error.message : "Model endpoint configuration is invalid";
      throw error;
    }
  }

  async exchange(value: unknown, signal: AbortSignal): Promise<unknown> {
    const ordinal = ++this.seen;
    if (this.problem || signal.aborted) return rejection(ordinal);
    const recorded = this.earlier.calls + ordinal;
    const ceiling = price(this.route, this.route.inputLimit, this.route.outputLimit);
    let reserved = false;
    try {
      const { id, path, payload } = validateCall(value, this.route, ordinal);
      if (!this.endpoint) throw new ModelBudgetError("Model endpoint unavailable");
      if (ordinal > this.input.budget.maxRequests) throw new ModelBudgetError("Attempt model request budget exhausted");
      if (ordinal > 1 && this.route.provider === "ollama") await verifyOllama(this.endpoint, this.route, signal);
      this.revalidate();
      signal.throwIfAborted();
      this.ledger.reserve(this.id, recorded, this.input.featureId, ceiling, this.limits);
      reserved = true;
      this.sent++;
      const response = await modelResponse(this.endpoint, this.route, path, payload, signal, hash([this.id, recorded]));
      if (response.kind === "rejected") {
        const proof = response.proof;
        this.ledger.settle(this.id, recorded, { kind: "rejected", proof });
        const rateLimited = proof.kind === "provider-rejection" && proof.status === 429;
        this.fallback = this.sent === 1 && !signal.aborted && (proof.kind === "connection-refused" || rateLimited);
        if (proof.kind === "connection-refused") this.problem = "The approved model endpoint refused the connection before dispatch";
        else if (proof.kind === "cancelled-before-dispatch") this.problem = "The model call was cancelled before dispatch";
        else {
          const reasons = { 400: "Request validation failed", 401: "Authentication failed", 403: "Authorization failed", 429: "Rate limit reached" };
          this.problem = rateLimited ? "Approved provider rate-limited the attempt"
            : `Approved provider confirmed a non-billable rejection (${proof.status}). ${reasons[proof.status]}`;
        }
        return rejection(id);
      }
      const { reply } = response;
      if (reply.status !== 200 || reply.contentType !== "text/event-stream") throw new Error("Provider did not return a model stream");
      const tokens = usageFromStream(reply.body, this.route);
      if (tokens && (tokens.input > this.route.inputLimit || tokens.output > this.route.outputLimit)) {
        throw new Error("Provider reported usage beyond the approved bound");
      }
      this.ledger.settle(this.id, recorded, tokens
        ? { kind: "completed", tokens, micros: price(this.route, tokens.input, tokens.output) }
        : { kind: "completed", micros: ceiling });
      if (tokens) {
        this.reports++;
        this.tokens.input += tokens.input;
        this.tokens.output += tokens.output;
      }
      return { id, ...reply };
    } catch (error) {
      this.problem = reserved ? "Model call outcome is unresolved. Review the retained reservation."
        : error instanceof ModelBudgetError ? error.message : "Model request failed host policy validation";
      return rejection(ordinal);
    }
  }

  usage(): { requests: number; usage: AgentResult["usage"] } {
    return {
      requests: this.sent,
      usage: this.sent > 0 && this.reports === this.sent
        ? { kind: "reported", inputTokens: this.tokens.input, outputTokens: this.tokens.output }
        : { kind: "unknown" },
    };
  }

  finish(interrupted: boolean): void {
    if (this.started === undefined) return;
    const millis = this.earlier.millis + Math.ceil(performance.now() - this.started);
    this.ledger.finish(this.id, millis, interrupted ? "interrupted" : this.fallback ? "fallback" : "finished");
  }
}

export class RoutedCodingAgent implements CodingAgent {
  constructor(private readonly home: string, private readonly approval: PublishedPlan, private readonly endpoints: Endpoints) {
    if (!isAbsolute(home)) throw new Error("Agent storage path must be absolute");
  }

  capabilities() { return { roles: modelRoles, restartFromCheckpoint: true }; }

  recover(reference: Checkpoint): Promise<SourceFile[]> {
    return new OpenCodeFixtureAgent(this.home).recover(reference);
  }

  async execute(request: AgentRequest, emit: (event: AgentEvent) => void, signal: AbortSignal): Promise<AgentResult> {
    if (request.model?.provider !== "alias") throw new Error("Model alias is required");
    const input = parseRoutedRequest(request);
    const operation = hash([input.featureId, input.planRevision, input.workItemId, input.workspaceId, input.attempt]);
    const lock = lockOperation(this.home, operation);
    try {
      return await this.run(input, operation, emit, signal);
    } finally { lock.close(); }
  }

  private async run(input: AgentRequest, operation: string, emit: (event: AgentEvent) => void, signal: AbortSignal) {
    const store = new LocalStore(this.home);
    try {
      const planning = new Planning(store, this.home, {
        async propose() { throw new Error("Model execution requires an existing approved plan"); },
      });
      const revalidate = () => planning.approvedForExecution(input.featureId, this.approval);
      const { plan, policy } = revalidate();
      const item = plan.workItems.find(({ id }) => id === input.workItemId);
      if (plan.revision !== input.planRevision || plan.repository.baseSha !== input.baseSha || !item
        || !Number.isSafeInteger(input.attempt) || input.attempt < 0 || input.attempt > plan.budget.maxRepairCycles) {
        throw new Error("Agent request does not match the approved work item, revision, or retry budget");
      }
      const readOnly = input.role === "architect" || input.role === "reviewer";
      if (readOnly && input.allowedWrites.length) throw new Error("Read-only model role cannot request writes");
      if (input.role === "architect" && (!("files" in input.source) || input.source.files.length)) {
        throw new Error("Architect uses context text and an empty snapshot");
      }
      const routing = policy.modelRouting;
      const role = routing?.roles[input.role];
      if (!routing || !role || input.model.provider !== "alias" || input.model.id !== role.alias) {
        throw new Error("Model alias is not approved for this role");
      }
      const prefix = `e07-${operation}`;
      const binding = hash([input, this.approval]);
      store.putArtifact(input.featureId, `${prefix}-route-input.json`, Buffer.from(binding));
      const evidence = `${prefix}-routing.json`;
      const prior = store.getArtifact(input.featureId, evidence);
      if (prior) return (JSON.parse(prior.content.toString("utf8")) as { result: AgentResult }).result;
      const authorized = new Set(routing.cloud.find(({ repository }) => repository === plan.repository.id)?.routes);
      const budget = {
        requests: routing.maxRequests,
        millis: plan.budget.maxActiveMinutes * 60_000,
        micros: Math.min(plan.budget.maxModelSpendUsdCents, input.budget.maxModelSpendUsdCents ?? Infinity) * 10_000,
      };
      const ledger = new ModelLedger(this.home);
      try {
        const attempts: AgentResult[] = [];
        let result: AgentResult | undefined;
        for (const id of role.routes) {
          signal.throwIfAborted();
          revalidate();
          const route = routing.routes.find((entry) => entry.id === id)!;
          if (route.provider !== "ollama" && !authorized.has(route.id)) {
            if (!result) throw new Error("Repository lacks explicit authorization for the requested cloud route");
            result = { ...result, summary: "Repository lacks explicit authorization for the fallback cloud route" };
            break;
          }
          const attempt = new Attempt(ledger, hash([operation, id]), input, budget, route, this.endpoints[route.provider], revalidate);
          const relay: ModelRelay = {
            route: id, binding,
            config: {
              provider: route.provider, model: route.model, tools: route.tools,
              empty: input.role === "architect",
            },
            begin: (next) => attempt.begin(next),
            exchange: (value, next) => attempt.exchange(value, next),
            usage: () => attempt.usage(),
          };
          try {
            result = await new OpenCodeFixtureAgent(this.home, {}, relay).execute(input, emit, signal);
          } finally {
            attempt.finish(signal.aborted);
          }
          result = {
            ...result, summary: redactCredentials(attempt.problem ?? result.summary),
            ...(result.text !== undefined && { text: redactCredentials(result.text) }),
            route: { id, provider: route.provider, model: route.model },
          };
          attempts.push(result);
          if (!role.fallback || !attempt.fallback || result.status !== "failed") break;
        }
        if (!result) throw new Error("No approved route was usable");
        // Worker shutdown also cancels. Keep its evidence apart so a retried Activity can run the attempt again.
        const name = result.status === "cancelled" ? `${prefix}-cancelled-${randomUUID()}.json` : evidence;
        const completed = { ...result, evidence: name };
        store.putArtifact(input.featureId, name, Buffer.from(JSON.stringify({
          attempts: attempts.map(({ route, status, summary, requests, usage, evidence }) =>
            ({ route, status, summary, requests, usage, evidence })),
          result: completed,
          budget: ledger.totals(input.featureId),
          rejections: ledger.rejections(input.featureId),
        })));
        return completed;
      } finally {
        ledger.close();
      }
    } finally {
      store.close();
    }
  }
}
