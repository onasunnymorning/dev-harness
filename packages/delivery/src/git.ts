import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { redactCredentials } from "@dh/contracts/redaction";
import { branchName, oid } from "./contracts.js";

type File = { path: string; content: string };
const fileName = /^src\/(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;
const marker = "e06-disposable.json";
const base = "main";
const zero = "0".repeat(40);

function command(root: string, args: string[], input?: string, index?: string): string {
  return execFileSync("git", [
    "-C", root, "-c", "protocol.allow=never", "-c", "core.hooksPath=/dev/null", "--literal-pathspecs", ...args,
  ], {
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_REPLACE_OBJECTS: "1",
      GIT_AUTHOR_NAME: "Disposable Delivery Fixture", GIT_COMMITTER_NAME: "Disposable Delivery Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
      ...(index && { GIT_INDEX_FILE: index }),
    },
    encoding: "utf8", timeout: 6_000, maxBuffer: 131_072, input, stdio: ["pipe", "pipe", "pipe"],
  });
}

function ref(branch: string): string {
  return `refs/heads/${branchName.parse(branch)}`;
}

function repositoryId(root: string): string {
  return createHash("sha256").update(root).digest("hex");
}

export class IntegrationConflict extends Error {
  constructor(readonly left: string, readonly right: string, readonly details: string) {
    super("Accepted checkpoints conflict during integration");
  }
}

export class DisposableGit {
  readonly id: string;

  private constructor(readonly root: string, readonly baseSha: string) {
    this.id = repositoryId(root);
  }

  static create(path: string, files?: File[]): DisposableGit {
    mkdirSync(path, { mode: 0o700 });
    const root = realpathSync(path);
    command(root, ["init", "--object-format=sha1", "--initial-branch=main", "--template="]);
    const initial = new DisposableGit(root, "");
    const baseSha = initial.checkpoint(undefined, files ?? [{
      path: "src/check.mjs",
      content: [
        'import { hasValue } from "./check-helper.mjs";',
        'export default async function check({ args: paths, read, log }) {',
        '  if (!paths.length) throw new Error("No approved criterion source paths");',
        '  for (const path of paths) if (!hasValue(await read(path)))',
        '    throw new Error("Fixture criterion missing: " + path);',
        '  log("Integrated fixture checks passed: " + paths.length);', '}', "",
      ].join("\n"),
    }, {
      path: "src/check-helper.mjs",
      content: 'export const hasValue = (source) => source?.includes("export const value =");\n',
    }], "E06 disposable base");
    command(root, ["update-ref", ref(base), baseSha, zero]);
    writeFileSync(join(root, marker), JSON.stringify({ id: initial.id, baseSha }), { flag: "wx", mode: 0o600 });
    return new DisposableGit(root, baseSha);
  }

  static open(path: string): DisposableGit {
    const root = realpathSync(path);
    if (realpathSync(join(root, ".git")) !== join(root, ".git")) throw new Error("Expected a private fixture Git directory");
    const data = JSON.parse(readFileSync(join(root, marker), "utf8")) as { id: string; baseSha: string };
    if (data.id !== repositoryId(root)) throw new Error("Expected a disposable E06 Git fixture");
    return new DisposableGit(root, oid.parse(data.baseSha));
  }

  branch(branch: string): string | undefined {
    return command(this.root, ["for-each-ref", "--format=%(objectname) %(refname)", ref(branch)])
      .split("\n").find((line) => line.endsWith(` ${ref(branch)}`))?.split(" ")[0];
  }

  parents(sha: string): string[] {
    return command(this.root, ["show", "-s", "--format=%P", oid.parse(sha)]).trim().split(/ +/).filter(Boolean);
  }

  diff(baseSha: string, sha: string): string {
    return command(this.root, ["diff", "--no-ext-diff", "--no-textconv", oid.parse(baseSha), oid.parse(sha)]);
  }

