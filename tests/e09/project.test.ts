import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { projectEnvironment } from "@dh/agents/environment";
import { isSafePath, scopeViolation } from "@dh/contracts/project";
import { ProjectRepository, readIdentity } from "@dh/delivery/project";
import { parsePlanningPolicy, Planning } from "@dh/planning";
import type { Draft } from "@dh/planning";
import { excerpt } from "@dh/quality";
import { verifyProjectObservation } from "@dh/quality/project";
import { LocalStore } from "@dh/storage";
import { afterAll, describe, expect, it } from "vitest";

const sandbox = mkdtempSync(join(tmpdir(), "dh-e09-unit-"));
afterAll(() => rmSync(sandbox, { recursive: true, force: true }));
const identity = { name: "Project Author", email: "author@example.invalid" };
const at = "2026-01-02T03:04:05.000Z";
const scope = { writablePaths: ["src/**", "README.md"], protectedPaths: ["src/policy/**", "src/Fixed.ts"] };
let count = 0;

function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function write(root: string, path: string, content: string | Buffer): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

function repository(format: "sha1" | "sha256" = "sha1", prepare: (root: string) => void = () => {}) {
  const home = join(sandbox, `case-${++count}`);
  const path = join(home, "source");
  mkdirSync(path, { recursive: true });
  git(path, "init", "-q", `--object-format=${format}`, "--initial-branch=main");
  git(path, "config", "user.name", identity.name);
  git(path, "config", "user.email", identity.email);
  write(path, "src/a file.ts", "export const a = 1;\n");
  write(path, "src/old.ts", "export const old = 1;\n");
  write(path, "src/policy/rules.ts", "export const rules = 1;\n");
  write(path, ".github/workflows/ci.yml", "name: CI\n");
  write(path, "logo.bin", Buffer.from([0, 255, 1, 2]));
  write(path, "run.sh", "#!/bin/sh\n");
  chmodSync(join(path, "run.sh"), 0o755);
  prepare(path);
  git(path, "add", "-A");
  git(path, "commit", "-qm", "Base");
  const sha = git(path, "rev-parse", "HEAD");
  return { home, path, sha, project: new ProjectRepository(home, { id: "a".repeat(64), path }) };
}

describe("project scope", () => {
  it.each([
    ["src/new/file.ts", undefined], ["README.md", undefined],
    ["srcs/file.ts", /outside/], ["docs/guide.md", /outside/],
    ["src/policy/rules.ts", /protected/], ["src/POLICY/rules.ts", /protected/], ["src/fixed.ts", /protected/],
    ["src/.github/workflows/ci.yml", /protected/], ["src/.husky/pre-commit", /protected/], ["src/AGENTS.md", /protected/],
    ["src/claude.md", /protected/], ["src/.gitattributes", /protected/], ["src/.pnpmfile.cjs", /protected/],
    ["src/package.json", /manifests/], ["src/pnpm-lock.yaml", /manifests/], ["src/.npmrc", /manifests/],
    ["src/../package.json", /not allowed/], ["/src/file.ts", /not allowed/], ["src/.GIT/config", /not allowed/], ["src/a\nb.ts", /not allowed/],
  ])("decides whether an agent may change %j", (path, expected) => {
    const result = scopeViolation(path, scope);
    if (expected) expect(result).toMatch(expected);
    else expect(result).toBeUndefined();
  });

  it("protects everything outside the approved paths even when the whole tree under a folder is writable", () => {
    expect(isSafePath("src//a")).toBe(false);
    expect(scopeViolation(".github/workflows/ci.yml", { writablePaths: [".github/**"], protectedPaths: [] })).toMatch(/protected/);
  });
});

