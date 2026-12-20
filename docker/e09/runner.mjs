import { spawn } from "node:child_process";
import { mkdirSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";

const installed = "/opt/project";
const workspace = "/workspace";
const within = (path, parent) => path.startsWith(parent + sep);

async function readInput() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
    if (chunk.at(-1) === 10) break;
  }
  process.stdin.destroy();
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

// The image holds the dependencies read-only. Workspace packages must resolve to the candidate's sources.
function link(from, to) {
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from)) {
    const source = join(from, name);
    if (name.startsWith("@")) { link(source, join(to, name)); continue; }
    const real = realpathSync(source);
    const target = within(real, join(installed, "node_modules")) || name.startsWith(".") ? real : join(workspace, relative(installed, real));
    symlinkSync(target, join(to, name));
  }
}

function linkDependencies(folder = installed) {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const path = join(folder, entry.name);
    if (entry.name === "node_modules") link(path, join(workspace, relative(installed, path)));
    else linkDependencies(path);
  }
}

try {
  const { files, argv } = await readInput();
  for (const { path, mode, data } of files) {
    const target = join(workspace, path);
    if (!within(target, workspace)) throw new Error("Invalid project path");
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, Buffer.from(data, "base64"), { flag: "wx", mode: mode === "100755" ? 0o755 : 0o644 });
  }
  linkDependencies();
  mkdirSync("/tmp/home");
  const child = spawn(argv[0], argv.slice(1), {
    cwd: workspace, stdio: ["ignore", "inherit", "inherit"],
    env: { PATH: process.env.PATH, HOME: "/tmp/home", LANG: "C.UTF-8", CI: "1", NO_COLOR: "1" },
  });
  child.on("error", (error) => { console.error(error.message); process.exitCode = 97; });
  // A candidate that is killed by a signal fails its check.
  child.on("close", (code) => { process.exitCode ??= code ?? 1; });
} catch (error) {
  console.error(`Could not prepare the check workspace: ${error.message}`);
  process.exitCode = 97;
}
