import { createHash } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { LocalStore } from "@dh/storage";
import type { Binding } from "./contracts.js";

export function operationKey(binding: Binding, name: string): string {
  return createHash("sha256").update(JSON.stringify([
    binding.featureId, binding.revision, binding.planHash, binding.policyHash, name,
  ])).digest("hex");
}

export class OperationBlocked extends Error {}

export async function reconcileWrite<T>(
  home: string, featureId: string, operation: string, intent: unknown, signal: AbortSignal,
  actions: { observe(): Promise<T | undefined>; beforeWrite?(): Promise<void>; write(): Promise<void> },
): Promise<T> {
  const directory = join(realpathSync(home), "delivery-locks");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const lock = new DatabaseSync(join(directory, `${operation}.sqlite`), { timeout: 0 });
  const store = new LocalStore(home);
  const name = `e06-${operation}-intent.json`;
  const bytes = Buffer.from(JSON.stringify(intent) + "\n");
  try {
    lock.exec("BEGIN EXCLUSIVE");
    const recorded = store.getArtifact(featureId, name);
    if (recorded && !recorded.content.equals(bytes)) throw new OperationBlocked("Operation identity already has different input");
    const existing = await actions.observe();
    if (existing !== undefined) return existing;
    if (!recorded) {
      await actions.beforeWrite?.();
      signal.throwIfAborted();
      // A crash after this point is ambiguous, even if the HTTP request was never sent.
      store.putArtifact(featureId, name, bytes);
      try {
        await actions.write();
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof OperationBlocked) throw error;
      }
    }
    for (let read = 0; read < 4; read++) {
      signal.throwIfAborted();
      const found = await actions.observe();
      if (found !== undefined) return found;
      if (read < 3) await delay(100, undefined, { signal });
    }
    throw new OperationBlocked("Remote operation outcome is unresolved; further writes are blocked");
  } finally {
    try { store.close(); } finally { lock.close(); }
  }
}