describe("private clone", () => {
  it.each(["sha1", "sha256"] as const)("copies a %s repository without writing to it and creates repeatable candidates", async (format) => {
    const { path, project, sha } = repository(format);
    write(path, "src/uncommitted.ts", "work in progress");
    const state = () => [git(path, "status", "--porcelain=v2", "--branch"), git(path, "for-each-ref"), git(path, "count-objects", "-v"), git(path, "stash", "list")];
    const before = state();
    await project.sync(sha);
    await project.sync(sha);
    const files = project.snapshot(sha);
    expect(files.map(({ path, mode }) => [path, mode])).toEqual([
      [".github/workflows/ci.yml", "100644"], ["logo.bin", "100644"], ["run.sh", "100755"],
      ["src/a file.ts", "100644"], ["src/old.ts", "100644"], ["src/policy/rules.ts", "100644"],
    ]);
    expect(files.find(({ path }) => path === "logo.bin")?.data).toEqual(Buffer.from([0, 255, 1, 2]));

    const changes = [
      { path: "src/a file.ts", content: "export const a = 2;\n" }, { path: "src/new/b.ts", content: "export const b = 1;\n" },
      { path: "src/old.ts", content: null },
    ];
    const candidate = project.commit(sha, changes, "Change the project\n", identity, at);
    expect(project.commit(sha, changes, "Change the project\n", identity, at)).toBe(candidate);
    expect(() => project.assertScope(sha, candidate, scope)).not.toThrow();
    expect(git(project.root, "show", "-s", "--format=%an <%ae> %cn %P", candidate))
      .toBe(`${identity.name} <${identity.email}> ${identity.name} ${sha}`);
    expect(git(project.root, "diff", "--name-status", sha, candidate).split("\n"))
      .toEqual(["M\tsrc/a file.ts", "A\tsrc/new/b.ts", "D\tsrc/old.ts"]);

    const branch = "codex/feat-001/v1/wi-01";
    project.publish(branch, candidate);
    project.publish(branch, candidate);
    expect(project.branch(branch)).toBe(candidate);
    const other = project.commit(sha, changes.slice(0, 1), "Another change\n", identity, at);
    expect(() => project.publish(branch, other)).toThrow(/already points to another/);
    expect(state()).toEqual(before);
  });

  it("checks the commit itself for changes outside the approved scope", async () => {
    const { project, sha } = repository();
    await project.sync(sha);
    const commit = (path: string, content: string | null) => project.commit(sha, [{ path, content }], "Candidate\n", identity, at);
    expect(() => project.assertScope(sha, commit(".github/workflows/ci.yml", "name: Off\n"), scope)).toThrow(/protected: \.github/);
    expect(() => project.assertScope(sha, commit("src/policy/rules.ts", null), scope)).toThrow(/protected: src\/policy/);
    expect(() => project.assertScope(sha, commit("run.sh", "#!/bin/sh\nexit 0\n"), scope)).toThrow(/outside the approved/);
    expect(() => project.assertScope(sha, commit("src/a file.ts", "export const a = 1;\n"), scope)).toThrow(/no change/);
    const allowed = commit("src/a file.ts", "export const a = 3;\n");
    const stacked = project.commit(allowed, [{ path: "src/b.ts", content: "" }], "Second\n", identity, at);
    expect(() => project.assertScope(sha, stacked, scope)).toThrow(/descend directly/);
  });

  it("copies a shallow repository", async () => {
    const { path, home } = repository();
    write(path, "src/second.ts", "export {};\n");
    git(path, "add", "-A");
    git(path, "commit", "-qm", "Second");
    const shallow = join(home, "shallow");
    execFileSync("git", ["clone", "-q", "--depth=1", `file://${path}`, shallow]);
    const sha = git(shallow, "rev-parse", "HEAD");
    const project = new ProjectRepository(home, { id: "b".repeat(64), path: shallow });
    await project.sync(sha);
    expect(project.snapshot(sha)).toHaveLength(7);
  });

  it("names an unsupported symbolic link", async () => {
    const { project, sha } = repository("sha1", (root) => symlinkSync("a file.ts", join(root, "src", "link.ts")));
    await project.sync(sha);
    expect(() => project.snapshot(sha)).toThrow(/symbolic links.*src\/link\.ts/);
  });

  it("requires a Git author", () => {
    const { path } = repository();
    expect(readIdentity(path)).toEqual(identity);
    git(path, "config", "user.email", "");
    expect(() => readIdentity(path)).toThrow(/user\.name and user\.email/);
  });
});

