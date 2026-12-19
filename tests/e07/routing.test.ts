import { mkdtempSync, rmSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it } from "vitest";
import { modelRoutingSchema } from "@dh/planning";
import { ModelLedger, validateCall } from "@dh/providers";
import { anthropic, ollama, openai, restored, scenario, temporalFixture } from "./fixture.js";
import { mock, modelCanary } from "./mock.js";
import { LocalStore } from "@dh/storage";

const signal = new AbortController().signal;
const quiet = () => {};
const price = (tokens: number, rate: number) => tokens * rate / 1_000_000;

it.each([openai, anthropic])("runs the same Temporal workflow against the $provider native mock", async (route) => {
  const test = await scenario({ routes: [route], allowed: [route.id] });
  const api = await mock(route.provider);
  const runtime = await temporalFixture();
  try {
    const worker = runtime.startWorker(api.env, test.home, route.id);
    const result = await (await runtime.start(test, route.id)).result();
    expect(result.status, JSON.stringify(result) + worker.output()).toBe("succeeded");
    expect(result.route).toEqual({ provider: route.provider, model: route.model, id: route.id });
    expect(result.usage).toEqual({ kind: "reported", inputTokens: 22, outputTokens: 14 });
    expect(result.changedFiles).toEqual(["src/value.ts"]);
    expect(await test.agent({}).recover(result.checkpoint!)).toEqual(restored);
    expect(result.text).toContain("GITHUB_TOKEN=[redacted]");
    const store = new LocalStore(test.home);
    try {
      for (const entry of store.listArtifacts(test.request.featureId, "e07-")) {
        expect(store.getArtifact(test.request.featureId, entry.name)?.content.toString()).not.toContain(modelCanary);
      }
    } finally { store.close(); }
    expect(api.calls).toHaveLength(2);
    for (const call of api.calls) {
      expect(call.raw).not.toContain(api.endpoint.mockKey);
      expect(call.raw).not.toContain("local-relay");
      if (route.provider === "openai") {
        expect(call.headers.authorization).toBe(`Bearer ${api.endpoint.mockKey}`);
        expect(call.path).toBe("/v1/chat/completions");
        expect(call.body).toMatchObject({ max_completion_tokens: route.outputLimit, store: false });
      } else {
        expect(call.headers["x-api-key"]).toBe(api.endpoint.mockKey);
        expect(call.headers["anthropic-version"]).toBe("2023-06-01");
        expect(call.path).toBe("/v1/messages");
        expect(call.body).toMatchObject({ max_tokens: route.outputLimit });
      }
    }
    expect(await test.agent({ [route.provider]: api.endpoint }).execute(test.request, quiet, signal)).toEqual(result);
    expect(api.calls).toHaveLength(2);
  } finally {
    await runtime.close();
    await api.close();
    test.close();
  }
}, 90_000);

it("requires approved aliases and exact repository authorization, including on a fallback", async () => {
  const test = await scenario({ routes: [ollama, openai], fallback: true, approve: false });
  const api = await mock("openai");
  const agent = test.agent({ openai: api.endpoint });
  try {
    expect(test.markdown).toContain("ollama/qwen3");
    await expect(agent.execute(test.request, quiet, signal)).rejects.toThrow("exact current approved plan");
    test.approve();
    await expect(agent.execute({ ...test.request, model: { provider: "openai", id: "mock-gpt" } }, quiet, signal))
      .rejects.toThrow("Model alias");
    await expect(agent.execute({ ...test.request, role: "reviewer" }, quiet, signal)).rejects.toThrow("Read-only");
    const result = await agent.execute(test.request, quiet, signal);
    expect(result).toMatchObject({ status: "failed", route: { provider: "ollama" } });
    expect(api.calls).toHaveLength(0);
    test.writePolicy({ ...test.modelRouting, maxRequests: 2 });
    await expect(agent.execute(test.request, quiet, signal)).rejects.toThrow("Trusted policy changed");
  } finally {
    await api.close();
    test.close();
  }
}, 20_000);

