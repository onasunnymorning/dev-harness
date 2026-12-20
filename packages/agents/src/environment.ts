import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isEnvironmentFile } from "@dh/contracts/project";
import type { ProjectFile } from "@dh/contracts/project";
import { DockerFixture, environmentLabel, projectImage } from "./docker.js";

const assets = fileURLToPath(new URL("../../../docker/e09/", import.meta.url));
const assetNames = ["Dockerfile", "runner.mjs"];

export type ProjectEnvironment = { digest: string; pnpm: string; manifests: ProjectFile[] };

/** Describe the check image for a revision. The digest covers every input that the image is built from. */
export function projectEnvironment(files: ProjectFile[]): ProjectEnvironment {
  const manifests = files.filter(({ path }) => isEnvironmentFile(path)).sort((a, b) => a.path < b.path ? -1 : 1);
  const root = manifests.find(({ path }) => path === "package.json");
  if (!root || !manifests.some(({ path }) => path === "pnpm-lock.yaml")) {
    throw new Error("Project runs need a committed package.json and pnpm-lock.yaml at the repository root");
  }
  const { packageManager } = JSON.parse(root.data.toString("utf8")) as { packageManager?: unknown };
  const pnpm = typeof packageManager === "string" && /^pnpm@(\d+\.\d+\.\d+)(?:\+|$)/.exec(packageManager)?.[1];
  if (!pnpm) throw new Error("Project runs need an exact pnpm version in the packageManager field of package.json");
  const hash = createHash("sha256");
  const add = (name: string, data: Buffer) => hash.update(`${JSON.stringify(name)} ${data.length}\n`).update(data);
  for (const name of assetNames) add(`asset/${name}`, readFileSync(join(assets, name)));
  for (const { path, data } of manifests) add(path, data);
  return { digest: hash.digest("hex"), pnpm, manifests };
}

export async function findEnvironment(digest: string): Promise<string | undefined> {
  const docker = new DockerFixture();
  try { return await docker.projectImage(digest); } finally { docker.close(); }
}

/** Build the check image once. Dependency installation is the only step that uses the network. */
export async function buildEnvironment(environment: ProjectEnvironment): Promise<string> {
  const { digest, pnpm, manifests } = environment;
  const existing = await findEnvironment(digest);
  if (existing) return existing;
  const context = mkdtempSync(join(tmpdir(), "dh-e09-build-"));
  try {
    for (const name of assetNames) cpSync(join(assets, name), join(context, name));
    for (const { path, data } of manifests) {
      const target = join(context, "manifests", path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, data);
    }
    const code = await new Promise<number | null>((resolve, reject) => {
      // Progress goes to stderr, because the command that calls this prints JSON on stdout.
      const child = spawn("docker", [
        "build", "--platform=linux/arm64", "--tag", projectImage(digest), "--label", `${environmentLabel}=${digest}`,
        "--build-arg", `PNPM_VERSION=${pnpm}`, context,
      ], { stdio: ["ignore", 2, 2] });
      child.on("error", reject);
      child.on("close", resolve);
    });
    if (code !== 0) throw new Error("Docker could not build the project check image. See the build output above");
    const image = await findEnvironment(digest);
    if (!image) throw new Error("The project check image is missing after its build");
    return image;
  } finally { rmSync(context, { recursive: true, force: true }); }
}
