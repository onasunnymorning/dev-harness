import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SourceFile } from "@dh/agents";

const sha1 = /^[a-f0-9]{40}$/;
const safeSource = /^src\/[A-Za-z0-9_-]+\.mjs$/;
export const sourcePath = "src/value.mjs";
export const checkPath = "src/check.mjs";
export const valueSource = (value: number) => `export const value = ${value};\n`;
export type Fixture = { root: string; repositoryId: string; baseSha: string };
const marker = "e05-fixture.json";

function git(root: string, args: string[], input?: string, index?: string): string {
  return execFileSync("git", [
    "-C", root, "-c", "core.hooksPath=/dev/null", "-c", "protocol.allow=never", "--literal-pathspecs", ...args,
  ], {
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_NO_REPLACE_OBJECTS: "1", GIT_OPTIONAL_LOCKS: "0",
      GIT_AUTHOR_NAME: "E05 Fixture", GIT_COMMITTER_NAME: "E05 Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
      ...(index && { GIT_INDEX_FILE: index }),
    },
    input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], timeout: 4_000, maxBuffer: 65_536,
  });
}

const idFor = (root: string) => createHash("sha256").update(root).digest("hex");
const baseRef = "refs/heads/main";
export const acceptedRef = (id: string, revision: number) => `refs/heads/e05/${id}/v${revision}`;

function commit(root: string, files: SourceFile[], message: string, parent?: string): string {
  const directory = mkdtempSync(join(root, ".e05-index-"));
  const index = join(directory, "index");
  try {
    if (parent) git(root, ["read-tree", parent], undefined, index);
    for (const { path, content } of files) {
      if (!safeSource.test(path)) throw new Error("Unsupported fixture source path");
      const blob = git(root, ["hash-object", "-w", "--stdin"], content).trim();
      git(root, ["update-index", "--add", "--cacheinfo", "100644", blob, path], undefined, index);
    }
    const tree = git(root, ["write-tree"], undefined, index).trim();
    return git(root, ["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", message]).trim();
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

export function createQualityFixture(path: string): Fixture {
  mkdirSync(path, { mode: 0o700 });
  const root = realpathSync(path);
  git(root, ["init", "--object-format=sha1", "--initial-branch=main", "--template="]);
  const baseSha = commit(root, [
    { path: sourcePath, content: valueSource(0) },
    { path: checkPath, content: [
      'import assert from "node:assert/strict";',
      'export default async function check({ args, call, log }) {',
      '  if (args[0] === "stall") await new Promise((resolve) => setTimeout(resolve, 10000));',
      '  const result = await call("src/value.mjs", "value", []);',
      '  assert.equal(result.exitCode, 0, result.stderr);',
      '  const value = JSON.parse(result.stdout);',
      '  assert.ok(typeof value === "number" && value >= 2, "Fixture value is below 2");',
      '  log("Fixture value check passed");', '}', "",
    ].join("\n") },
  ], "E05 disposable base");
  git(root, ["update-ref", baseRef, baseSha]);
  const fixture = { root, baseSha, repositoryId: idFor(root) };
  writeFileSync(join(root, marker), JSON.stringify(fixture), { flag: "wx", mode: 0o600 });
  return fixture;
}

export function openQualityFixture(path: string): Fixture {
  const root = realpathSync(path);
  const fixture = JSON.parse(readFileSync(join(root, marker), "utf8")) as Fixture;
  if (fixture.root !== root || fixture.repositoryId !== idFor(root) || !sha1.test(fixture.baseSha)) {
    throw new Error("Expected a disposable E05 fixture");
  }
  return fixture;
}

export function createCandidate(fixture: Fixture, content: string, operation: string): string {
  return commit(fixture.root, [{ path: sourcePath, content }], operation, fixture.baseSha);
}

export function readSource(fixture: Fixture, sha: string): SourceFile[] {
  if (!sha1.test(sha)) throw new Error("Invalid fixture commit SHA");
  const tree = git(fixture.root, ["ls-tree", "-rz", sha]).split("\0").filter(Boolean);
  return tree.map((entry) => {
    const result = /^100644 blob ([a-f0-9]{40})\t([^\0]+)$/.exec(entry);
    if (!result?.[1] || !result[2] || !safeSource.test(result[2])) throw new Error("Unexpected fixture tree entry");
    const content = git(fixture.root, ["cat-file", "blob", result[1]]);
    if (createHash("sha1").update(`blob ${Buffer.byteLength(content)}\0`).update(content).digest("hex") !== result[1]) {
      throw new Error("Fixture snapshot file must be valid UTF-8");
    }
    return { path: result[2], content };
  });
}

export function candidateDiff(fixture: Fixture, sha: string): string {
  if (!sha1.test(sha) || git(fixture.root, ["rev-parse", `${sha}^1`]).trim() !== fixture.baseSha) {
    throw new Error("Candidate does not descend directly from the approved fixture base");
  }
  const changed = git(fixture.root, ["diff", "--no-ext-diff", "--no-textconv", "--name-only", fixture.baseSha, sha]).trim();
  if (changed !== sourcePath) throw new Error("Candidate changes are outside the approved source file");
  return git(fixture.root, ["diff", "--no-ext-diff", "--no-textconv", fixture.baseSha, sha, "--", sourcePath]);
}

export function readFixtureRef(fixture: Fixture, ref: string): string | undefined {
  return git(fixture.root, ["for-each-ref", "--format=%(objectname) %(refname)", ref])
    .split("\n").find((line) => line.endsWith(` ${ref}`))?.split(" ")[0];
}

export function publishCandidate(fixture: Fixture, id: string, revision: number, sha: string): void {
  candidateDiff(fixture, sha);
  if (readFixtureRef(fixture, baseRef) !== fixture.baseSha) throw new Error("Fixture base moved before acceptance");
  const ref = acceptedRef(id, revision);
  const before = readFixtureRef(fixture, ref);
  if (before === sha) return;
  if (before) throw new Error("Fixture acceptance ref already points to another revision");
  try { git(fixture.root, ["update-ref", ref, sha, "0".repeat(40)]); }
  catch (error) { if (readFixtureRef(fixture, ref) !== sha) throw error; }
}