it("uses preapproved fallback after a definite rate limit, and counts both providers", async () => {
  const test = await scenario({ routes: [openai, anthropic], fallback: true, allowed: ["openai", "anthropic"] });
  const first = await mock("openai", "rate-limited");
  const second = await mock("anthropic");
  try {
    const result = await test.agent({ openai: first.endpoint, anthropic: second.endpoint }).execute(test.request, quiet, signal);
    expect(result.status, JSON.stringify(result)).toBe("succeeded");
    expect(result.route?.provider).toBe("anthropic");
    expect(first.calls).toHaveLength(1);
    expect(second.calls).toHaveLength(2);
    const ledger = new ModelLedger(test.home);
    try {
      expect(ledger.totals(test.request.featureId)).toMatchObject({
        requests: 3, unresolved: 0, micros: price(22, anthropic.price.input) + price(14, anthropic.price.output),
      });
    } finally { ledger.close(); }
  } finally {
    await first.close();
    await second.close();
    test.close();
  }
}, 50_000);

it("keeps the full reservation after a complete response without usage", async () => {
  const test = await scenario({ routes: [openai], allowed: ["openai"] });
  const api = await mock("openai", "unknown-usage");
  try {
    const result = await test.agent({ openai: api.endpoint }).execute(test.request, quiet, signal);
    expect(result.status, result.summary).toBe("succeeded");
    expect(result.usage).toEqual({ kind: "unknown" });
    const ledger = new ModelLedger(test.home);
    try {
      expect(ledger.totals(test.request.featureId)).toMatchObject({
        requests: 2, unresolved: 0,
        micros: 2 * (price(openai.inputLimit, openai.price.input) + price(openai.outputLimit, openai.price.output)),
      });
    } finally { ledger.close(); }
  } finally {
    await api.close();
    test.close();
  }
}, 30_000);

it("refuses Ollama before sending source if the server has cloud features enabled", async () => {
  const test = await scenario({ routes: [ollama] });
  const paths: (string | undefined)[] = [];
  const server = createServer((request, response) => {
    paths.push(request.url);
    response.writeHead(200, { "content-type": "application/json" }).end('{"cloud":{"disabled":false}}');
  }).listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a loopback port");
    const result = await test.agent({ ollama: { origin: `http://127.0.0.1:${address.port}` } }).execute(test.request, quiet, signal);
    expect(result).toMatchObject({ status: "failed", requests: 0 });
    expect(paths).toEqual(["/api/status"]);
  } finally {
    server.close();
    await once(server, "close");
    test.close();
  }
}, 20_000);

it("does not dispatch an authorized cloud request that exceeds the approved spend", async () => {
  const test = await scenario({ routes: [openai], allowed: ["openai"], cents: 0 });
  const api = await mock("openai");
  try {
    const result = await test.agent({ openai: api.endpoint }).execute(test.request, quiet, signal);
    expect(result).toMatchObject({ status: "failed", requests: 0 });
    expect(result.summary).toContain("spend budget exhausted");
    expect(api.calls).toEqual([]);
  } finally {
    await api.close();
    test.close();
  }
}, 30_000);

it.each(["disconnect", "redirect"] as const)("retains the paid reservation after %s and blocks retries or fallback", async (mode) => {
  const test = await scenario({ routes: [openai, anthropic], fallback: true, allowed: ["openai", "anthropic"] });
  const second = await mock("anthropic");
  const first = await mock("openai", mode, second.endpoint.origin);
  try {
    const endpoints = { openai: first.endpoint, anthropic: second.endpoint };
    const result = await test.agent(endpoints).execute(test.request, quiet, signal);
    expect(result.status).toBe("failed");
    expect(result.summary).toContain("unresolved");
    await expect(test.agent(endpoints).execute(test.request, quiet, signal)).resolves.toEqual(result);
    const retry = await test.agent(endpoints).execute({ ...test.request, attempt: 1, role: "repair" }, quiet, signal);
    expect(retry.summary).toContain("requires reconciliation");
    expect(first.calls).toHaveLength(1);
    expect(second.calls).toHaveLength(0);
    const ledger = new ModelLedger(test.home);
    try {
      expect(ledger.totals(test.request.featureId)).toMatchObject({
        requests: 1, unresolved: 1, micros: price(openai.inputLimit, openai.price.input) + price(openai.outputLimit, openai.price.output),
      });
    } finally { ledger.close(); }
  } finally {
    await first.close();
    await second.close();
    test.close();
  }
}, 50_000);

