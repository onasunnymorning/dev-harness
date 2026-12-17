import { expect, it } from "vitest";
import { liveOllama, restored, scenario, temporalFixture } from "../e07/fixture.js";

it("uses live Ollama through the same isolated OpenCode workflow and validates the recovered edit", async () => {
  const origin = process.env.DH_OLLAMA_ORIGIN;
  if (!origin) throw new Error("Set DH_OLLAMA_ORIGIN to the cloud-disabled project-local Ollama server");
  const test = await scenario({ routes: [liveOllama], cents: 0 });
  const runtime = await temporalFixture();
  try {
    test.request.context = 'Read src/value.ts, then use the edit tool to replace "value = 1" with "value = 2". Preserve the semicolon and the existing final newline. After the edit, reply Done.';
    test.request.budget.timeoutMs = 60_000;
    test.request.budget.maxRequests = 6;
    const worker = runtime.startWorker({ DH_OLLAMA_ORIGIN: origin }, test.home, "ollama-live");
    const result = await (await runtime.start(test, "ollama-live")).result();
    expect(result.status, JSON.stringify(result) + worker.output()).toBe("succeeded");
    expect(result.route).toEqual({ provider: "ollama", model: liveOllama.model, id: liveOllama.id });
    expect(result.requests).toBeGreaterThanOrEqual(2);
    expect(result.usage).toMatchObject({ kind: "reported", inputTokens: expect.any(Number), outputTokens: expect.any(Number) });
    expect(result.checkpoint).toBeDefined();
    expect(await test.agent({}).recover(result.checkpoint!)).toEqual(restored);
  } finally {
    await runtime.close();
    test.close();
  }
}, 140_000);
