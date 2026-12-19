import { featureIdSchema, featureSchema } from "@dh/contracts";
import type { Approval, Feature } from "@dh/contracts";
import { createHash } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export class CurrentPlanApprovalError extends Error {}

type Artifact = {
  featureId: string;
  name: string;
  sha256: string;
  size: number;
};

type Repository = {
  id: string;
  path: string;
  registeredAt: string;
};
export type PublishedPlan = { revision: number; planHash: string; policyHash: string };
export type PlanApproval = Extract<Approval, { kind: "plan" }>;

const artifactName = /^[a-z0-9][a-z0-9._-]{0,127}$/;

function hash(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

function validateArtifactKey(featureId: string, name: string): void {
  featureIdSchema.parse(featureId);
  if (!artifactName.test(name)) throw new Error("Invalid artifact name");
}

export function harnessHome(): string {
  const path = process.env.DH_HOME || join(homedir(), ".developer-harness");
  if (!isAbsolute(path)) throw new Error("DH_HOME must be an absolute path");
  return path;
}

function syncDirectory(path: string): void {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

// Link an already written file into place without replacing an existing blob.
function publishBlob(directory: string, sha256: string, content: Buffer): void {
  const destination = join(directory, sha256);
  const temporaryDirectory = mkdtempSync(join(directory, ".write-"));
  try {
    const temporary = join(temporaryDirectory, "blob");
    writeFileSync(temporary, content, { mode: 0o600, flush: true });
    try {
      linkSync(temporary, destination);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (hash(readFileSync(destination)) !== sha256) {
        throw new Error(`Artifact blob ${sha256} failed its integrity check`);
      }
    }
    syncDirectory(directory);
  } finally {
    rmSync(temporaryDirectory, { force: true, recursive: true });
  }
}

export class LocalStore {
  private readonly db: DatabaseSync;
  private readonly blobs: string;

  constructor(homePath = harnessHome(), options: { busyTimeoutMs?: number } = {}) {
    if (!isAbsolute(homePath)) throw new Error("Storage path must be absolute");
    const data = join(homePath, "data");
    this.blobs = join(homePath, "artifacts", "blobs");
    mkdirSync(data, { recursive: true, mode: 0o700 });
    mkdirSync(this.blobs, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(data, "metadata.sqlite"), { timeout: options.busyTimeoutMs ?? 5_000 });
    try {
      this.initialize();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private initialize(): void {
    const readVersion = () => this.db.prepare("PRAGMA user_version").get()?.user_version;
    if (readVersion() === 2) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = readVersion();
      if (current === 0) {
        this.db.exec(`
          CREATE TABLE repositories (
            id TEXT PRIMARY KEY NOT NULL,
            path TEXT NOT NULL UNIQUE,
            registered_at TEXT NOT NULL
          ) STRICT;
          CREATE TABLE artifacts (
            feature_id TEXT NOT NULL,
            name TEXT NOT NULL,
            sha256 TEXT NOT NULL,
            size INTEGER NOT NULL CHECK (size >= 0),
            PRIMARY KEY (feature_id, name)
          ) STRICT;
          PRAGMA user_version = 1;
        `);
      } else if (current !== 1 && current !== 2) {
        throw new Error(`Unsupported metadata schema version: ${current}`);
      }
      if (current === 0 || current === 1) {
        this.db.exec(`
          CREATE TABLE planning_features (
            sequence INTEGER PRIMARY KEY,
            id TEXT NOT NULL UNIQUE,
            creation_key TEXT NOT NULL UNIQUE,
            input_hash TEXT NOT NULL,
            record TEXT NOT NULL
          ) STRICT;
          CREATE TABLE planning_revisions (
            feature_id TEXT NOT NULL REFERENCES planning_features(id),
            revision INTEGER NOT NULL,
            operation_id TEXT NOT NULL,
            input_hash TEXT NOT NULL,
            plan_hash TEXT NOT NULL,
            policy_hash TEXT NOT NULL,
            PRIMARY KEY (feature_id, revision),
            UNIQUE (feature_id, operation_id)
          ) STRICT;
          PRAGMA user_version = 2;
        `);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  private writeTransaction<T>(action: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = action();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  registerRepository(canonicalRoot: string): Repository {
    const id = hash(canonicalRoot);
    this.db.prepare(`
      INSERT INTO repositories (id, path, registered_at) VALUES (?, ?, ?)
      ON CONFLICT (path) DO NOTHING
    `).run(id, canonicalRoot, new Date().toISOString());
    const repository = this.db.prepare(`
      SELECT id, path, registered_at AS registeredAt FROM repositories WHERE path = ?
    `).get(canonicalRoot) as Repository | undefined;
    if (!repository) throw new Error("Repository registration could not be read");
    return repository;
  }

  listRepositories(): Repository[] {
    return this.db.prepare(`
      SELECT id, path, registered_at AS registeredAt FROM repositories ORDER BY path
    `).all() as Repository[];
  }

  getRepository(id: string): Repository | undefined {
    return this.db.prepare(`
      SELECT id, path, registered_at AS registeredAt FROM repositories WHERE id = ?
    `).get(id) as Repository | undefined;
  }

  createPlanningFeature(repositoryId: string, title: string, request: string, operationId: string): Feature {
    return this.writeTransaction(() => {
      const inputHash = hash(JSON.stringify([repositoryId, title, request]));
      const existing = this.db.prepare(`
        SELECT input_hash, record FROM planning_features WHERE creation_key = ?
      `).get(operationId) as { input_hash: string; record: string } | undefined;
      if (existing) {
        if (existing.input_hash !== inputHash) throw new Error("Feature operation already used with different input");
        return featureSchema.parse(JSON.parse(existing.record));
      }
      if (!this.getRepository(repositoryId)) throw new Error("Repository is not registered");
      let sequence = Number(this.db.prepare("SELECT COALESCE(MAX(sequence), 0) + 1 AS n FROM planning_features").get()?.n);
      const idFor = (value: number) => `FEAT-${String(value).padStart(3, "0")}`;
      // Earlier epics could store artifacts before the planning feature index existed.
      const occupied = this.db.prepare("SELECT 1 FROM artifacts WHERE feature_id = ? LIMIT 1");
      while (occupied.get(idFor(sequence))) sequence++;
      const id = idFor(sequence);
      const feature = featureSchema.parse({ schemaVersion: 1, id, repositoryId, title, createdAt: new Date().toISOString() });
      this.db.prepare(`
        INSERT INTO planning_features (sequence, id, creation_key, input_hash, record) VALUES (?, ?, ?, ?, ?)
      `).run(sequence, id, operationId, inputHash, JSON.stringify(feature));
      this.putArtifact(id, "request.md", Buffer.from(request));
      return feature;
    });
  }

  getPlanningFeature(id: string): Feature | undefined {
    const row = this.db.prepare("SELECT record FROM planning_features WHERE id = ?").get(id);
    return row ? featureSchema.parse(JSON.parse(String(row.record))) : undefined;
  }

  getPublishedPlan(featureId: string, revision?: number): PublishedPlan | undefined {
    return this.db.prepare(`
      SELECT revision, plan_hash AS planHash, policy_hash AS policyHash FROM planning_revisions
      WHERE feature_id = ? AND (? IS NULL OR revision = ?) ORDER BY revision DESC LIMIT 1
    `).get(featureId, revision ?? null, revision ?? null) as PublishedPlan | undefined;
  }

  findPublishedOperation(featureId: string, operationId: string): (PublishedPlan & { inputHash: string }) | undefined {
    return this.db.prepare(`
      SELECT revision, plan_hash AS planHash, policy_hash AS policyHash, input_hash AS inputHash
      FROM planning_revisions WHERE feature_id = ? AND operation_id = ?
    `).get(featureId, operationId) as (PublishedPlan & { inputHash: string }) | undefined;
  }

  publishPlan(input: {
    featureId: string; expectedRevision: number; operationId: string; inputHash: string;
    yaml: Buffer; markdown: Buffer; policy: Buffer;
  }): PublishedPlan {
    return this.writeTransaction(() => {
      const { featureId, operationId, inputHash } = input;
      const planHash = hash(input.yaml);
      const policyHash = hash(input.policy);
      const prior = this.findPublishedOperation(featureId, operationId);
      if (prior) {
        if (inputHash !== prior.inputHash) throw new Error("Plan operation already used with different input");
        return { revision: prior.revision, planHash: prior.planHash, policyHash: prior.policyHash };
      }
      const revision = (this.getPublishedPlan(featureId)?.revision ?? 0) + 1;
      if (revision !== input.expectedRevision + 1) throw new Error("Another plan revision was published. Generate a new draft.");
      this.putArtifact(featureId, `plan-v${revision}.yaml`, input.yaml);
      this.putArtifact(featureId, `plan-v${revision}.md`, input.markdown);
      this.putArtifact(featureId, `plan-v${revision}-policy.json`, input.policy);
      this.db.prepare(`
        INSERT INTO planning_revisions (feature_id, revision, operation_id, input_hash, plan_hash, policy_hash)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(featureId, revision, operationId, inputHash, planHash, policyHash);
      return { revision, planHash, policyHash };
    });
  }

  approvePublishedPlan(
    featureId: string, expected: PublishedPlan, confirmFresh: () => void,
    createRecord: () => PlanApproval,
  ): PlanApproval {
    return this.writeTransaction(() => {
      this.assertCurrentPublishedPlan(featureId, expected);
      confirmFresh();
      const name = `plan-v${expected.revision}-approval.json`;
      const prior = this.getArtifact(featureId, name);
      if (prior) return JSON.parse(prior.content.toString()) as PlanApproval;
      const record = createRecord();
      this.putArtifact(featureId, name, Buffer.from(JSON.stringify(record) + "\n"));
      return record;
    });
  }

  private assertCurrentPublishedPlan(featureId: string, expected: PublishedPlan): void {
    const selected = this.getPublishedPlan(featureId);
    if (selected?.revision !== expected.revision || selected.planHash !== expected.planHash
      || selected.policyHash !== expected.policyHash) throw new CurrentPlanApprovalError("Plan preview is stale. Review the current revision.");
  }

  withCurrentApproval<T>(featureId: string, expected: PublishedPlan, action: () => T): T {
    return this.writeTransaction(() => {
      this.assertCurrentPublishedPlan(featureId, expected);
      if (!this.getArtifact(featureId, `plan-v${expected.revision}-approval.json`)) {
        throw new CurrentPlanApprovalError("Current plan has no approval");
      }
      return action();
    });
  }

  listPlanApprovals(featureId: string): PlanApproval[] {
    const rows = this.db.prepare(`
      SELECT revision FROM planning_revisions WHERE feature_id = ? ORDER BY revision
    `).all(featureId);
    return rows.flatMap(({ revision }) => {
      const entry = this.getArtifact(featureId, `plan-v${revision}-approval.json`);
      return entry ? [JSON.parse(entry.content.toString()) as PlanApproval] : [];
    });
  }

  private findArtifact(featureId: string, name: string): Artifact | undefined {
    return this.db.prepare(`
      SELECT feature_id AS featureId, name, sha256, size FROM artifacts
      WHERE feature_id = ? AND name = ?
    `).get(featureId, name) as Artifact | undefined;
  }

  putArtifact(featureId: string, name: string, content: Buffer): Artifact {
    validateArtifactKey(featureId, name);
    const sha256 = hash(content);
    const assertCompatible = (artifact: Artifact | undefined) => {
      if (artifact && artifact.sha256 !== sha256) {
        throw new Error(`Artifact ${featureId}/${name} already has different content`);
      }
    };
    assertCompatible(this.findArtifact(featureId, name));
    publishBlob(this.blobs, sha256, content);
    this.db.prepare(`
      INSERT INTO artifacts (feature_id, name, sha256, size) VALUES (?, ?, ?, ?)
      ON CONFLICT (feature_id, name) DO NOTHING
    `).run(featureId, name, sha256, content.length);
    const artifact = this.findArtifact(featureId, name);
    if (!artifact) throw new Error("Artifact index entry could not be read");
    assertCompatible(artifact);
    return artifact;
  }

  getArtifact(featureId: string, name: string): { artifact: Artifact; content: Buffer } | undefined {
    validateArtifactKey(featureId, name);
    const artifact = this.findArtifact(featureId, name);
    if (!artifact) return undefined;
    const content = readFileSync(join(this.blobs, artifact.sha256));
    if (content.length !== artifact.size || hash(content) !== artifact.sha256) {
      throw new Error(`Artifact ${featureId}/${name} failed its integrity check`);
    }
    return { artifact, content };
  }

  listArtifacts(featureId: string, prefix: string): Artifact[] {
    validateArtifactKey(featureId, prefix);
    return this.db.prepare(`
      SELECT feature_id AS featureId, name, sha256, size FROM artifacts
      WHERE feature_id = ? AND name >= ? AND name < ?
      ORDER BY name LIMIT 512
    `).all(featureId, prefix, prefix + "\x7f") as unknown as Artifact[];
  }
}
