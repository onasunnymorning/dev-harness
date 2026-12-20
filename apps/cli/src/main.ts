#!/usr/bin/env node
import { LocalStore } from "@dh/storage";
import { Command } from "commander";
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { registerPlanning } from "./planning.js";
import { registerExecution } from "./execution.js";
import { registerProject } from "./project.js";

function repositoryRoot(path: string): string {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  );
  let root: string;
  try {
    root = execFileSync("git", ["-C", resolve(path), "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      env,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 5_000,
    }).replace(/\n$/, "");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error("Git is required to register a repository");
    }
    throw new Error(`Cannot locate a Git working tree from ${JSON.stringify(path)}`);
  }
  return realpathSync(root);
}

function withStore<T>(action: (store: LocalStore) => T): T {
  const store = new LocalStore();
  try {
    return action(store);
  } finally {
    store.close();
  }
}

const program = new Command("dh").description("Local developer harness");
const repo = program.command("repo").description("Manage registered Git working trees");
repo.command("register")
  .description("Register the Git working tree containing a path")
  .argument("[path]", "Directory in the working tree", ".")
  .action((path: string) => {
    const root = repositoryRoot(path);
    const registration = withStore((store) => store.registerRepository(root));
    console.log(JSON.stringify(registration));
  });

repo.command("list")
  .description("List registered working trees")
  .action(() => console.log(JSON.stringify(withStore((store) => store.listRepositories()))));

registerProject(program, repo, repositoryRoot);
registerPlanning(program, () => repositoryRoot("."));
registerExecution(program);

try {
  await program.parseAsync();
} catch (error) {
  console.error(`dh: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
