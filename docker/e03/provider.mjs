import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

// The provider cannot dial other services. It only returns scripted model events.
export function fixtureProvider(input) {
  let requests = 0;
  let limited = false;
  let failed = false;
  let usageReports = 0;
  const providerTokens = { input: 0, output: 0 };
  const server = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404).end();
      return;
    }
    if (requests >= input.maxRequests) {
      limited = true;
      response.writeHead(400, { "content-type": "application/json" })
        .end(JSON.stringify({ error: { message: "Fixture request budget exceeded" } }));
      return;
    }
    requests++;
    let body = "";
    try {
      for await (const chunk of request) {
        body += chunk;
        if (body.length > 1_000_000) throw new Error("Fixture request too large");
      }
      const parsed = JSON.parse(body);
      if (parsed.model !== "coder") throw new Error("Unexpected fixture model");
      if (input.fixtureMode === "provider-error") throw new Error("Scripted provider failure");
      if (input.fixtureMode === "stall") return;
      if (input.responseDelayMs) await delay(input.responseDelayMs);
      const tool = (input.architect && !input.probeWrite) || parsed.messages.some((message) => message.role === "tool")
        ? undefined
        : {
            index: 0, id: "call_fixture_write", type: "function",
            function: {
              name: "write",
              arguments: JSON.stringify(input.probeWrite
                ? { path: "blocked.txt", content: "synthetic reviewer canary" }
                : { path: input.target, content: input.replacement }),
            },
          };
      const base = {
        id: "fixture", object: "chat.completion.chunk", created: 1, model: "coder",
      };
      response.writeHead(200, { "content-type": "text/event-stream" });
      const event = (data) => response.write(`data: ${JSON.stringify(data)}\n\n`);
      event({ ...base, choices: [{ index: 0, delta: { role: "assistant" } }] });
      event({
        ...base, choices: [{
          index: 0, delta: tool ? { tool_calls: [tool] }
            : { content: input.architect ? JSON.stringify(input.scriptedDraft) : "Fixture edit complete." },
        }],
      });
      event({ ...base, choices: [{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }] });
      if (input.fixtureMode !== "unknown-usage") {
        usageReports++;
        providerTokens.input += 11;
        providerTokens.output += 7;
        event({ ...base, choices: [], usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } });
      }
      response.end("data: [DONE]\n\n");
    } catch (error) {
      failed = true;
      response.writeHead(400, { "content-type": "application/json" })
        .end(JSON.stringify({ error: { message: error.message } }));
    }
  });
  return { server, stats: () => ({ requests, limited, failed, usageReports, providerTokens }) };
}
