import { once } from "node:events";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import type { Receipt } from "@dh/delivery";
import type { DisposableGit } from "@dh/delivery/git";

type Record = {
  number: number; head: string; base: string; body: string; title: string; draft: boolean; receipt?: Receipt;
};
type Fault = "none" | "drop-before" | "hold-after";
const repository = "fixture/delivery";
const root = `/repos/${repository}/pulls`;
const serverRequiredChecks = ["integration"];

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
  const behavior = {
    createFault: "none" as Fault, mergeFault: "none" as Fault, protected: true,
    beforeMerge: undefined as (() => void) | undefined,
    createCalls: 0, mergeCalls: 0, maxParallelCreates: 0,
  };
  let activeCreates = 0;
  let origin = "";
  function view(record: Record) {
    return {
      number: record.number, html_url: `${origin}/fixture/delivery/pull/${record.number}`,
      state: record.receipt ? "closed" : "open", merged: Boolean(record.receipt),
      draft: record.draft, body: record.body, title: record.title,
      head: { ref: record.head, sha: git.branch(record.head), repo: { full_name: repository } },
      base: { ref: record.base, sha: git.branch(record.base), repo: { full_name: repository } },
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
    if (pathname === root && request.method === "GET") {
      const head = url.searchParams.get("head");
      const base = url.searchParams.get("base");
      const values = records.filter((item) => (!head || head === `fixture:${item.head}`) && (!base || base === item.base));
      return send(response, 200, values.map(view));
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
    const ends = /^(\/repos\/fixture\/delivery\/pulls|\/_fixture\/(?:merge|ci))\/(\d+)$/.exec(pathname);
    const record = records.find((item) => item.number === Number(ends?.[2]));
    if (!record) return send(response, 404, { message: "Not found" });
    if (ends?.[1] === root && request.method === "GET") return send(response, 200, view(record));
    if (ends?.[1] === "/_fixture/ci" && request.method === "GET") return send(response, 200, status(record));
    if (ends?.[1] !== "/_fixture/merge") return send(response, 404, { message: "Not found" });
    if (request.method === "GET") return send(response, record.receipt ? 200 : 404, record.receipt ?? { message: "No receipt" });
    if (request.method !== "POST") return send(response, 405, { message: "Unsupported request" });
    behavior.mergeCalls++;
    const input = await json<Omit<Receipt, "mergedSha"> & { requiredChecks: string[] }>(request);
    behavior.beforeMerge?.();
    const current = view(record);
    const ci = status(record);
    if (record.receipt || record.draft || record.base !== "main" || !record.head.endsWith("/integration") || current.head.sha !== input.headSha
      || current.base.sha !== input.baseSha || !ci.protected
      || !serverRequiredChecks.every((id) => input.requiredChecks.includes(id) && ci.checks.some((check) =>
        check.id === id && check.state === "passed" && check.headSha === input.headSha && check.baseSha === input.baseSha
      ))) {
      return send(response, 409, { message: "Fixture refs or branch protection changed" });
    }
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
    origin, behavior, records,
    ready(number: number, ids = ["integration"], state: "passed" | "failed" = "passed") {
      const record = records.find((item) => item.number === number);
      if (!record) throw new Error("Expected a fixture PR");
      const headSha = git.branch(record.head);
      const baseSha = git.branch(record.base);
      if (!headSha || !baseSha) throw new Error("Expected published refs");
      record.draft = false;
      checks.set(number, { ids, state, headSha, baseSha });
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    },
  };
}
