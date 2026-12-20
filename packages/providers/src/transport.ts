import { request as httpRequest } from "node:http";
import { z } from "zod";
import type { ModelRoute } from "@dh/planning";
import { ModelBudgetError } from "./ledger.js";
import type { RejectionProof, Tokens } from "./ledger.js";

const maxReply = 192 * 1024;
const jsonObject = z.record(z.string(), z.json());
const toolName = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const toolId = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const text = z.strictObject({ type: z.literal("text"), text: z.string() });
const ephemeral = z.strictObject({ type: z.literal("ephemeral"), ttl: z.enum(["5m", "1h"]).optional() }).optional();
const anthropicText = text.extend({ cache_control: ephemeral }).transform(({ cache_control: _cache, ...part }) => part);
const openAiTool = z.strictObject({
  type: z.literal("function"),
  function: z.strictObject({ name: toolName, description: z.string().optional(), parameters: jsonObject, strict: z.boolean().nullable().optional() }),
});
const openAiMessage = z.strictObject({
  role: z.enum(["system", "developer", "user", "assistant", "tool"]),
  content: z.union([z.string(), z.array(text), z.null()]).optional(),
  tool_call_id: toolId.optional(),
  tool_calls: z.array(z.strictObject({
    id: toolId, type: z.literal("function"),
    function: z.strictObject({ name: toolName, arguments: z.string() }),
  })).max(32).optional(),
  name: toolName.optional(),
});
const anthropicTool = z.strictObject({
  name: toolName, description: z.string().optional(), input_schema: jsonObject, cache_control: ephemeral,
}).transform(({ cache_control: _cache, ...tool }) => tool);
const anthropicMessage = z.strictObject({
  role: z.enum(["user", "assistant"]),
  content: z.union([z.string(), z.array(z.union([
    anthropicText,
    z.strictObject({ type: z.literal("tool_use"), id: toolId, name: toolName, input: jsonObject, cache_control: ephemeral })
      .transform(({ cache_control: _cache, ...part }) => part),
    z.strictObject({
      type: z.literal("tool_result"), tool_use_id: toolId,
      content: z.union([z.string(), z.array(anthropicText)]), is_error: z.boolean().optional(), cache_control: ephemeral,
    }).transform(({ cache_control: _cache, ...part }) => part),
  ])).max(96)]),
});
const openAi = z.strictObject({
  model: z.string(), stream: z.literal(true),
  messages: z.array(openAiMessage).min(1).max(64), tools: z.array(openAiTool).max(40).optional(),
  tool_choice: z.enum(["auto", "none", "required"]).optional(),
  stream_options: z.strictObject({ include_usage: z.boolean() }).optional(),
  max_tokens: z.int().positive().optional(), max_completion_tokens: z.int().positive().optional(),
  temperature: z.number().min(0).max(2).optional(), parallel_tool_calls: z.boolean().optional(),
  prompt_cache_key: z.string().max(120).optional(),
});
const anthropic = z.strictObject({
  model: z.string(), stream: z.literal(true), max_tokens: z.int().positive().optional(),
  system: z.union([z.string(), z.array(anthropicText)]).optional(),
  messages: z.array(anthropicMessage).min(1).max(64), tools: z.array(anthropicTool).max(40).optional(),
  tool_choice: z.strictObject({ type: z.enum(["auto", "none", "any"]), disable_parallel_tool_use: z.boolean().optional() }).optional(),
  temperature: z.number().min(0).max(1).optional(),
});
const call = z.strictObject({ id: z.int().positive(), path: z.string(), body: z.unknown() });

export type Endpoint = { origin: string; mockKey?: string };
export type Endpoints = Partial<Record<ModelRoute["provider"], Endpoint>>;
type Reply = { status: number; contentType: string; body: string };
type ModelResponse = { kind: "reply"; reply: Reply } | { kind: "rejected"; proof: RejectionProof };

class RequestNotSent extends Error {
  constructor(readonly proof: { kind: "connection-refused" } | { kind: "cancelled-before-dispatch" }) {
    super("Model transport did not establish a connection");
  }
}

function loopback(origin: string): URL {
  if (!/^http:\/\/127\.0\.0\.1:[0-9]{1,5}$/.test(origin)) throw new Error("Model endpoint must be explicit HTTP loopback");
  const url = new URL(origin);
  if (!url.port || Number(url.port) < 1024) throw new Error("Model endpoint must use a non-privileged port");
  return url;
}

