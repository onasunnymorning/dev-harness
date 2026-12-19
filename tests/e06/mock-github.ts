import { once } from "node:events";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import type { Receipt } from "@dh/delivery";
import type { DisposableGit } from "@dh/delivery/git";

type Record = {
  number: number; head: string; base: string; body: string; title: string; draft: boolean; closed?: boolean; receipt?: Receipt;
  mergedAt?: string; externalBaseSha?: string;
};
type Fault = "none" | "drop-before" | "hold-after";
type ReadyFault = Fault | "drop-after" | "forbidden" | "graphql-error" | "false-success";
type MergeFault = Fault | "reject-conflict" | "reject-forbidden" | "unconfirmed-conflict";
type ReadFault = number | "reset" | "pass";
const repository = "fixture/delivery";
const root = `/repos/${repository}/pulls`;
const serverRequiredChecks = ["integration"];

function isClosed(record: Record) {
  return Boolean(record.closed || record.mergedAt || record.receipt);
}

function send(response: ServerResponse, code: number, body: unknown) {
  response.writeHead(code, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

async function json<T>(request: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > 16_384) throw new Error("Mock request exceeds fixture limit");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as T;
}

export async function mockGitHub(git: DisposableGit) {
  const records: Record[] = [];
  const checks = new Map<number, { ids: string[]; headSha: string; baseSha: string; state: "passed" | "failed" }>();
  const mergeRequests: { operation: string; attempt: number }[] = [];
  const readyRequests: { number: number; operation: string }[] = [];
  const reads = { list: 0, pull: 0, receipt: 0, ci: 0 };
  const faults: { [key in keyof typeof reads]: ReadFault[] } = { list: [], pull: [], receipt: [], ci: [] };
  const behavior = {
    createFault: "none" as Fault, mergeFault: "none" as MergeFault, protected: true,
    readyFault: "none" as ReadyFault,
    beforeRead: undefined as ((record: Record) => void) | undefined,
    beforeMerge: undefined as (() => void) | undefined,
    createCalls: 0, mergeCalls: 0, maxParallelCreates: 0,
    pageSize: 30,
  };
  let activeCreates = 0;
  let origin = "";
  function view(record: Record) {
    return {
      number: record.number, node_id: `PR_${record.number}`, html_url: `${origin}/fixture/delivery/pull/${record.number}`,
      state: isClosed(record) ? "closed" : "open", merged: Boolean(record.receipt),
      merged_at: record.mergedAt ?? null,
      draft: record.draft, body: record.body, title: record.title,
      head: { ref: record.head, sha: git.branch(record.head), repo: { full_name: repository } },
      base: { ref: record.base, sha: record.externalBaseSha ?? git.branch(record.base), repo: { full_name: repository } },
    };
  }
  function status(record: Record) {
    const ci = checks.get(record.number);
    return {
      protected: behavior.protected,
      checks: ci?.ids.map((id) => ({ id, state: ci.state, headSha: ci.headSha, baseSha: ci.baseSha })) ?? [],
    };
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const url = new URL(request.url ?? "", origin);
    const pathname = url.pathname;
    if (request.method === "GET") {
      const kind = pathname === root ? "list" : pathname.startsWith(root + "/") ? "pull"
        : pathname.startsWith("/_fixture/ci/") ? "ci" : "receipt";
      reads[kind]++;
      const fault = faults[kind].shift();
      if (fault === "reset") return response.destroy();
      if (typeof fault === "number") return send(response, fault, { message: "private diagnostic canary" });
    }
    if (pathname === root && request.method === "GET") {
      const head = url.searchParams.get("head");
      const base = url.searchParams.get("base");
      const state = url.searchParams.get("state") ?? "open";
      const values = records.filter((item) => (!head || head === `fixture:${item.head}`) && (!base || base === item.base)
        && (state === "all" || state === (isClosed(item) ? "closed" : "open")));
      const page = Number(url.searchParams.get("page") ?? 1);
      const size = Math.min(behavior.pageSize, Number(url.searchParams.get("per_page") ?? 30));
      if (page * size < values.length) {
        url.searchParams.set("page", String(page + 1));
        response.setHeader("link", `<${url.href}>; rel="next"`);
      }
      return send(response, 200, values.slice((page - 1) * size, page * size).map(view));
    }
    if (pathname === root && request.method === "POST") {
      behavior.createCalls++;
      if (behavior.createFault === "drop-before") return response.destroy();
      const input = await json<Omit<Record, "number">>(request);
      if (!input.draft || !git.branch(input.head) || !git.branch(input.base) ||
        records.some((record) => record.head === input.head && record.base === input.base)) {
        return send(response, 422, { message: "Invalid or duplicate fixture PR" });
      }
      const record = { ...input, number: records.length + 1 };
      records.push(record);
      if (behavior.createFault === "hold-after") return;
      activeCreates++;
      behavior.maxParallelCreates = Math.max(activeCreates, behavior.maxParallelCreates);
      try {
        await delay(100);
        return send(response, 201, view(record));
      } finally { activeCreates--; }
    }
    if (pathname === "/graphql" && request.method === "POST") {
      const { query, variables } = await json<{
        query: string; variables: { input: { pullRequestId: string; clientMutationId: string } };
      }>(request);
      const { pullRequestId, clientMutationId } = variables.input;
      const target = records.find((item) => `PR_${item.number}` === pullRequestId);
      if (!query.includes("markPullRequestReadyForReview(input: $input)") || !target || !/^[0-9a-f]{64}$/.test(clientMutationId)) {
        return send(response, 400, { message: "Invalid readiness mutation" });
      }
      readyRequests.push({ number: target.number, operation: clientMutationId });
      const fault = behavior.readyFault;
      if (fault === "drop-before") return response.destroy();
      if (fault === "forbidden") return send(response, 403, { message: "Forbidden" });
      if (fault === "graphql-error" || isClosed(target) || !target.draft) {
        return send(response, 200, { data: null, errors: [{ message: "Cannot mark ready" }] });
      }
      if (fault !== "false-success") target.draft = false;
      if (fault === "drop-after") return response.destroy();
      if (fault === "hold-after") return;
      return send(response, 200, {
        data: { markPullRequestReadyForReview: { clientMutationId, pullRequest: { id: pullRequestId, isDraft: false } } },
      });
    }
    const ends = /^(\/repos\/fixture\/delivery\/pulls|\/_fixture\/(?:merge|ci))\/(\d+)$/.exec(pathname);
    const record = records.find((item) => item.number === Number(ends?.[2]));
    if (!record) return send(response, 404, { message: "Not found" });
    if (ends?.[1] === root && request.method === "GET") {
      behavior.beforeRead?.(record);
      return send(response, 200, view(record));
    }
    if (ends?.[1] === "/_fixture/ci" && request.method === "GET") return send(response, 200, status(record));
    if (ends?.[1] !== "/_fixture/merge") return send(response, 404, { message: "Not found" });
    if (request.method === "GET") return send(response, record.receipt ? 200 : 404, record.receipt ?? { message: "No receipt" });
    if (request.method !== "POST") return send(response, 405, { message: "Unsupported request" });
    behavior.mergeCalls++;
    const input = await json<Omit<Receipt, "mergedSha"> & { requiredChecks: string[]; attempt: number }>(request);
    mergeRequests.push({ operation: input.operation, attempt: input.attempt });
    const reject = (code: 403 | 409) => send(response, code, {
      outcome: "rejected-before-write", operation: input.operation, attempt: input.attempt,
    });
    behavior.beforeMerge?.();
    const current = view(record);
    const ci = status(record);
    if (record.receipt) return send(response, 409, { message: "A fixture merge receipt already exists" });
    if (record.draft || isClosed(record) || record.base !== "main" || !record.head.endsWith("/integration") || current.head.sha !== input.headSha
      || current.base.sha !== input.baseSha || !ci.protected
      || !serverRequiredChecks.every((id) => input.requiredChecks.includes(id) && ci.checks.some((check) =>
        check.id === id && check.state === "passed" && check.headSha === input.headSha && check.baseSha === input.baseSha
      ))) {
      return reject(409);
    }
    if (behavior.mergeFault === "reject-conflict") return reject(409);
    if (behavior.mergeFault === "reject-forbidden") return reject(403);
    if (behavior.mergeFault === "unconfirmed-conflict") return send(response, 409, { message: "Unconfirmed fixture conflict" });
    if (behavior.mergeFault === "drop-before") return response.destroy();
    try {
      record.receipt = {
        operation: input.operation, headSha: input.headSha, baseSha: input.baseSha, evidenceHash: input.evidenceHash,
        mergedSha: git.simulateGuardedMerge(record.head, input.headSha, input.baseSha),
      };
    } catch {
      return send(response, 409, { message: "Protected ref compare-and-set failed" });
    }
    if (behavior.mergeFault === "hold-after") return;
    return send(response, 200, record.receipt);
  }

  const server = createServer((request, response) => {
    void handle(request, response).catch(() => {
      if (!response.headersSent) send(response, 500, { message: "Fixture API error" });
      else response.destroy();
    });
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected fixture API TCP address");
  origin = `http://127.0.0.1:${address.port}`;
  return {
    origin, behavior, records, mergeRequests, readyRequests, reads, faults,
    setChecks(number: number, ids = ["integration"], state: "passed" | "failed" = "passed") {
      const record = records.find((item) => item.number === number);
      if (!record) throw new Error("Expected a fixture PR");
      const headSha = git.branch(record.head);
      const baseSha = git.branch(record.base);
      if (!headSha || !baseSha) throw new Error("Expected published refs");
      checks.set(number, { ids, state, headSha, baseSha });
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    },
  };
}