it("recovers after a worker dies during a paid call without sending a duplicate", async () => {
  const test = await scenario({ routes: [openai], allowed: ["openai"] });
  const api = await mock("openai", "stall");
  const runtime = await temporalFixture();
  try {
    const first = runtime.startWorker(api.env, test.home, "paid-crash");
    const handle = await runtime.start(test, "paid-crash");
    for (let i = 0; i < 80 && api.calls.length === 0; i++) await delay(100);
    expect(api.calls, first.output()).toHaveLength(1);
    await first.stop("SIGKILL");
    runtime.startWorker(api.env, test.home, "paid-crash");
    const result = await handle.result();
    expect(result.status).toBe("failed");
    expect(result.summary).toContain("already recorded");
    expect(api.calls).toHaveLength(1);
  } finally {
    await runtime.close();
    await api.close();
    test.close();
  }
}, 90_000);

it("enforces persistent time, spend and request caps across reopened ledgers", () => {
  const home = mkdtempSync(join(tmpdir(), "dh-e07-ledger-"));
  const limits = { requests: 2, millis: 100, micros: 30 };
  try {
    let ledger = new ModelLedger(home);
    try {
      expect(ledger.begin("a", "feature", 80, limits)).toBe("started");
      ledger.reserve("a", 1, "feature", 30, limits);
      expect(() => ledger.reserve("a", 1, "feature", 0, limits)).toThrow("already reserved");
      ledger.settle("a", 1, { kind: "completed", micros: 15 });
    } finally { ledger.close(); }
    ledger = new ModelLedger(home);
    try {
      expect(() => ledger.begin("a", "feature", 20, limits)).toThrow("already recorded");
      expect(() => ledger.begin("b", "feature", 21, limits)).toThrow("time budget");
      ledger.begin("b", "feature", 20, limits);
      expect(() => ledger.reserve("b", 1, "feature", 16, limits)).toThrow("spend budget");
      ledger.reserve("b", 1, "feature", 15, limits);
      expect(() => ledger.reserve("b", 2, "feature", 0, limits)).toThrow("request budget");
      ledger.finish("b", 7, false);
      expect(ledger.totals("feature")).toEqual({ requests: 2, millis: 87, micros: 30, unresolved: 1 });
    } finally { ledger.close(); }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

it("rejects unpinned models, media, hosted tools, changed endpoints and role capability mismatches", () => {
  const body = { model: openai.model, stream: true, messages: [{ role: "user", content: "synthetic" }] };
  const value = { id: 1, path: "/v1/chat/completions", body };
  expect(validateCall(value, openai, 1).payload).toMatchObject({ max_completion_tokens: openai.outputLimit, store: false });
  expect(() => validateCall({ ...value, path: "http://127.0.0.1:9000" }, openai, 1)).toThrow();
  expect(() => validateCall({ ...value, body: { ...body, model: "different" } }, openai, 1)).toThrow();
  expect(() => validateCall({ ...value, body: { ...body, tools: [{ type: "web_search" }] } }, openai, 1)).toThrow();
  expect(() => validateCall({ ...value, body: { ...body, messages: [
    { role: "user", content: [{ type: "image_url", image_url: { url: "https://example.invalid" } }] },
  ] } }, openai, 1)).toThrow();
  expect(() => validateCall({ ...value, body: { ...body, messages: [
    { role: "user", content: "a".repeat(openai.inputLimit) },
  ] } }, openai, 1)).toThrow();
  expect(modelRoutingSchema.safeParse({
    maxRequests: 1, cloud: [], routes: [{ ...openai, tools: false }],
    roles: { implementer: { alias: "code", routes: ["openai"] } },
  }).success).toBe(false);
  expect(modelRoutingSchema.safeParse({
    maxRequests: 5, cloud: [], routes: [openai, { ...openai, id: "reviewer" }],
    roles: {
      implementer: { alias: "code", routes: ["openai"] },
      reviewer: { alias: "review", routes: ["reviewer"] },
    },
  }).success).toBe(false);
});
