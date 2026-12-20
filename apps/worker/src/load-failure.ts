import { ApplicationFailure } from "@temporalio/activity";

/**
 * SQLite, file system and subprocess errors carry a string code and can clear on their own.
 * Anything else means the approved input itself is unusable, so another attempt cannot help.
 */
export function loadFailure(error: unknown, fallback: string): unknown {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if ("code" in cause && typeof cause.code === "string") return error;
  }
  return ApplicationFailure.nonRetryable(error instanceof Error ? error.message : fallback);
}
