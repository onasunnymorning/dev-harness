import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const entrypoint = fileURLToPath(new URL("../../apps/cli/dist/main.js", import.meta.url));

it("registers one canonical Git root across CLI processes and rejects non-Git paths", () => {
  const fixture = mkdtempSync(join(tmpdir(), "dh-cli-"));
  try {
    const repo = join(fixture, "repo");
    const nested = join(repo, "nested");
    const alias = join(fixture, "alias");
    mkdirSync(nested, { recursive: true });
    symlinkSync(repo, alias);
    execFileSync("git", ["init", "-q", repo], { timeout: 5_000 });
    const run = (...args: string[]) => spawnSync(process.execPath, [entrypoint, ...args], {
      encoding: "utf8",
      timeout: 10_000,
      env: { ...process.env, DH_HOME: join(fixture, "harness"), GIT_DIR: "/ignored" },
    });
    const registration = run("repo", "register", nested);
    expect(registration.status, registration.stderr).toBe(0);
    const record = JSON.parse(registration.stdout);
    expect(record.path).toBe(realpathSync(repo));

    const repeat = run("repo", "register", alias);
    expect(repeat.status, repeat.stderr).toBe(0);
    expect(JSON.parse(repeat.stdout)).toEqual(record);
    const listing = run("repo", "list");
    expect(listing.status, listing.stderr).toBe(0);
    expect(JSON.parse(listing.stdout)).toEqual([record]);

    const invalid = run("repo", "register", fixture);
    expect(invalid.status).toBe(1);
    expect(invalid.stderr).toContain("Cannot locate a Git working tree");
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
