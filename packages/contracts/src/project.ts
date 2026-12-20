export type ProjectFile = { path: string; mode: "100644" | "100755"; data: Buffer };
export type ProjectScope = { writablePaths: readonly string[]; protectedPaths: readonly string[] };

const control = /[\x00-\x1f\x7f\\]/u;

/** Accept any ordinary relative path. Reject traversal, Git metadata and text that could confuse a tool. */
export function isSafePath(path: string): boolean {
  return Buffer.byteLength(path) <= 400 && !control.test(path)
    && path.split("/").every((part) => part !== "" && part !== "." && part !== ".." && part.toLowerCase() !== ".git");
}

/** A pattern is an exact path, or a directory followed by `/**`. */
export function isPathPattern(pattern: string): boolean {
  const path = pattern.endsWith("/**") ? pattern.slice(0, -3) : pattern;
  return isSafePath(path) && !path.includes("*");
}

function matches(path: string, pattern: string): boolean {
  return pattern.endsWith("/**") ? path.startsWith(pattern.slice(0, -2)) : path === pattern;
}

/** Files that decide which dependencies a project check runs with. The check image is built from them. */
export function isEnvironmentFile(path: string): boolean {
  return /(?:^|\/)(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.npmrc)$/i.test(path);
}

// Agent rules, Git behavior and every dot directory (.github, .harness, .husky and so on) stay
// under human control even when the trusted policy makes a parent directory writable.
const alwaysProtected = /(?:^|\/)(?:\.[^/]+\/|(?:agents|claude)\.md$|codeowners$|\.gitattributes$|\.gitmodules$|\.pnpmfile\.[cm]?js$)/i;

/** Explain why an agent may not change a path, or return undefined when the approved scope allows it. */
export function scopeViolation(path: string, scope: ProjectScope): string | undefined {
  if (!isSafePath(path)) return "The path is not allowed";
  if (isEnvironmentFile(path)) return "Dependency manifests are fixed for the approved check environment";
  // macOS checkouts usually ignore case, so a different spelling must not avoid the protection.
  const folded = path.toLowerCase();
  if (alwaysProtected.test(path) || scope.protectedPaths.some((pattern) => matches(folded, pattern.toLowerCase()))) {
    return "The path is protected";
  }
  return scope.writablePaths.some((pattern) => matches(path, pattern)) ? undefined : "The path is outside the approved writable paths";
}
