import { z } from "zod";
import { branchName, digest, oid, remoteRepository } from "./contracts.js";
import type { Binding, Delivery, Pull, PullSpec, Receipt } from "./contracts.js";
import { OperationBlocked, operationKey, reconcileWrite } from "./journal.js";

const endpoint = `/repos/${remoteRepository}/pulls`;
const repository = z.object({ full_name: z.literal(remoteRepository) });
const gitRef = z.object({ ref: branchName, sha: oid, repo: repository });
const rawPull = z.object({
  number: z.int().positive(), html_url: z.url(), state: z.enum(["open", "closed"]),
  draft: z.boolean(), merged: z.boolean().optional(), merged_at: z.string().nullable().optional(),
  head: gitRef, base: gitRef, body: z.string().nullable(),
});
const ciState = z.strictObject({
  protected: z.boolean(),
  checks: z.array(z.strictObject({ id: z.string(), state: z.enum(["passed", "failed", "pending"]), headSha: oid, baseSha: oid })),
});
const receiptSchema = z.strictObject({ operation: digest, headSha: oid, baseSha: oid, evidenceHash: digest, mergedSha: oid });

export interface PullRequests {
  ensure(binding: Binding, purpose: string, spec: PullSpec, signal: AbortSignal, revalidate?: () => void): Promise<Pull>;
  read(number: number, signal: AbortSignal): Promise<Pull>;
}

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

  async request(path: string, signal: AbortSignal, method: "GET" | "POST" = "GET", body?: unknown) {
    return fetch(this.origin + path, {
      method, redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
      ...(body !== undefined && { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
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
    if (!Number.isSafeInteger(number) || number <= 0) throw new Error("Invalid PR number");
    const response = await this.client.request(`${endpoint}/${number}`, signal);
    if (!response.ok) throw new Error(`Mock GitHub pull request read failed (${response.status})`);
    const payload = rawPull.parse(await json(response));
    if (payload.number !== number) throw new OperationBlocked("GitHub returned a different pull request");
    return toPull(payload);
  }

  async ensure(binding: Binding, purpose: string, spec: PullSpec, signal: AbortSignal, revalidate?: () => void): Promise<Pull> {
    branchName.parse(spec.head);
    branchName.parse(spec.base);
    oid.parse(spec.headSha);
    oid.parse(spec.baseSha);
    if (spec.head === spec.base) throw new OperationBlocked("A PR must target a different branch");
    const key = operationKey(binding, `pull/${purpose}`);
    const marker = `<!-- dev-harness-operation:${key} -->`;
    return reconcileWrite(this.home, binding.featureId, key, spec, signal, {
      observe: async () => {
        const matches: z.infer<typeof rawPull>[] = [];
        for (let page = 1; page <= 3; page++) {
          const query = new URLSearchParams({ state: "all", head: `fixture:${spec.head}`, base: spec.base, per_page: "30", page: String(page) });
          const response = await this.client.request(`${endpoint}?${query}`, signal);
          if (!response.ok) throw new Error(`Mock GitHub reconciliation read failed (${response.status})`);
          matches.push(...z.array(rawPull).parse(await json(response)).filter((pull) =>
            pull.head.ref === spec.head && pull.base.ref === spec.base));
          if (!response.headers.get("link")?.includes('rel="next"')) break;
          if (page === 3) throw new OperationBlocked("PR lookup exceeded its reconciliation limit");
        }
        if (!matches.length) return undefined;
        const found = matches[0];
        if (matches.length !== 1 || !found?.body?.split("\n").includes(marker)) {
          throw new OperationBlocked("A conflicting pull request already uses this head and base");
        }
        const pull = toPull(found);
        if (pull.headSha !== spec.headSha || (pull.baseSha !== spec.baseSha && !pull.merged)) {
          throw new OperationBlocked("Pull request refs no longer match the authorized revisions");
        }
        return pull;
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
}

// This route is deliberately outside GitHub's API. It exists only on the local test double.
export class SimulatedMerge {
  private readonly client: LoopbackTransport;
  private readonly pulls: PullRequests;
  constructor(private readonly home: string, url: string) {
    this.client = new LoopbackTransport(url);
    this.pulls = new GitHubFixturePullRequests(home, url);
  }

  async apply(
    binding: Binding, delivery: Delivery, requiredChecks: string[], revalidate: () => void, signal: AbortSignal,
  ): Promise<Receipt> {
    const key = operationKey(binding, "merge");
    const number = delivery.pull.number;
    if (!Number.isSafeInteger(number) || number <= 0) throw new Error("Invalid simulated merge PR number");
    const path = `/_fixture/merge/${number}`;
    const expected = { headSha: delivery.integrationSha, baseSha: delivery.baseSha, evidenceHash: delivery.evidenceHash };
    return reconcileWrite(this.home, binding.featureId, key, { number, ...expected, requiredChecks }, signal, {
      observe: async () => {
        const response = await this.client.request(path, signal);
        if (response.status === 404) {
          await response.body?.cancel();
          return undefined;
        }
        if (!response.ok) throw new Error("Could not read the simulated merge receipt");
        const receipt = receiptSchema.parse(await json(response));
        if (receipt.operation !== key || receipt.headSha !== expected.headSha || receipt.baseSha !== expected.baseSha
          || receipt.evidenceHash !== expected.evidenceHash || receipt.mergedSha !== expected.headSha) {
          throw new OperationBlocked("Simulated merge receipt does not match the approved evidence");
        }
        const pull = await this.pulls.read(number, signal);
        if (!pull.merged || pull.headSha !== expected.headSha || pull.head !== delivery.pull.head || pull.base !== delivery.pull.base) {
          throw new OperationBlocked("Pull request state does not confirm the simulated merge");
        }
        return receipt;
      },
      beforeWrite: async () => {
        const pull = await this.pulls.read(number, signal);
        if (pull.draft) throw new OperationBlocked("The final pull request is still a draft");
        if (pull.head !== delivery.pull.head || pull.base !== delivery.pull.base || pull.state !== "open" || pull.merged
          || pull.headSha !== expected.headSha || pull.baseSha !== expected.baseSha) {
          throw new OperationBlocked("Pull request head or base changed after approval");
        }
        const response = await this.client.request(`/_fixture/ci/${number}`, signal);
        if (!response.ok) throw new Error("Could not verify protected branch checks");
        const state = ciState.parse(await json(response));
        if (!state.protected || !requiredChecks.every((id) => state.checks.some((check) =>
          check.id === id && check.state === "passed" && check.headSha === expected.headSha && check.baseSha === expected.baseSha
        ))) throw new OperationBlocked("Required CI or branch protection does not match the approved revision");
        revalidate();
      },
      write: async () => {
        const response = await this.client.request(path, signal, "POST", { operation: key, ...expected, requiredChecks });
        await response.body?.cancel();
        if (response.status === 409 || response.status === 403) {
          throw new OperationBlocked("Simulated merge rejected a concurrent ref or policy change");
        }
      },
    });
  }
}