async function send(
  endpoint: Endpoint, path: string, method: "GET" | "POST", signal: AbortSignal,
  body?: string, headers: Record<string, string> = {},
): Promise<Reply> {
  const url = loopback(endpoint.origin);
  if (signal.aborted) throw new RequestNotSent({ kind: "cancelled-before-dispatch" });
  return new Promise((resolve, reject) => {
    let connecting = false;
    const request = httpRequest(url, {
      path, method, signal, agent: false,
      headers: { ...headers, ...(body && { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) }) },
    }, (response) => {
      connecting = false;
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("error", reject);
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxReply) response.destroy(new Error("Model response exceeded its byte limit"));
        else chunks.push(chunk);
      });
      response.on("end", () => resolve({
        status: response.statusCode ?? 0,
        contentType: response.headers["content-type"]?.split(";")[0] ?? "",
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    request.once("socket", (socket) => {
      connecting = socket.connecting;
      socket.once("connect", () => { connecting = false; });
    });
    request.on("error", (error: NodeJS.ErrnoException) => {
      // An explicitly refused fresh loopback TCP connection cannot have transmitted this request.
      reject(connecting && error.code === "ECONNREFUSED" ? new RequestNotSent({ kind: "connection-refused" }) : error);
    });
    request.end(body);
  });
}

export function checkEndpoint(endpoint: Endpoint, route: ModelRoute): void {
  loopback(endpoint.origin);
  if (route.provider !== "ollama" && !/^mock-[a-zA-Z0-9_-]{1,120}$/.test(endpoint.mockKey ?? "")) {
    throw new Error("Cloud mock transport requires a synthetic mock credential");
  }
}

export async function verifyOllama(endpoint: Endpoint, route: Extract<ModelRoute, { provider: "ollama" }>, signal: AbortSignal) {
  const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(3_000)]);
  const status = await send(endpoint, "/api/status", "GET", probeSignal);
  const settings = z.object({ cloud: z.object({ disabled: z.literal(true) }) });
  if (status.status !== 200 || !settings.safeParse(JSON.parse(status.body)).success) {
    throw new Error("Ollama cloud features must be disabled");
  }
  const tags = await send(endpoint, "/api/tags", "GET", probeSignal);
  if (tags.status !== 200) throw new Error("Ollama model inventory unavailable");
  const remote = { remote_model: z.string().optional(), remote_host: z.string().optional() };
  const listed = z.object({ models: z.array(z.object({ name: z.string(), digest: z.string(), ...remote })) }).parse(JSON.parse(tags.body));
  if (!listed.models.some((model) => model.name === route.model && model.digest === route.digest
    && !model.remote_model && !model.remote_host)) {
    throw new Error("Ollama model digest does not match the approved route");
  }
  const reply = await send(endpoint, "/api/show", "POST", probeSignal, JSON.stringify({ model: route.model }));
  if (reply.status !== 200) throw new Error("Ollama model inspection unavailable");
  const info = z.object({ capabilities: z.array(z.string()), model_info: jsonObject.optional() }).parse(JSON.parse(reply.body));
  const contexts = Object.entries(info.model_info ?? {}).filter(([name]) => name.endsWith(".context_length")).map(([, n]) => n);
  if (!info.capabilities.includes("completion") || (route.tools && !info.capabilities.includes("tools"))
    || !contexts.some((length) => typeof length === "number" && length >= route.inputLimit + route.outputLimit)) {
    throw new Error("Ollama model lacks the approved tool or context capability");
  }
  // The model's maximum says nothing about the context the server allocated. Ollama drops the start of longer prompts.
  const running = async () => {
    const reply = await send(endpoint, "/api/ps", "GET", AbortSignal.any([signal, AbortSignal.timeout(3_000)]));
    if (reply.status !== 200) throw new Error("Ollama running model inventory unavailable");
    return z.object({ models: z.array(z.object({ name: z.string(), digest: z.string(), context_length: z.int().optional() })) })
      .parse(JSON.parse(reply.body)).models.find(({ name, digest }) => name === route.model && digest === route.digest);
  };
  let loaded = await running();
  if (!loaded) {
    // A request without a prompt loads the model and generates nothing. The attempt timeout bounds it.
    const load = await send(endpoint, "/api/generate", "POST", signal, JSON.stringify({ model: route.model, stream: false }));
    if (load.status !== 200) throw new Error("Ollama could not load the approved model");
    loaded = await running();
  }
  const required = route.inputLimit + route.outputLimit;
  if (!loaded?.context_length || loaded.context_length < required) {
    throw new ModelBudgetError(`Ollama runs the approved model with a context of ${loaded?.context_length ?? "unknown"} tokens. `
      + `The route needs ${required}. Raise OLLAMA_CONTEXT_LENGTH or lower the approved limits`);
  }
}

