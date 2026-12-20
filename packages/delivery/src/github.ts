import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { branchFor, branchName, digest, oid, remoteRepository } from "./contracts.js";
import type { Binding, Delivery, MergeRetry, Pull, PullSpec, Receipt } from "./contracts.js";
import { OperationBlocked, operationKey, reconcileWrite, writeSubmitted } from "./journal.js";
import { TransientDeliveryFailure } from "./failures.js";

const endpoint = `/repos/${remoteRepository}/pulls`;
const repository = z.object({ full_name: z.literal(remoteRepository) });
const gitRef = z.object({ ref: branchName, sha: oid, repo: repository });
const rawPull = z.object({
  number: z.int().positive(), node_id: z.string().min(1).max(256), html_url: z.url(), state: z.enum(["open", "closed"]),
  draft: z.boolean(), merged: z.boolean().optional(), merged_at: z.string().nullable().optional(),
  head: gitRef, base: gitRef, body: z.string().nullable(),
});
// A retargeted PR can point outside the harness branch namespace. Only the
// approved branchName may pass reconciliation or be used for a write.
const listedPull = rawPull.extend({
  base: gitRef.extend({ ref: z.string().min(1).max(255).regex(/^[A-Za-z0-9._/-]+$/) }),
});
const markReady = `mutation Ready($input: MarkPullRequestReadyForReviewInput!) {
  markPullRequestReadyForReview(input: $input) { clientMutationId pullRequest { id isDraft } }
}`;
const readyResponse = z.object({
  errors: z.array(z.unknown()).max(0).optional(),
  data: z.object({
    markPullRequestReadyForReview: z.object({
      clientMutationId: digest, pullRequest: z.object({ id: z.string(), isDraft: z.literal(false) }),
    }),
  }),
});
const ciState = z.strictObject({
  protected: z.boolean(),
  checks: z.array(z.strictObject({ id: z.string(), state: z.enum(["passed", "failed", "pending"]), headSha: oid, baseSha: oid })),
});
const receiptSchema = z.strictObject({ operation: digest, headSha: oid, baseSha: oid, evidenceHash: digest, mergedSha: oid });
const rejectionSchema = z.strictObject({
  outcome: z.literal("rejected-before-write"), operation: digest, attempt: z.union([z.literal(1), z.literal(2)]),
});

export interface PullRequests {
  ensure(binding: Binding, purpose: string, spec: PullSpec, signal: AbortSignal, revalidate?: () => void): Promise<Pull>;
  ensureReadyIntegration(binding: Binding, spec: PullSpec, signal: AbortSignal, revalidate: () => void): Promise<Pull>;
  read(number: number, signal: AbortSignal): Promise<Pull>;
}

const temporaryStatuses = new Set([408, 429, 500, 502, 503, 504]);
const temporaryCodes = new Set([
  "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT",
]);
type ReadOperation = "PR lookup" | "PR read" | "merge receipt" | "protected CI";

