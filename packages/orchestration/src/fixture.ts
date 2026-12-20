import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Plan } from "@dh/contracts";
import type { Run } from "./api.js";

const oid = /^[0-9a-f]{40}$/;
const identity = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Harness E02 fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Harness E02 fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
};

export const baseRef = "refs/heads/main";
export const integrationRef = (run: Pick<Run, "featureId" | "planRevision">) =>
  `refs/heads/e02/${run.featureId}/v${run.planRevision}`;

export type Fixture = { root: string; baseSha: string; repositoryId: string };

function git(root: string, args: string[], input?: string, index?: string): string {
  return execFileSync("git", [
    "--git-dir", join(root, "fixture.git"), "-c", "core.hooksPath=/dev/null", ...args,
  ], {
    env: { ...identity, ...(index ? { GIT_INDEX_FILE: index } : {}) },
    input,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
    timeout: 3_000,
  }).replace(/\n$/, "");
}

export function createFixture(path: string): Fixture {
  mkdirSync(path, { mode: 0o700 });
  const root = realpathSync(path);
  git(root, ["init", "--bare", "--object-format=sha1", "--initial-branch=main", "--template="]);
  const tree = git(root, ["mktree"], "");
  const baseSha = git(root, ["commit-tree", tree, "-m", "E02 fixture base"]);
  git(root, ["update-ref", baseRef, baseSha]);
  const repositoryId = createHash("sha256").update(root).digest("hex");
  const fixture = { root, baseSha, repositoryId };
  writeFileSync(join(root, "e02-fixture.json"), JSON.stringify(fixture), { flag: "wx", mode: 0o600 });
  return fixture;
}

export function openFixture(path: string): Fixture {
  const root = realpathSync(path);
  const fixture = JSON.parse(readFileSync(join(root, "e02-fixture.json"), "utf8")) as Fixture;
  const id = createHash("sha256").update(root).digest("hex");
  if (fixture.root !== root || fixture.repositoryId !== id || !oid.test(fixture.baseSha)) {
    throw new Error("Expected a disposable E02 fixture");
  }
  return fixture;
}

export function fixturePlan(fixture: Fixture, featureId = "FEAT-001"): Plan {
  return {
    schemaVersion: 1, featureId, revision: 1, objective: "Deliver two deterministic fixture files",
    repository: { id: fixture.repositoryId, baseBranch: "main", baseSha: fixture.baseSha },
    scope: ["Disposable fixture"], nonGoals: ["Remote delivery"],
    acceptanceCriteria: [
      { id: "AC-01", description: "First fixture file passes its check" },
      { id: "AC-02", description: "Second fixture file passes its check" },
    ],
    delivery: { strategy: "single", integrationMode: "direct" },
    workItems: [
      { id: "WI-01", title: "First fixture file", dependsOn: [], criteria: ["AC-01"] },
      { id: "WI-02", title: "Dependent fixture file", dependsOn: ["WI-01"], criteria: ["AC-02"] },
    ],
    testStrategy: ["Read each proposed file from its candidate Git revision"],
    risks: [], budget: { maxActiveMinutes: 3, maxModelSpendUsdCents: 0, maxRepairCycles: 1 },
    approvalRequirements: { plan: true, merge: true },
  };
}

export function readRef(fixture: Fixture, ref: string): string | undefined {
  const line = git(fixture.root, ["for-each-ref", "--format=%(objectname) %(refname)", ref])
    .split("\n").find((entry) => entry.endsWith(` ${ref}`));
  return line?.split(" ")[0];
}

export function createCandidate(
  fixture: Fixture, parent: string, itemId: string, content: string, operation: string,
): string {
  const directory = mkdtempSync(join(fixture.root, ".index-"));
  try {
    const index = join(directory, "index");
    const blob = git(fixture.root, ["hash-object", "-w", "--stdin"], content);
    git(fixture.root, ["read-tree", parent], undefined, index);
    git(fixture.root, ["update-index", "--add", "--cacheinfo", "100644", blob, `fixture/${itemId}.txt`], undefined, index);
    const tree = git(fixture.root, ["write-tree"], undefined, index);
    return git(fixture.root, ["commit-tree", tree, "-p", parent, "-m", operation]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export function readCandidate(fixture: Fixture, sha: string, itemId: string): string {
  return git(fixture.root, ["show", `${sha}:fixture/${itemId}.txt`]);
}

export function publishCandidate(fixture: Fixture, run: Run, parent: string, sha: string): boolean {
  const ref = integrationRef(run);
  const actual = readRef(fixture, ref);
  if (actual === sha) return false;
  if ((actual ?? run.baseSha) !== parent) throw new Error("Fixture integration ref changed unexpectedly");
  try {
    git(fixture.root, ["update-ref", ref, sha, actual ?? "0".repeat(40)]);
    return true;
  } catch (error) {
    if (readRef(fixture, ref) === sha) return false;
    throw error;
  }
}