export function validateCall(value: unknown, route: ModelRoute, expected: number) {
  const { id, path, body } = call.parse(value);
  const claude = route.provider === "anthropic";
  if (id !== expected || path !== (claude ? "/v1/messages" : "/v1/chat/completions")) throw new Error("Unexpected model request");
  const parsed = (claude ? anthropic : openAi).parse(body);
  if (parsed.model !== route.model) throw new Error("Model does not match the approved route");
  const { messages, tools } = parsed;
  if (tools?.length && !route.tools) throw new Error("Tools disabled for the approved model");
  const bytes = Buffer.byteLength(JSON.stringify(parsed));
  // One token per byte plus a protocol/template allowance. Avoid optimistic estimates.
  if (bytes + 1024 + messages.length * 64 + (tools?.length ?? 0) * 32 > route.inputLimit) {
    throw new Error("Request exceeds the approved model context bound");
  }
  if (claude) return { id, path, payload: { ...parsed, max_tokens: route.outputLimit } };
  const { max_tokens: _tokens, max_completion_tokens: _completion, prompt_cache_key: _cache, ...chat } = openAi.parse(body);
  const capped = route.provider === "openai"
    ? { max_completion_tokens: route.outputLimit, store: false }
    : { max_tokens: route.outputLimit, temperature: 0, reasoning_effort: "none" };
  return { id, path, payload: { ...chat, ...capped, stream_options: { include_usage: true } } };
}

const mockRejection = z.strictObject({ outcome: z.literal("non-billable-rejection"), callId: z.string().regex(/^[a-f0-9]{64}$/) });

export async function modelResponse(endpoint: Endpoint, route: ModelRoute, path: string, payload: unknown, signal: AbortSignal, callId: string): Promise<ModelResponse> {
  const headers: Record<string, string> = {};
  if (route.provider === "openai") headers.authorization = `Bearer ${endpoint.mockKey}`;
  if (route.provider === "anthropic") {
    headers["x-api-key"] = endpoint.mockKey ?? "";
    headers["anthropic-version"] = "2023-06-01";
  }
  if (route.provider !== "ollama") headers["x-dh-mock-call-id"] = callId;
  try {
    const reply = await send(endpoint, path, "POST", signal, JSON.stringify(payload), headers);
    const { status } = reply;
    // Only the loopback cloud mock has this explicit no-charge response contract.
    if (route.provider !== "ollama" && reply.contentType === "application/json"
      && (status === 400 || status === 401 || status === 403 || status === 429)) {
      const rejection = mockRejection.safeParse(JSON.parse(reply.body));
      if (rejection.success && rejection.data.callId === callId) {
        return { kind: "rejected", proof: { kind: "provider-rejection", status, callId } };
      }
    }
    return { kind: "reply", reply };
  } catch (error) {
    if (error instanceof RequestNotSent) return { kind: "rejected", proof: error.proof };
    throw error;
  }
}

const count = z.int().nonnegative().max(10_000_000);
const chatUsage = z.object({ prompt_tokens: count, completion_tokens: count });
const inputUsage = z.object({
  input_tokens: count, cache_creation_input_tokens: count.default(0), cache_read_input_tokens: count.default(0),
});
const outputUsage = z.object({ output_tokens: count });

export function usageFromStream(body: string, route: ModelRoute): Tokens | undefined {
  let input: number | undefined;
  let output: number | undefined;
  let ended = false;
  for (const line of body.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (ended || payload === "") throw new Error("Malformed provider stream");
    if (payload === "[DONE]" && route.provider !== "anthropic") {
      ended = true;
      continue;
    }
    const event = z.object({ type: z.string().optional(), usage: z.unknown().optional(), message: z.unknown().optional() })
      .parse(JSON.parse(payload));
    if (route.provider === "anthropic") {
      if (event.type === "message_start") {
        const message = z.object({ usage: inputUsage.optional() }).parse(event.message);
        const usage = message.usage;
        if (usage) input = usage.input_tokens + usage.cache_creation_input_tokens + usage.cache_read_input_tokens;
      }
      if (event.type === "message_delta" && event.usage != null) output = outputUsage.parse(event.usage).output_tokens;
      if (event.type === "message_stop") ended = true;
    } else if (event.usage != null) {
      const usage = chatUsage.parse(event.usage);
      input = usage.prompt_tokens;
      output = usage.completion_tokens;
    }
  }
  if (!ended) throw new Error("Model stream ended without a terminal marker");
  return input === undefined || output === undefined ? undefined : { input, output };
}