  contains(sha: string, ancestor: string): boolean {
    try {
      command(this.root, ["merge-base", "--is-ancestor", oid.parse(ancestor), oid.parse(sha)]);
      return true;
    } catch (error) {
      if ((error as { status?: number }).status === 1) return false;
      throw error;
    }
  }

  checkpoint(parent: string | undefined, files: File[], message: string): string {
    const temporary = mkdtempSync(join(this.root, ".e06-index-"));
    const index = join(temporary, "index");
    try {
      if (parent) command(this.root, ["read-tree", oid.parse(parent)], undefined, index);
      for (const { path, content } of files) {
        if (!fileName.test(path) || path.length > 180) throw new Error("Invalid fixture source path");
        const blob = command(this.root, ["hash-object", "-w", "--stdin"], content).trim();
        command(this.root, ["update-index", "--add", "--cacheinfo", "100644", blob, path], undefined, index);
      }
      const tree = command(this.root, ["write-tree"], undefined, index).trim();
      return this.commit(tree, parent ? [parent] : [], message);
    } finally { rmSync(temporary, { recursive: true, force: true }); }
  }

  private commit(tree: string, parents: string[], message: string): string {
    return oid.parse(command(this.root, [
      "commit-tree", oid.parse(tree), ...parents.flatMap((sha) => ["-p", oid.parse(sha)]), "-m", message,
    ]).trim());
  }

  integrate(left: string, right: string, operation: string): string {
    if (this.contains(left, right)) return left;
    if (this.contains(right, left)) return right;
    let tree: string;
    try {
      const output = command(this.root, ["merge-tree", "--write-tree", oid.parse(left), oid.parse(right)]);
      tree = oid.parse(output.split("\n")[0]);
    } catch (error) {
      const result = error as { status?: number; stdout?: string };
      if (result.status === 1) throw new IntegrationConflict(left, right,
        redactCredentials(String(result.stdout ?? "")).slice(0, 8192));
      throw error;
    }
    return this.commit(tree, [left, right], operation);
  }

  publish(branch: string, sha: string): boolean {
    oid.parse(sha);
    if (branch === base) throw new Error("Publication cannot update the protected fixture base");
    const current = this.branch(branch);
    if (current === sha) return false;
    if (current) throw new Error("Delivery branch points to another checkpoint");
    try { command(this.root, ["update-ref", ref(branch), sha, zero]); }
    catch (error) {
      if (this.branch(branch) === sha) return false;
      throw error;
    }
    return true;
  }

  snapshot(sha: string): File[] {
    const rows = command(this.root, ["ls-tree", "-rz", oid.parse(sha)]).split("\0").filter(Boolean);
    if (rows.length > 32) throw new Error("Fixture snapshot contains too many files");
    let bytes = 0;
    return rows.map((row) => {
      const matched = /^100644 blob ([a-f0-9]{40})\t([^\0]+)$/.exec(row);
      if (!matched?.[1] || !matched[2] || !fileName.test(matched[2]) || matched[2].length > 180) {
        throw new Error("Unsupported fixture snapshot file");
      }
      const content = command(this.root, ["cat-file", "blob", matched[1]]);
      const size = Buffer.byteLength(content);
      // Check the UTF-8 round trip against the committed Git blob, before hashing check evidence.
      if (createHash("sha1").update(`blob ${size}\0`).update(content).digest("hex") !== matched[1]) {
        throw new Error("Fixture snapshot file must be valid UTF-8");
      }
      bytes += size;
      if (bytes > 65_536 || content.includes("\0")) throw new Error("Fixture snapshot is not bounded text");
      return { path: matched[2], content };
    });
  }

  simulateGuardedMerge(branch: string, headSha: string, baseSha: string): string {
    if (branch === base || !this.contains(headSha, baseSha)) throw new Error("Fixture merge requires reviewed ancestry");
    command(this.root, ["update-ref", "--stdin"], [
      "start", `verify ${ref(branch)} ${oid.parse(headSha)}`,
      `update ${ref(base)} ${headSha} ${oid.parse(baseSha)}`, "prepare", "commit", "",
    ].join("\n"));
    return headSha;
  }
}