class LoopbackTransport {
  private readonly origin: string;
  constructor(url: string) {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1" || !parsed.port || parsed.pathname !== "/"
      || parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw new Error("E06 requires a loopback mock GitHub API");
    }
    this.origin = parsed.origin;
  }

  async request(path: string, signal: AbortSignal, method: "GET" | "POST", body?: unknown) {
    return fetch(this.origin + path, {
      method, redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
      ...(body !== undefined && { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
  }

  async read(path: string, signal: AbortSignal, operation: ReadOperation) {
    try {
      const response = await this.request(path, signal, "GET");
      if (!response.ok) {
        await response.body?.cancel();
        if (operation === "merge receipt" && response.status === 404) return undefined;
        const reason = `Mock GitHub ${operation} failed (HTTP ${response.status})`;
        if (temporaryStatuses.has(response.status)) throw new TransientDeliveryFailure(reason);
        throw new OperationBlocked(reason);
      }
      return { data: await json(response), headers: response.headers };
    } catch (error) {
      signal.throwIfAborted();
      const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
      if (error instanceof Error && error.name === "TimeoutError") {
        throw new TransientDeliveryFailure(`Mock GitHub ${operation} timed out`);
      }
      if (cause instanceof Error && "code" in cause && typeof cause.code === "string" && temporaryCodes.has(cause.code)) {
        throw new TransientDeliveryFailure(`Mock GitHub ${operation} connection failed (${cause.code})`);
      }
      throw error;
    }
  }
}

async function json(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Mock GitHub response has no body");
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 128 * 1024) throw new Error("Mock GitHub response is too large");
      chunks.push(value);
    }
  } finally { await reader.cancel(); }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function markerFor(key: string) { return `<!-- dev-harness-operation:${key} -->`; }

function toPull(raw: z.infer<typeof rawPull>): Pull {
  return {
    number: raw.number, url: raw.html_url, state: raw.state, draft: raw.draft,
    merged: raw.merged === true || typeof raw.merged_at === "string",
    head: raw.head.ref, base: raw.base.ref, headSha: raw.head.sha, baseSha: raw.base.sha,
  };
}

export class GitHubFixturePullRequests implements PullRequests {
  private readonly client: LoopbackTransport;
  constructor(private readonly home: string, url: string) {
    this.client = new LoopbackTransport(url);
  }

  async read(number: number, signal: AbortSignal): Promise<Pull> {
    return toPull(await this.readRaw(number, signal));
  }

  private async readRaw(number: number, signal: AbortSignal) {
    if (!Number.isSafeInteger(number) || number <= 0) throw new Error("Invalid PR number");
    const response = await this.client.read(`${endpoint}/${number}`, signal, "PR read");
    const payload = rawPull.parse(response?.data);
    if (payload.number !== number) throw new OperationBlocked("GitHub returned a different pull request");
    return payload;
  }

  async ensure(binding: Binding, purpose: string, spec: PullSpec, signal: AbortSignal, revalidate?: () => void): Promise<Pull> {
    return toPull(await this.ensureRaw(binding, purpose, spec, signal, revalidate));
  }

  private async ensureRaw(binding: Binding, purpose: string, spec: PullSpec, signal: AbortSignal, revalidate?: () => void) {
    branchName.parse(spec.head);
    branchName.parse(spec.base);
    oid.parse(spec.headSha);
    oid.parse(spec.baseSha);
    if (spec.head === spec.base) throw new OperationBlocked("A PR must target a different branch");
    const key = operationKey(binding, `pull/${purpose}`);
    const marker = markerFor(key);
    return reconcileWrite(this.home, binding.featureId, key, spec, signal, {
      observe: async () => {
        const matches: z.infer<typeof listedPull>[] = [];
        for (let page = 1; page <= 3; page++) {
          const query = new URLSearchParams({ state: "all", head: `fixture:${spec.head}`, per_page: "30", page: String(page) });
          const response = await this.client.read(`${endpoint}?${query}`, signal, "PR lookup");
          matches.push(...z.array(listedPull).parse(response?.data).filter((pull) => pull.head.ref === spec.head));
          if (!response?.headers.get("link")?.includes('rel="next"')) break;
          if (page === 3) throw new OperationBlocked("PR lookup exceeded its reconciliation limit");
        }
        if (matches.length > 1) throw new OperationBlocked(`Multiple pull requests use source branch ${spec.head}`);
        const found = matches[0];
        if (!found) return undefined;
        if (!found.body?.split("\n").includes(marker)) {
          throw new OperationBlocked(`A conflicting pull request #${found.number} already uses source branch ${spec.head}`);
        }
        const pull = toPull(found);
        if (pull.base !== spec.base) {
          throw new OperationBlocked(`PR #${pull.number} for ${purpose} targets ${pull.base}, expected ${spec.base}. `
            + "Restore the approved target or approve a revised plan");
        }
        if (pull.state !== "open" || pull.merged) {
          throw new OperationBlocked(`PR #${pull.number} for ${purpose} was unexpectedly ${pull.merged ? "merged" : "closed"}`);
        }
        if (pull.headSha !== spec.headSha || pull.baseSha !== spec.baseSha) {
          throw new OperationBlocked("Pull request refs no longer match the authorized revisions");
        }
        return found;
      },
      beforeWrite: async () => { revalidate?.(); },
      write: async () => {
        const response = await this.client.request(endpoint, signal, "POST", {
          title: spec.title, head: spec.head, base: spec.base, draft: true, body: marker,
        });
        // Reconcile even 201 and 422, since either may accompany an existing PR.
        await response.body?.cancel();
      },
    });
  }

  async ensureReadyIntegration(binding: Binding, spec: PullSpec, signal: AbortSignal, revalidate: () => void): Promise<Pull> {
    if (spec.head !== branchFor(binding, "integration") || spec.base !== "main") {
      throw new OperationBlocked("Only the final integration PR can be marked ready");
    }
    const initial = await this.ensureRaw(binding, "integration", spec, signal, revalidate);
    const marker = markerFor(operationKey(binding, "pull/integration"));
    const key = operationKey(binding, "ready/integration");
    const intent = { repository: remoteRepository, number: initial.number, nodeId: initial.node_id, spec };
    const reverted = "The integration PR returned to draft. Review its status before continuing";
    return reconcileWrite(this.home, binding.featureId, key, intent, signal, {
      blockOnReversion: reverted,
      observe: async () => {
        const raw = await this.readRaw(initial.number, signal);
        const pull = toPull(raw);
        if (raw.node_id !== initial.node_id || !raw.body?.split("\n").includes(marker)
          || pull.state !== "open" || pull.merged || pull.head !== spec.head || pull.base !== spec.base
          || pull.headSha !== spec.headSha || pull.baseSha !== spec.baseSha) {
          throw new OperationBlocked("Integration PR identity, ownership, state or revisions changed during readiness");
        }
        if (pull.draft && !initial.draft) throw new OperationBlocked(reverted);
        if (pull.draft) return undefined;
        revalidate();
        return pull;
      },
      beforeWrite: async () => { revalidate(); },
      write: async () => {
        const response = await this.client.request("/graphql", signal, "POST", {
          query: markReady, variables: { input: { pullRequestId: initial.node_id, clientMutationId: key } },
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new OperationBlocked(`GitHub PR readiness failed (HTTP ${response.status}). Check PR status and permissions`);
        }
        const result = readyResponse.safeParse(await json(response));
        const change = result.success && result.data.data.markPullRequestReadyForReview;
        if (!change || change.clientMutationId !== key || change.pullRequest.id !== initial.node_id) {
          throw new OperationBlocked("GitHub GraphQL did not confirm PR readiness. Check PR status and permissions");
        }
        // Only a fresh, matching read can establish readiness for the integration report.
      },
    });
  }
}

// This route is deliberately outside GitHub's API. It exists only on the local test double.
export class SimulatedMerge {
  private readonly client: LoopbackTransport;
  private readonly pulls: PullRequests;
  constructor(private readonly home: string, url: string) {
    this.client = new LoopbackTransport(url);
    this.pulls = new GitHubFixturePullRequests(home, url);
  }

  /** Whether a merge request for this revision may have reached the server. */
  submitted(binding: Binding): boolean {
    return writeSubmitted(this.home, binding.featureId, operationKey(binding, "merge"));
  }

  /** Look for the receipt of a submitted merge. The server can still be applying a request whose client was cancelled. */
  async receipt(binding: Binding, delivery: Delivery, signal: AbortSignal): Promise<Receipt | undefined> {
    for (let read = 0; read < 6; read++) {
      if (read) await delay(500, undefined, { signal });
      const found = await this.observe(binding, delivery, signal);
      if (found) return found;
    }
    return undefined;
  }

  private async observe(binding: Binding, delivery: Delivery, signal: AbortSignal): Promise<Receipt | undefined> {
    const { number } = delivery.pull;
    const response = await this.client.read(`/_fixture/merge/${number}`, signal, "merge receipt");
    if (!response) return undefined;
    const receipt = receiptSchema.parse(response.data);
    if (receipt.operation !== operationKey(binding, "merge") || receipt.headSha !== delivery.integrationSha
      || receipt.baseSha !== delivery.baseSha || receipt.evidenceHash !== delivery.evidenceHash
      || receipt.mergedSha !== delivery.integrationSha) {
      throw new OperationBlocked("Simulated merge receipt does not match the approved evidence");
    }
    const pull = await this.pulls.read(number, signal);
    if (!pull.merged || pull.headSha !== delivery.integrationSha || pull.head !== delivery.pull.head || pull.base !== delivery.pull.base) {
      throw new OperationBlocked("Pull request state does not confirm the simulated merge");
    }
    return receipt;
  }

  async apply(
    binding: Binding, delivery: Delivery, requiredChecks: string[], revalidate: () => void, signal: AbortSignal,
    retry?: MergeRetry,
  ): Promise<Receipt> {
    const key = operationKey(binding, "merge");
    const number = delivery.pull.number;
    if (!Number.isSafeInteger(number) || number <= 0) throw new Error("Invalid simulated merge PR number");
    const path = `/_fixture/merge/${number}`;
    const expected = { headSha: delivery.integrationSha, baseSha: delivery.baseSha, evidenceHash: delivery.evidenceHash };
    return reconcileWrite(this.home, binding.featureId, key, { number, ...expected, requiredChecks }, signal, {
      observe: () => this.observe(binding, delivery, signal),
      beforeWrite: async () => {
        if (delivery.pull.draft !== false) throw new OperationBlocked("Approval requires fresh ready-for-review evidence");
        const pull = await this.pulls.read(number, signal);
        if (pull.draft) throw new OperationBlocked("The final pull request is still a draft");
        if (pull.head !== delivery.pull.head || pull.base !== delivery.pull.base || pull.state !== "open" || pull.merged
          || pull.headSha !== expected.headSha || pull.baseSha !== expected.baseSha) {
          throw new OperationBlocked("Pull request head or base changed after approval");
        }
        const response = await this.client.read(`/_fixture/ci/${number}`, signal, "protected CI");
        const state = ciState.parse(response?.data);
        if (!state.protected || !requiredChecks.every((id) => state.checks.some((check) =>
          check.id === id && check.state === "passed" && check.headSha === expected.headSha && check.baseSha === expected.baseSha
        ))) throw new OperationBlocked("Required CI or branch protection does not match the approved revision");
        revalidate();
      },
      write: async (attempt) => {
        const response = await this.client.request(path, signal, "POST", { operation: key, ...expected, requiredChecks, attempt });
        const { status } = response;
        if (status === 409 || status === 403) {
          const rejection = rejectionSchema.safeParse(await json(response));
          if (rejection.success && rejection.data.operation === key && rejection.data.attempt === attempt) return { status };
          return;
        }
        await response.body?.cancel();
      },
    }, retry);
  }
}
