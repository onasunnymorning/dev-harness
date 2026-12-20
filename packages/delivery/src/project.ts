import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { isSafePath, scopeViolation } from "@dh/contracts/project";
import type { ProjectFile, ProjectScope } from "@dh/contracts/project";
import { z } from "zod";
import { branchName } from "./contracts.js";

export type ProjectChange = { path: string; content: string | null };
export type Identity = { name: string; email: string };
type Source = { id: string; path: string };
type Entry = { path: string; oldMode: string; newMode: string };

// Repositories can use SHA-1 or SHA-256 object names. The private clone uses the format of its source.
const oid = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const zero = (like: string) => "0".repeat(like.length);
const limits = { files: 4_000, file: 2 * 1024 * 1024, total: 24 * 1024 * 1024 };
const exec = promisify(execFile);
const environment = {
  PATH: process.env.PATH ?? "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0",
};
const safety = ["-c", "protocol.allow=never", "-c", "core.hooksPath=/dev/null", "-c", "gc.auto=0", "-c", "maintenance.auto=false"];

export class ProjectScopeError extends Error {}

/** Read the author that the user's own commits in this repository would have. */
export function readIdentity(path: string): Identity {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const read = (key: string) => {
    try { return execFileSync("git", ["-C", path, "config", "--get", key], { env, encoding: "utf8", timeout: 5_000 }).trim(); }
    catch (error) {
      if ((error as { status?: number }).status === 1) return "";
      throw error;
    }
  };
  const identity = { name: read("user.name"), email: read("user.email") };
  if (!identity.name || !identity.email) throw new Error("Set Git user.name and user.email for this repository before running the harness");
  return identity;
}

/**
 * A private bare clone under the harness home. The registered repository is only ever read:
 * its working tree, index, refs and configuration are never written.
 */
export class ProjectRepository {
  readonly root: string;

  constructor(home: string, private readonly source: Source) {
    if (!/^[a-f0-9]{64}$/.test(source.id)) throw new Error("Invalid repository ID");
    this.root = join(home, "repositories", `${source.id}.git`);
  }

  private bytes(args: string[], options: { input?: string | Buffer; env?: Record<string, string> } = {}): Buffer {
    return execFileSync("git", ["-C", this.root, ...safety, "--literal-pathspecs", ...args], {
      env: { ...environment, ...options.env }, input: options.input ?? "", timeout: 20_000,
      maxBuffer: 2 * limits.total, stdio: ["pipe", "pipe", "pipe"],
    });
  }

  private git(args: string[], options?: { input?: string | Buffer; env?: Record<string, string> }): string {
    return this.bytes(args, options).toString("utf8");
  }

  private resolve(ref: string): string | undefined {
    return this.git(["for-each-ref", "--format=%(objectname) %(refname)", ref])
      .split("\n").find((line) => line.endsWith(` ${ref}`))?.split(" ")[0];
  }

  /** Copy one exact commit and its history. The ref keeps it reachable for the lifetime of the clone. */
  async sync(sha: string, signal?: AbortSignal): Promise<void> {
    const format = oid.parse(sha).length === 64 ? "sha256" : "sha1";
    mkdirSync(join(this.root, ".."), { recursive: true, mode: 0o700 });
    execFileSync("git", ["init", "--quiet", "--bare", `--object-format=${format}`, "--initial-branch=main", "--template=", this.root], {
      env: environment, timeout: 10_000, stdio: "pipe",
    });
    const ref = `refs/dh/base/${sha}`;
    if (this.resolve(ref) === sha) return;
    // Only this command may use the local file transport. Every other one keeps all transports disabled.
    await exec("git", [
      "-C", this.root, ...safety, "-c", "protocol.file.allow=always", "fetch", "--quiet", "--no-tags",
      "--no-write-fetch-head", "--no-recurse-submodules", "--update-shallow", "--", this.source.path, `${sha}:${ref}`,
    ], { env: environment, timeout: 180_000, maxBuffer: 1024 * 1024, ...(signal && { signal }) });
    if (this.resolve(ref) !== sha) throw new Error("The private clone does not contain the approved base commit");
  }

