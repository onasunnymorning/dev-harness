import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

export type Limits = { requests: number; millis: number; micros: number };
export type Tokens = { input: number; output: number };
export type RejectionProof =
  | { kind: "connection-refused" }
  | { kind: "cancelled-before-dispatch" }
  | { kind: "provider-rejection"; status: 400 | 401 | 403 | 429; callId: string };
export type Resolution = { kind: "rejected"; proof: RejectionProof } | { kind: "completed"; tokens?: Tokens; micros: number };

export class ModelBudgetError extends Error {}

export function lockOperation(home: string, id: string): DatabaseSync {
  const folder = join(home, "workspaces");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const lock = new DatabaseSync(join(folder, `model-${id}.sqlite`), { timeout: 0 });
  try {
    lock.exec("BEGIN EXCLUSIVE");
    return lock;
  } catch (error) {
    lock.close();
    if ((error as { errcode?: number }).errcode === 5) throw new Error("Model operation already has a live owner");
    throw error;
  }
}

export class ModelLedger {
  private readonly db: DatabaseSync;

  constructor(home: string) {
    const folder = join(home, "data");
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(folder, "model-operations.sqlite"), { timeout: 5_000 });
    this.db.exec(`
      PRAGMA synchronous = FULL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS model_attempts (
        id TEXT PRIMARY KEY, feature TEXT NOT NULL, millis INTEGER NOT NULL,
        state TEXT NOT NULL DEFAULT 'reserved'
      ) STRICT;
      CREATE INDEX IF NOT EXISTS attempt_feature ON model_attempts(feature);
      CREATE TABLE IF NOT EXISTS model_calls (
        attempt TEXT NOT NULL REFERENCES model_attempts(id), ordinal INTEGER NOT NULL,
        micros INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'reserved',
        input_tokens INTEGER, output_tokens INTEGER, PRIMARY KEY (attempt, ordinal)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS model_call_rejections (
        attempt TEXT NOT NULL, ordinal INTEGER NOT NULL, proof TEXT NOT NULL,
        PRIMARY KEY (attempt, ordinal),
        FOREIGN KEY (attempt, ordinal) REFERENCES model_calls(attempt, ordinal)
      ) STRICT;
    `);
  }

  close(): void { this.db.close(); }

  private atomic<T>(body: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = body();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * An attempt that lost its worker can start again only if none of its calls cost or reserved money.
   * Its earlier calls and time stay charged. `calls` and `millis` report what was already recorded.
   */
  begin(id: string, feature: string, millis: number, limits: Limits): "fallback" | { calls: number; millis: number } {
    return this.atomic(() => {
      const prior = this.db.prepare(`
        SELECT state, millis, (SELECT COUNT(*) FROM model_calls WHERE attempt = id) AS calls,
          EXISTS (SELECT 1 FROM model_calls WHERE attempt = id AND micros > 0) AS paid
        FROM model_attempts WHERE id = ?
      `).get(id) as { state: string; millis: number; calls: number; paid: number } | undefined;
      if (prior?.state === "fallback") return "fallback";
      if (prior && (prior.paid || !["reserved", "interrupted"].includes(prior.state))) {
        throw new ModelBudgetError("Model attempt already recorded. Review its evidence before retrying.");
      }
      const spent = this.totals(feature).millis;
      if (spent + millis > limits.millis) throw new ModelBudgetError("Feature model time budget exhausted");
      if (prior) {
        this.db.prepare("UPDATE model_attempts SET millis = millis + ?, state = 'reserved' WHERE id = ?").run(millis, id);
        return { calls: prior.calls, millis: prior.millis };
      }
      this.db.prepare("INSERT INTO model_attempts (id, feature, millis) VALUES (?, ?, ?)").run(id, feature, millis);
      return { calls: 0, millis: 0 };
    });
  }

  finish(id: string, millis: number, outcome: "finished" | "fallback" | "interrupted"): void {
    this.db.prepare(`
      UPDATE model_attempts SET millis = MIN(millis, ?), state = ?
      WHERE id = ? AND state = 'reserved'
    `).run(millis, outcome, id);
  }

  reserve(id: string, ordinal: number, feature: string, micros: number, limits: Limits): void {
    this.atomic(() => {
      if (!this.db.prepare("SELECT 1 FROM model_attempts WHERE id = ? AND feature = ? AND state = 'reserved'").get(id, feature)) {
        throw new ModelBudgetError("No active model attempt");
      }
      if (this.db.prepare("SELECT 1 FROM model_calls WHERE attempt = ? AND ordinal = ?").get(id, ordinal)) {
        throw new ModelBudgetError("Model call already reserved");
      }
      const totals = this.totals(feature);
      if (totals.requests >= limits.requests) throw new ModelBudgetError("Feature model request budget exhausted");
      if (totals.unresolved && micros > 0) throw new ModelBudgetError("A paid model call requires reconciliation");
      if (totals.micros + micros > limits.micros) throw new ModelBudgetError("Feature model spend budget exhausted");
      this.db.prepare("INSERT INTO model_calls (attempt, ordinal, micros) VALUES (?, ?, ?)").run(id, ordinal, micros);
    });
  }

  settle(id: string, ordinal: number, resolution: Resolution): void {
    this.atomic(() => {
      if (resolution.kind === "rejected") {
        const recorded = this.db.prepare(`
          SELECT proof FROM model_call_rejections WHERE attempt = ? AND ordinal = ?
        `).get(id, ordinal);
        if (recorded) {
          if (recorded.proof === JSON.stringify(resolution.proof)) return;
          throw new ModelBudgetError("Model rejection already has different evidence");
        }
      }
      const tokens = resolution.kind === "completed" ? resolution.tokens : undefined;
      const cost = resolution.kind === "completed" ? resolution.micros : 0;
      const changed = this.db.prepare(`
        UPDATE model_calls SET state = ?, micros = ?, input_tokens = ?, output_tokens = ?
        WHERE attempt = ? AND ordinal = ? AND state = 'reserved' AND micros >= ?
      `).run(resolution.kind, cost, tokens?.input ?? null, tokens?.output ?? null, id, ordinal, cost);
      if (!changed.changes) throw new ModelBudgetError("Model response exceeds its reservation or is already settled");
      if (resolution.kind === "rejected") {
        this.db.prepare("INSERT INTO model_call_rejections (attempt, ordinal, proof) VALUES (?, ?, ?)")
          .run(id, ordinal, JSON.stringify(resolution.proof));
      }
    });
  }

  rejections(feature: string): { attempt: string; ordinal: number; proof: RejectionProof }[] {
    return this.db.prepare(`
      SELECT r.attempt, r.ordinal, r.proof FROM model_call_rejections r
      JOIN model_attempts a ON a.id = r.attempt WHERE a.feature = ? ORDER BY r.attempt, r.ordinal
    `).all(feature).map((row) => ({
      attempt: row.attempt as string, ordinal: row.ordinal as number,
      proof: JSON.parse(row.proof as string) as RejectionProof,
    }));
  }

  totals(feature: string): Limits & { unresolved: number } {
    const row = this.db.prepare(`
      SELECT COUNT(*) AS requests, COALESCE(SUM(micros), 0) AS micros,
        COALESCE(SUM(model_calls.state = 'reserved' AND micros > 0), 0) AS unresolved,
        (SELECT COALESCE(SUM(millis), 0) FROM model_attempts WHERE feature = ?) AS millis
      FROM model_calls JOIN model_attempts ON model_calls.attempt = model_attempts.id
      WHERE feature = ?
    `).get(feature, feature);
    return row as unknown as Limits & { unresolved: number };
  }

  accounting(feature: string) {
    return this.db.prepare(`
      SELECT COUNT(*) AS requests,
        (SELECT COALESCE(SUM(millis), 0) FROM model_attempts WHERE feature = ?) AS modelMillis,
        COALESCE(SUM(CASE WHEN output_tokens IS NOT NULL THEN micros ELSE 0 END), 0) AS estimatedMicros,
        COALESCE(SUM(CASE WHEN output_tokens IS NULL THEN micros ELSE 0 END), 0) AS reservedMicros,
        COALESCE(SUM(input_tokens), 0) AS inputTokens, COALESCE(SUM(output_tokens), 0) AS outputTokens,
        COALESCE(SUM(model_calls.state <> 'rejected' AND output_tokens IS NULL), 0) AS unknownUsage,
        COALESCE(SUM(model_calls.state = 'reserved' AND micros > 0), 0) AS unresolved
      FROM model_calls JOIN model_attempts ON model_calls.attempt = model_attempts.id
      WHERE feature = ?
    `).get(feature, feature) as {
      requests: number; modelMillis: number; estimatedMicros: number; reservedMicros: number;
      inputTokens: number; outputTokens: number; unknownUsage: number; unresolved: number;
    };
  }
}
