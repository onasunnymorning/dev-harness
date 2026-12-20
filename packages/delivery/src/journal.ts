import { createHash } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { LocalStore } from "@dh/storage";
import { z } from "zod";
import { digest } from "./contracts.js";
import type { ArtifactRef, Binding, MergeRetry } from "./contracts.js";

export function operationKey(binding: Binding, name: string): string {
  return createHash("sha256").update(JSON.stringify([
    binding.featureId, binding.revision, binding.planHash, binding.policyHash, name,
  ])).digest("hex");
}

export class OperationBlocked extends Error {}

// A synchronous wait for the default five seconds would miss the three-second
// heartbeat. Let Temporal own the longer waits between attempts.
export function deliveryStore(home: string): LocalStore {
  return new LocalStore(home, { busyTimeoutMs: 250 });
}

type WriteAttempt = 1 | 2;
type WriteRejection = { status: 403 | 409 };
const rejectionSchema = z.strictObject({
  operation: digest, attempt: z.union([z.literal(1), z.literal(2)]), intentSha256: digest,
  status: z.union([z.literal(403), z.literal(409)]),
});

export class WriteRejected extends OperationBlocked {
  constructor(readonly attempt: WriteAttempt, readonly evidence: ArtifactRef, status: WriteRejection["status"]) {
    super(`Simulated merge rejected a concurrent ref or policy change (${status})${attempt === 2 ? ". Retry allowance exhausted" : ""}`);
  }
}

/** Whether a write may have reached the remote: its last recorded intent has no confirmed rejection. */
export function writeSubmitted(home: string, featureId: string, operation: string): boolean {
  const store = deliveryStore(home);
  const recorded = (name: string) => store.getArtifact(featureId, `e06-${operation}-${name}.json`) !== undefined;
  try {
    const attempt = recorded("retry-intent") ? 2 : recorded("intent") ? 1 : undefined;
    return attempt !== undefined && !recorded(`rejection-${attempt}`);
  } finally { store.close(); }
}

export async function reconcileWrite<T>(
  home: string, featureId: string, operation: string, intent: unknown, signal: AbortSignal,
  actions: {
    observe(): Promise<T | undefined>;
    beforeWrite?(): Promise<void>;
    write(attempt: WriteAttempt): Promise<void | WriteRejection>;
    blockOnReversion?: string;
  },
  retry?: MergeRetry,
): Promise<T> {
  const directory = join(realpathSync(home), "delivery-locks");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const lock = new DatabaseSync(join(directory, `${operation}.sqlite`), { timeout: 0 });
  let store: LocalStore;
  try { store = deliveryStore(home); } catch (error) { lock.close(); throw error; }
  const prefix = `e06-${operation}`;
  const name = `${prefix}-intent.json`;
  const bytes = Buffer.from(JSON.stringify(intent) + "\n");
  function rejection(attempt: WriteAttempt, intentSha256: string) {
    const item = store.getArtifact(featureId, `${prefix}-rejection-${attempt}.json`);
    if (!item) return undefined;
    const record = rejectionSchema.parse(JSON.parse(item.content.toString()));
    if (record.operation !== operation || record.attempt !== attempt || record.intentSha256 !== intentSha256) {
      throw new OperationBlocked("Rejection does not match its write intent");
    }
    return new WriteRejected(attempt, { artifact: item.artifact.name, sha256: item.artifact.sha256 }, record.status);
  }

  try {
    lock.exec("BEGIN EXCLUSIVE");
    const recorded = store.getArtifact(featureId, name);
    if (recorded && !recorded.content.equals(bytes)) throw new OperationBlocked("Operation identity already has different input");
    // A reversible state may already be present on the first read, without a local write intent.
    const observedName = `${prefix}-observed.json`;
    const prior = actions.blockOnReversion && store.getArtifact(featureId, observedName);
    if (prior && !prior.content.equals(bytes)) throw new OperationBlocked("Observed operation has different input");
    async function observe() {
      const result = await actions.observe();
      if (result === undefined && prior && actions.blockOnReversion) throw new OperationBlocked(actions.blockOnReversion);
      if (result !== undefined && actions.blockOnReversion && !prior) store.putArtifact(featureId, observedName, bytes);
      return result;
    }
    const existing = await observe();
    if (existing !== undefined) return existing;
    const retryName = `${prefix}-retry-intent.json`;
    const retryBytes = recorded && retry
      ? Buffer.from(JSON.stringify({ intentSha256: recorded.artifact.sha256, retry }) + "\n") : undefined;
    const second = store.getArtifact(featureId, retryName);
    if (second && retryBytes && !second.content.equals(retryBytes)) {
      throw new OperationBlocked("The merge retry has a different authorization");
    }
    if (second) {
      const rejected = rejection(2, second.artifact.sha256);
      if (rejected) throw rejected;
    }
    const first = recorded && rejection(1, recorded.artifact.sha256);
    if (!second && first && !retry) throw first;
    if (retry && (!first || first.evidence.artifact !== retry.rejection.artifact || first.evidence.sha256 !== retry.rejection.sha256)) {
      throw new OperationBlocked("The merge retry requires a confirmed rejection for the first attempt");
    }
    if (!recorded || (!second && retryBytes)) {
      const attempt = retryBytes ? 2 : 1;
      await actions.beforeWrite?.();
      signal.throwIfAborted();
      // A crash after this point is ambiguous, even if the HTTP request was never sent.
      const dispatch = store.putArtifact(featureId, attempt === 1 ? name : retryName, retryBytes ?? bytes);
      let rejected: void | WriteRejection;
      try {
        rejected = await actions.write(attempt);
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof OperationBlocked) throw error;
        // The write may have succeeded. Only observation can establish its outcome.
        rejected = undefined;
      }
      if (rejected) {
        const receipt = store.putArtifact(featureId, `${prefix}-rejection-${attempt}.json`, Buffer.from(JSON.stringify({
          operation, attempt, intentSha256: dispatch.sha256, status: rejected.status,
        }) + "\n"));
        throw new WriteRejected(attempt, { artifact: receipt.name, sha256: receipt.sha256 }, rejected.status);
      }
    }
    for (let read = 0; read < 4; read++) {
      signal.throwIfAborted();
      const found = await observe();
      if (found !== undefined) return found;
      if (read < 3) await delay(100, undefined, { signal });
    }
    throw new OperationBlocked("Remote operation outcome is unresolved; further writes are blocked");
  } finally {
    try { store.close(); } finally { lock.close(); }
  }
}