describe("check environment and evidence", () => {
  const file = (path: string, content: string) => ({ path, mode: "100644" as const, data: Buffer.from(content) });
  const base = [file("package.json", '{"packageManager":"pnpm@10.30.3"}'), file("pnpm-lock.yaml", "lockfileVersion: '9.0'\n"), file("src/a.ts", "1")];

  it("changes with the manifests and not with the sources", () => {
    const { digest, pnpm, manifests } = projectEnvironment(base);
    expect(pnpm).toBe("10.30.3");
    expect(manifests.map(({ path }) => path)).toEqual(["package.json", "pnpm-lock.yaml"]);
    expect(projectEnvironment([...base, file("src/b.ts", "2")]).digest).toBe(digest);
    expect(projectEnvironment([...base, file("packages/x/package.json", "{}")]).digest).not.toBe(digest);
    expect(() => projectEnvironment(base.slice(1))).toThrow(/package\.json and pnpm-lock/);
    expect(() => projectEnvironment([file("package.json", '{"packageManager":"pnpm@^10"}'), base[1]!])).toThrow(/exact pnpm version/);
  });

  it("accepts saved evidence only for the same command and environment", () => {
    const check = { id: "tests", argv: ["pnpm", "test"], timeoutMs: 1_000, criteria: ["AC-01"] };
    const environment = "a".repeat(64);
    const observation = {
      status: "passed", exitCode: 0, log: "", truncated: false,
      verification: { runner: "project-1", environment, image: `sha256:${"b".repeat(64)}`, argv: check.argv },
    };
    expect(verifyProjectObservation(observation, check, environment)).toEqual(observation);
    expect(() => verifyProjectObservation(observation, check, "c".repeat(64))).toThrow(/does not match/);
    expect(() => verifyProjectObservation(observation, { ...check, argv: ["pnpm", "lint"] }, environment)).toThrow(/does not match/);
    expect(() => verifyProjectObservation({ ...observation, exitCode: 1 }, check, environment)).toThrow(/does not match/);
  });

  it("keeps whole lines from the start and end of long output", () => {
    const text = Array.from({ length: 500 }, (_, i) => `line ${i}`).join("\n");
    const short = excerpt(text, 300);
    expect(short.length).toBeLessThanOrEqual(300);
    expect(short).toMatch(/^line 0\nline 1\n/);
    expect(short).toMatch(/\n\[output omitted\]\nline \d+\n/);
    expect(short.endsWith("line 499")).toBe(true);
    expect(excerpt("x".repeat(1_000), 100).length).toBeLessThanOrEqual(100);
    expect(excerpt("short", 100)).toBe("short");
  });
});

describe("project policy", () => {
  const project = {
    repository: "a".repeat(64), writablePaths: ["src/**"], protectedPaths: [],
    checks: [{ id: "tests", argv: ["pnpm", "test"], timeoutMs: 60_000 }],
  };
  const policy = (overrides: object, requiredChecks: object[] = []) => ({
    schemaVersion: 1, limits: { maxActiveMinutes: 60, maxModelSpendUsdCents: 0, maxRepairCycles: 3 },
    allowedStrategies: ["single"], requireAtomicForMultiple: true, requiredChecks, projects: [{ ...project, ...overrides }],
  });

  it.each([
    ["a wildcard inside a path", { writablePaths: ["src/*/a.ts"] }],
    ["a path outside the repository", { writablePaths: ["../other/**"] }],
    ["no writable path", { writablePaths: [] }],
    ["an unsupported program", { checks: [{ ...project.checks[0], argv: ["sh", "-c", "true"] }] }],
    ["duplicate checks", { checks: [project.checks[0], project.checks[0]] }],
    ["too much total time", { checks: ["a", "b", "c"].map((id) => ({ ...project.checks[0], id, timeoutMs: 600_000 })) }],
  ])("rejects %s", (_name, overrides) => {
    expect(() => parsePlanningPolicy(policy({}))).not.toThrow();
    expect(() => parsePlanningPolicy(policy(overrides))).toThrow();
  });

  it("shows the scope and commands to the plan approver and refuses checks that it cannot run", async () => {
    const { home, path } = repository();
    const draft: Draft = {
      objective: "Change the project", scope: ["One file"], nonGoals: [],
      acceptanceCriteria: [{ id: "AC-01", description: "The change works" }],
      delivery: { strategy: "single", integrationMode: "direct" },
      workItems: [{ id: "WI-01", title: "Change it", dependsOn: [], criteria: ["AC-01"] }],
      testStrategy: ["Run the tests"], risks: [], budget: { maxActiveMinutes: 5, maxModelSpendUsdCents: 0, maxRepairCycles: 1 },
    };
    const store = new LocalStore(home);
    try {
      const { id } = store.registerRepository(path);
      const planner = new Planning(store, home, { async propose(input) { return input.draft; } });
      const feature = planner.createFeature(id, "Change the project");
      const save = (value: object) => write(home, "config/planning-policy.json", JSON.stringify(value));
      save(policy({ repository: id, protectedPaths: ["src/policy/**"] }));
      const { markdown } = await planner.generate(planner.openSession(feature.id), draft);
      expect(markdown).toContain("Agents may change: src/\\*\\*");
      expect(markdown).toContain("Protected: src/policy/\\*\\*, plus dependency manifests, agent rules and dot directories");
      expect(markdown).toContain('tests: \\["pnpm","test"\\] · 60000 ms · covers every criterion');
      save(policy({ repository: id, checks: [{ ...project.checks[0], criteria: ["AC-09"] }] }));
      await expect(planner.generate(planner.openSession(feature.id), draft)).rejects.toThrow(/unknown acceptance criterion AC-09/);
      save(policy({ repository: id }, [{ id: "fixture", command: "node src/check.mjs" }]));
      await expect(planner.generate(planner.openSession(feature.id), draft)).rejects.toThrow(/requiredChecks/);
    } finally { store.close(); }
  });
});
