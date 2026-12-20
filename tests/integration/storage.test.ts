import { LocalStore } from "@dh/storage";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";

const feature = "FEAT-001";
const name = "request.md";
const content = Buffer.from("Fixture request\n");
let homePath: string;
let store: LocalStore;

beforeEach(() => {
  homePath = mkdtempSync(join(tmpdir(), "dh-store-"));
  store = new LocalStore(homePath);
});

afterEach(() => {
  store.close();
  rmSync(homePath, { recursive: true, force: true });
});

it("reconciles a published blob after an index write fails and the store reopens", () => {
  const dbPath = join(homePath, "data", "metadata.sqlite");
  const control = new DatabaseSync(dbPath);
  try {
    control.exec(`
      CREATE TRIGGER interrupt_insert BEFORE INSERT ON artifacts
      BEGIN SELECT RAISE(ABORT, 'simulated interrupted index write'); END;
    `);
    expect(() => store.putArtifact(feature, name, content)).toThrow(/interrupted index write/);
    expect(store.getArtifact(feature, name)).toBeUndefined();
    const blobDirectory = join(homePath, "artifacts", "blobs");
    expect(readdirSync(blobDirectory)).toHaveLength(1);
    control.exec("DROP TRIGGER interrupt_insert");
    store.close();
    store = new LocalStore(homePath);
    const artifact = store.putArtifact(feature, name, content);
    expect(store.putArtifact(feature, name, content)).toEqual(artifact);
    expect(store.getArtifact(feature, name)).toEqual({ artifact, content });
    expect(readdirSync(blobDirectory)).toEqual([artifact.sha256]);
    expect(control.prepare("SELECT COUNT(*) AS count FROM artifacts").get()?.count).toBe(1);

    const fromAnotherProcess = execFileSync(process.execPath, [
      "--input-type=module", "--eval", `
        import { LocalStore } from "@dh/storage";
        const store = new LocalStore();
        try {
          const entry = store.getArtifact(process.argv[1], process.argv[2]);
          process.stdout.write(entry.content);
        } finally {
          store.close();
        }
      `, feature, name,
    ], { env: { ...process.env, DH_HOME: homePath }, timeout: 5_000 });
    expect(fromAnotherProcess).toEqual(content);
  } finally {
    control.close();
  }
});

it("rejects traversal keys, replacement content, and a corrupted blob", () => {
  expect(() => store.putArtifact(feature, "../outside", content)).toThrow(/Invalid artifact name/);
  const artifact = store.putArtifact(feature, name, content);
  expect(() => store.putArtifact(feature, name, Buffer.from("replacement"))).toThrow(/different content/);
  expect(store.getArtifact(feature, name)?.content).toEqual(content);
  writeFileSync(join(homePath, "artifacts", "blobs", artifact.sha256), Buffer.alloc(content.length));
  expect(() => store.getArtifact(feature, name)).toThrow(/integrity check/);
});
