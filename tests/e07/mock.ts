import { once } from "node:events";
import { createServer } from "node:http";
import type { IncomingHttpHeaders, ServerResponse } from "node:http";
import { ollama, replacement } from "./fixture.js";

type Mode = "normal" | "rate-limited" | "invalid-request" | "unauthorized" | "forbidden"
  | "unconfirmed-rejection" | "wrong-rejection-proof" | "disconnect" | "stall" | "stall-once" | "unknown-usage" | "redirect"
  | "long-conversation";
type Body = {
  model: string;
  messages: { role: string; content: unknown }[];
  tools: { name?: string; function?: { name: string } }[];
};
const args = { path: "src/value.ts", content: replacement };
export const modelCanary = "MODEL_DIAGNOSTIC_CANARY";
const completion = `Fixture edit complete. GITHUB_TOKEN=${modelCanary}`;

function chat(response: ServerResponse, body: Body, mode: Mode) {
  const results = body.messages.filter(({ role }) => role === "tool").length;
  // Each of six large writes stays in the conversation, so every later request repeats it.
  const long = mode === "long-conversation";
  const tool = results < (long ? 7 : 1);
  const content = long && results < 6 ? `// ${String(results).repeat(18_000)}\n` : replacement;
  const base = { id: "mock", object: "chat.completion.chunk", created: 1, model: body.model };
  const event = (data: unknown) => response.write(`data: ${JSON.stringify(data)}\n\n`);
  event({ ...base, choices: [{ index: 0, delta: { role: "assistant" } }] });
  event({ ...base, choices: [{ index: 0, delta: tool ? { tool_calls: [{
    index: 0, id: "mock_write", type: "function", function: { name: "write", arguments: JSON.stringify({ ...args, content }) },
  }] } : { content: completion } }] });
  event({ ...base, choices: [{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }] });
  if (mode !== "unknown-usage") {
    event({ ...base, choices: [], usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } });
  }
  response.end("data: [DONE]\n\n");
}

function messages(response: ServerResponse, body: Body) {
  const tool = !body.messages.some(({ content }) => Array.isArray(content)
    && content.some((part: { type?: string }) => part.type === "tool_result"));
  const event = (type: string, data: Record<string, unknown> = {}) => {
    response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  };
  event("message_start", { message: {
    id: "msg_mock", type: "message", role: "assistant", model: body.model, content: [],
    stop_reason: null, stop_sequence: null, usage: { input_tokens: 11, output_tokens: 0 },
  } });
  event("content_block_start", { index: 0, content_block: tool
    ? { type: "tool_use", id: "toolu_mock", name: "write", input: {} } : { type: "text", text: "" } });
  event("content_block_delta", { index: 0, delta: tool
    ? { type: "input_json_delta", partial_json: JSON.stringify(args) } : { type: "text_delta", text: completion } });
  event("content_block_stop", { index: 0 });
  event("message_delta", { delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 7 } });
  event("message_stop");
  response.end();
}

export async function mock(provider: "openai" | "anthropic" | "ollama", mode: Mode = "normal", redirect?: string) {
  const probes: string[] = [];
  const runtime = { context: 65_536, loaded: true };
  const key = `mock-${provider}-host-only`;
  const calls: { headers: IncomingHttpHeaders; body: Body; raw: string; path: string | undefined }[] = [];
  const server = createServer(async (request, response) => {
    let raw = "";
    try {
      for await (const chunk of request) raw += String(chunk);
      if (provider === "ollama" && request.url?.startsWith("/api/")) {
        probes.push(request.url);
        if (request.url === "/api/generate") runtime.loaded = true;
        const model = { name: ollama.model, digest: ollama.digest };
        const replies: Record<string, unknown> = {
          "/api/status": { cloud: { disabled: true } }, "/api/tags": { models: [model] },
          "/api/show": { capabilities: ["completion", "tools"], model_info: { "fixture.context_length": 262_144 } },
          "/api/ps": { models: runtime.loaded ? [{ ...model, context_length: runtime.context }] : [] },
          "/api/generate": { done: true },
        };
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(replies[request.url]));
        return;
      }
      const body = JSON.parse(raw) as Body;
      calls.push({ headers: request.headers, body, raw, path: request.url });
      if (mode === "rate-limited" || mode === "invalid-request" || mode === "unauthorized"
        || mode === "forbidden" || mode === "wrong-rejection-proof") {
        const status = mode === "rate-limited" ? 429 : mode === "unauthorized" ? 401 : mode === "forbidden" ? 403 : 400;
        response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({
          outcome: "non-billable-rejection",
          callId: mode === "wrong-rejection-proof" ? "f".repeat(64) : request.headers["x-dh-mock-call-id"],
        }));
        return;
      }
      if (mode === "unconfirmed-rejection") {
        response.writeHead(400, { "content-type": "application/json" }).end('{"error":"Request failed"}');
        return;
      }
      if (mode === "redirect") {
        response.writeHead(307, { location: redirect ?? "/intercepted" }).end();
        return;
      }
      if (mode === "disconnect") {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end('data: {"incomplete":true}\n\n');
        return;
      }
      if (mode === "stall" || (mode === "stall-once" && calls.length === 1)) return;
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (provider === "anthropic") messages(response, body);
      else chat(response, body, mode);
    } catch {
      response.writeHead(500).end();
    }
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Mock provider requires TCP");
  const origin = `http://127.0.0.1:${address.port}`;
  return {
    calls, probes, server: runtime, endpoint: { origin, mockKey: key },
    env: provider === "ollama" ? { DH_OLLAMA_ORIGIN: origin } : { [`DH_${provider.toUpperCase()}_MOCK_ORIGIN`]: origin, [`DH_${provider.toUpperCase()}_MOCK_KEY`]: key },
    async close() {
      const done = once(server, "close");
      server.closeAllConnections();
      server.close();
      await done;
    },
  };
}
