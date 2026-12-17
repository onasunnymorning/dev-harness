import { createServer } from "node:http";
import { join } from "node:path";
import { writeFileSync } from "node:fs";

const port = 12841;
const limit = 192 * 1024;
const providers = {
  openai: { package: "@opencode/ai/providers/openai/chat", path: "/v1/chat/completions" },
  anthropic: { package: "@opencode/ai/providers/anthropic", path: "/v1/messages" },
  ollama: { package: "@opencode/ai/providers/openai-compatible", path: "/v1/chat/completions" },
};

export function modelRelay(input, stdin, frame, privateHome) {
  const route = input.relay;
  const provider = providers[route.provider];
  const config = join(privateHome, "opencode.json");
  writeFileSync(config, JSON.stringify({
    model: `routed/${route.model}`,
    update: "disable",
    agent: { title: { disable: true } },
    providers: {
      routed: {
        name: "Routed model",
        package: provider.package,
        settings: { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: "local-relay" },
        models: { [route.model]: { name: route.model, tool_call: route.tools } },
      },
    },
    permissions: [
      { action: "*", resource: "*", effect: "deny" },
      { action: "read", resource: "src/**", effect: "allow" },
      { action: "glob", resource: "*", effect: "allow" },
      ...input.allowedWrites.map((path) => ({ action: "edit", resource: path, effect: "allow" })),
    ],
  }), { flag: "wx", mode: 0o600 });
  let active = 0;
  let tail = Promise.resolve();
  let sequence = 0;
  let failed = false;
  const server = createServer(async (request, response) => {
    if (active >= 3 || request.method !== "POST" || request.url !== provider.path) {
      response.writeHead(404).end();
      return;
    }
    active++;
    const prior = tail;
    let release;
    tail = new Promise((resolve) => { release = resolve; });
    try {
      await prior;
      const chunks = [];
      let length = 0;
      for await (const chunk of request) {
        length += chunk.length;
        if (length > limit) throw new Error("Request too large");
        chunks.push(chunk);
      }
      const id = ++sequence;
      frame("model", { id, path: provider.path, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
      const next = await stdin.next();
      if (next.done || Buffer.byteLength(next.value) > 512 * 1024) throw new Error("Invalid relay reply");
      const reply = JSON.parse(next.value);
      if (reply.id !== id || ![200, 400].includes(reply.status)
        || !["application/json", "text/event-stream"].includes(reply.contentType) || typeof reply.body !== "string") {
        throw new Error("Invalid relay reply");
      }
      failed ||= reply.status !== 200;
      response.writeHead(reply.status, { "content-type": reply.contentType }).end(reply.body);
    } catch {
      failed = true;
      response.writeHead(400, { "content-type": "application/json" }).end('{"error":{"message":"Model relay rejected the request"}}');
    } finally {
      active--;
      release();
    }
  });
  return {
    config, model: `routed/${route.model}`, server,
    stats: () => ({ requests: sequence, failed, limited: false, usageReports: 0, providerTokens: { input: 0, output: 0 } }),
  };
}
