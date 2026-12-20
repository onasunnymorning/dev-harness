import { deliveryRetry } from "./contracts.js";

export class TransientDeliveryFailure extends Error {
  override name = "TransientDeliveryFailure";
}

export function transientFailure(error: unknown): TransientDeliveryFailure | undefined {
  if (error instanceof TransientDeliveryFailure) return error;
  // Node's sqlite binding exposes the primary result in the low byte, including
  // for extended codes such as SQLITE_BUSY_SNAPSHOT.
  if (error instanceof Error && "code" in error && error.code === "ERR_SQLITE_ERROR"
    && "errcode" in error && typeof error.errcode === "number" && [5, 6].includes(error.errcode & 0xff)) {
    return new TransientDeliveryFailure("SQLite delivery storage is busy or locked");
  }
  return undefined;
}

export function retryOrBlockReason(error: unknown, stage: "Delivery" | "Merge", attempt: number): string {
  const temporary = transientFailure(error);
  if (!temporary) return error instanceof Error ? error.message : `${stage} failed`;
  if (attempt < deliveryRetry.maximumAttempts) throw temporary;
  return `${stage} stopped after ${attempt} attempts. ${temporary.message}. Check availability and reconcile recorded operations before continuing.`;
}