  snapshot(sha: string): ProjectFile[] {
    const rows = this.git(["ls-tree", "-rlz", oid.parse(sha)]).split("\0").filter(Boolean);
    if (rows.length > limits.files) throw new Error(`Project has ${rows.length} files. The limit is ${limits.files}`);
    let total = 0;
    const entries = rows.map((row) => {
      const tab = row.indexOf("\t");
      const path = row.slice(tab + 1);
      const [mode, type, id, size] = row.slice(0, tab).split(/ +/);
      if (type !== "blob" || (mode !== "100644" && mode !== "100755")) {
        throw new Error(`Project runs do not support symbolic links or submodules yet: ${JSON.stringify(path)}`);
      }
      if (!isSafePath(path)) throw new Error(`Unsupported project path: ${JSON.stringify(path)}`);
      const bytes = Number(size);
      total += bytes;
      if (bytes > limits.file || total > limits.total) throw new Error(`Project files exceed the size limit at ${JSON.stringify(path)}`);
      return { path, mode, id: oid.parse(id), bytes } as const;
    });
    // One batch process keeps the Activity heartbeat responsive on large repositories.
    const output = this.bytes(["cat-file", "--batch"], { input: entries.map(({ id }) => id + "\n").join("") });
    let offset = 0;
    return entries.map(({ path, mode, id, bytes }) => {
      const start = output.indexOf(10, offset) + 1;
      if (output.subarray(offset, start).toString() !== `${id} blob ${bytes}\n`) throw new Error("Git returned an unexpected project object");
      offset = start + bytes + 1;
      return { path, mode, data: output.subarray(start, start + bytes) };
    });
  }

  private changes(base: string, sha: string): Entry[] {
    const fields = this.git(["diff-tree", "-r", "-z", "--raw", "--no-renames", oid.parse(base), oid.parse(sha)]).split("\0");
    const entries: Entry[] = [];
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const [oldMode, newMode] = fields[i]!.slice(1).split(" ");
      entries.push({ path: fields[i + 1]!, oldMode: oldMode!, newMode: newMode! });
    }
    return entries;
  }

  /** Check the commit itself, so the result does not depend on what an agent reported. */
  assertScope(base: string, sha: string, scope: ProjectScope): void {
    if (this.git(["show", "-s", "--format=%P", oid.parse(sha)]).trim() !== oid.parse(base)) {
      throw new ProjectScopeError("The candidate does not descend directly from the approved base");
    }
    const entries = this.changes(base, sha);
    if (!entries.length) throw new ProjectScopeError("The candidate contains no change");
    for (const { path, oldMode, newMode } of entries) {
      const problem = scopeViolation(path, scope)
        ?? (newMode !== "000000" && newMode !== (oldMode === "000000" ? "100644" : oldMode) ? "The file mode changed" : undefined);
      if (problem) throw new ProjectScopeError(`${problem}: ${path}`);
    }
  }

  diff(base: string, sha: string): string {
    return this.git(["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", oid.parse(base), oid.parse(sha)]);
  }

  /** Create the same commit for the same input, so a repeated Activity does not add another candidate. */
  commit(base: string, changes: ProjectChange[], message: string, identity: Identity, at: string): string {
    const modes = new Map(this.git(["ls-tree", "-rz", oid.parse(base)]).split("\0").filter(Boolean)
      .map((row) => [row.slice(row.indexOf("\t") + 1), row.slice(0, 6)]));
    const seconds = Math.floor(Date.parse(at) / 1_000);
    if (!Number.isSafeInteger(seconds)) throw new Error("Invalid commit time");
    const temporary = mkdtempSync(join(this.root, "dh-index-"));
    try {
      const env = { GIT_INDEX_FILE: join(temporary, "index") };
      this.git(["read-tree", base], { env });
      const rows = changes.map(({ path, content }) => {
        if (!isSafePath(path)) throw new Error("Invalid project path");
        if (content === null) return `0 ${zero(base)}\t${path}\0`;
        const blob = this.git(["hash-object", "-w", "--stdin"], { input: content }).trim();
        return `${modes.get(path) ?? "100644"} ${oid.parse(blob)}\t${path}\0`;
      });
      this.git(["update-index", "-z", "--index-info"], { env, input: rows.join("") });
      const tree = oid.parse(this.git(["write-tree"], { env }).trim());
      const date = `@${seconds} +0000`;
      return oid.parse(this.git(["commit-tree", tree, "-p", base, "-F", "-"], { input: message, env: {
        GIT_AUTHOR_NAME: identity.name, GIT_AUTHOR_EMAIL: identity.email, GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_NAME: identity.name, GIT_COMMITTER_EMAIL: identity.email, GIT_COMMITTER_DATE: date,
      } }).trim());
    } finally { rmSync(temporary, { recursive: true, force: true }); }
  }

  branch(name: string): string | undefined {
    return this.resolve(`refs/heads/${branchName.parse(name)}`);
  }

  /** Create a branch in the private clone. An existing branch never moves. */
  publish(name: string, sha: string): void {
    const ref = `refs/heads/${branchName.parse(name)}`;
    const current = this.resolve(ref);
    if (current === sha) return;
    if (current) throw new Error("The local delivery branch already points to another candidate");
    try { this.git(["update-ref", ref, oid.parse(sha), zero(sha)]); }
    catch (error) { if (this.resolve(ref) !== sha) throw error; }
  }
}
