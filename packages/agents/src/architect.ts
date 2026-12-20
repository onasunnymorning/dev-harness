import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { DockerFixture } from "./docker.js";
import { workspaceIdentity } from "./opencode.js";
import { FixtureProtocol } from "./protocol.js";

export type ArchitectRequest = { operationId: string; prompt: string; draft: unknown };
export interface PlanningArchitect {
  propose(input: ArchitectRequest): Promise<unknown>;
}

export class OfflineOpenCodeArchitect implements PlanningArchitect {
  constructor(private readonly home: string) {}

  async propose(input: ArchitectRequest): Promise<unknown> {
    const { operationId, prompt, draft } = input;
    return readOnlyOpenCode(this.home, "architect", { operationId, prompt, scriptedResponse: draft }, AbortSignal.timeout(15_000));
  }
}

export async function readOnlyOpenCode(
  home: string, role: "architect" | "reviewer",
  input: { operationId: string; prompt: string; scriptedResponse: unknown }, signal: AbortSignal,
  probeWrite = false,
): Promise<unknown> {
  mkdirSync(join(home, "workspaces"), { recursive: true, mode: 0o700 });
  const key = workspaceIdentity(home, `${role}/${input.operationId}`);
  const lock = new DatabaseSync(join(home, "workspaces", `${key}.sqlite`), { timeout: 0 });
  const docker = new DockerFixture();
  try {
    lock.exec("BEGIN EXCLUSIVE");
    const previous = await docker.find(key);
    if (previous) await docker.remove(key, previous);
    const protocol = new FixtureProtocol();
    let id: string | undefined;
    try {
      signal.throwIfAborted();
      id = await docker.create(key, role);
      const exit = await docker.attach(id, {
        prompt: input.prompt, scriptedDraft: input.scriptedResponse, maxRequests: 6, probeWrite,
      }, signal, (line) => {
        protocol.receive(line, (event) => {
          if (event.kind === "tool") throw new Error("Read-only OpenCode attempted to use a tool");
        });
      });
      if (exit || !protocol.result || protocol.result.code !== 0 || protocol.result.failed
        || protocol.result.limited || protocol.result.files.length || protocol.failed || !protocol.sessionId) {
        throw new Error("Offline OpenCode did not return read-only structured output");
      }
      try { return JSON.parse(protocol.text); }
      catch { throw new Error("Read-only OpenCode returned invalid JSON"); }
    } finally {
      const remaining = id ?? await docker.find(key);
      if (remaining) await docker.remove(key, remaining);
    }
  } finally {
    try { docker.close(); } finally { lock.close(); }
  }
}
