import { execFileSync } from "node:child_process";

const defaults = ["README.md", "AGENTS.md", "docs/architecture.md"];
const maxFile = 4_096;
const maxTotal = 16_384;
const decoder = new TextDecoder("utf-8", { fatal: true });

function gitBytes(root: string, args: string[], maxBuffer = 32_768): Buffer {
  return execFileSync("git", ["--literal-pathspecs", "-c", "protocol.allow=never", "-C", root, ...args], {
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_OPTIONAL_LOCKS: "0", GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1",
    },
    timeout: 4_000, maxBuffer, stdio: ["ignore", "pipe", "pipe"],
  });
}

function git(root: string, args: string[]): string {
  return gitBytes(root, args).toString("utf8");
}

export function readBase(root: string, branch?: string): { baseBranch: string; baseSha: string } {
  try {
    const value = branch ?? git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]).trim();
    if (!value || value.startsWith("-") || value.length > 200) throw new Error("Invalid branch");
    const ref = `refs/heads/${value}`;
    git(root, ["check-ref-format", ref]);
    const baseSha = git(root, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).trim();
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseSha)) throw new Error("Invalid commit ID");
    return { baseBranch: value, baseSha };
  } catch (cause) {
    // Keep the cause so callers can tell a Git timeout from a missing branch.
    throw new Error("Cannot resolve the local base branch. Select an existing branch with --base.", { cause });
  }
}

function validPath(path: string): boolean {
  return path.length <= 180 && /^(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(path)
    && !/\.(?:pem|key|p12|pfx)$/i.test(path);
}

function atCommit(root: string, sha: string, path: string): { content: string; bytes: number } | undefined {
  const output = git(root, ["ls-tree", "-z", sha, "--", path]);
  const entry = /^100(?:644|755) blob ([a-f0-9]+)\t([^\0]+)\0$/.exec(output);
  if (!entry?.[1] || entry[2] !== path) return undefined;
  const bytes = Number(git(root, ["cat-file", "-s", entry[1]]).trim());
  if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > maxFile) return undefined;
  // Read the verified blob directly so checkout filters and working tree contents never enter the prompt.
  const raw = gitBytes(root, ["cat-file", "blob", entry[1]], maxFile);
  if (raw.length !== bytes || raw.includes(0)) return undefined;
  try { return { content: decoder.decode(raw), bytes }; } catch { return undefined; }
}

export function collectContext(root: string, sha: string, selected: readonly string[] = []): { path: string; content: string }[] {
  if (selected.length > 8 || selected.some((path) => !validPath(path))) throw new Error("Invalid planning context path");
  let total = 0;
  const context: { path: string; content: string }[] = [];
  const explicit = new Set(selected);
  for (const path of new Set([...selected, ...defaults])) {
    const blob = atCommit(root, sha, path);
    if (!blob || total + blob.bytes > maxTotal) {
      if (explicit.has(path)) throw new Error(`Context must be committed, regular UTF-8 text within the size limit: ${path}`);
      continue;
    }
    total += blob.bytes;
    context.push({ path, content: blob.content });
  }
  return context;
}
