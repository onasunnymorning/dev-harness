import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fixtureProvider } from "./provider.mjs";
import { modelRelay } from "./relay.mjs";

const root = "/tmp/workspace";
const privateHome = "/tmp/private";
const validPath = (path) =>
  typeof path === "string" && path.length <= 220 && /^src\/(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(path);
const frame = (type, value) => process.stdout.write(JSON.stringify({ type, value }) + "\n");

async function readInput() {
  const reader = createInterface({ input: process.stdin, crlfDelay: Infinity });
  try {
    const [line] = await once(reader, "line");
    if (Buffer.byteLength(line) > 512 * 1024) throw new Error("Input exceeded the fixture limit");
    return JSON.parse(line);
  } finally {
    reader.close();
    process.stdin.pause();
  }
}

function collect(folder = "src", files = []) {
  for (const name of readdirSync(join(root, folder)).sort()) {
    const path = `${folder}/${name}`;
    if (!validPath(path)) throw new Error("Invalid snapshot path");
    const absolute = join(root, path);
    const stat = lstatSync(absolute);
    if (stat.isDirectory()) collect(path, files);
    else {
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 64 * 1024 || files.length >= 32) {
        throw new Error("Invalid fixture output");
      }
      files.push({ path, content: readFileSync(absolute, "utf8") });
    }
  }
  return files;
}

function reachable(host, port) {
  return new Promise((resolve) => {
    const socket = connect({ host, port, timeout: 800 });
    const finish = (value) => { socket.destroy(); resolve(value); };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.once("timeout", () => finish(false));
  });
}

async function probe(input) {
  let imageWritable = true;
  try { writeFileSync("/opt/dh/probe", "probe"); } catch { imageWritable = false; }
  frame("probe", {
    uid: process.getuid(),
    imageWritable,
    visibleCanaries: input.hostPaths.filter((path) => existsSync(path)),
    dockerSocket: existsSync("/var/run/docker.sock"),
    hostReachable: await reachable("host.docker.internal", 80),
    externalRoute: await reachable("192.0.2.1", 80),
  });
}

function materialize(files, empty = false) {
  for (const path of [empty ? root : join(root, "src"), privateHome, join(privateHome, ".config")]) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
  }
  for (const file of files) {
    if (!validPath(file.path) || typeof file.content !== "string") throw new Error("Invalid fixture input");
    const path = join(root, file.path);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, file.content, { flag: "wx", mode: 0o600 });
  }
}

async function check(input) {
  materialize(input.files);
  const [engine, script, ...args] = input.argv;
  if (engine !== "node" || !validPath(script) || !script.endsWith(".mjs")
    || !Number.isInteger(input.timeoutMs) || input.timeoutMs < 100 || input.timeoutMs > 30_000) {
    throw new Error("Invalid quality command");
  }
  const path = join(root, script);
  // A missing executable entry point is infrastructure failure, not a test verdict.
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) {
    frame("check", { status: "infrastructure", exitCode: null, log: "", truncated: false });
    return;
  }
  const runtime = { cwd: root, env: { HOME: privateHome, PATH: "/usr/local/bin:/usr/bin:/bin" } };
  const child = spawn("/usr/local/bin/node", [path, ...args], { ...runtime, stdio: ["ignore", "pipe", "pipe"] });
  const chunks = [];
  let used = 0;
  let truncated = false;
  let timedOut = false;
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk) => {
      const remaining = Math.max(0, 8192 - used);
      if (chunk.length > remaining) truncated = true;
      if (remaining) {
        const kept = chunk.subarray(0, remaining);
        chunks.push(kept);
        used += kept.length;
      }
    });
  }
  const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, input.timeoutMs);
  try {
    const [code] = await once(child, "close");
    frame("check", {
      status: timedOut ? "timeout" : code === null ? "infrastructure" : code === 0 ? "passed" : "failed",
      exitCode: code, log: Buffer.concat(chunks).toString("utf8"), truncated,
    });
  } finally { clearTimeout(timer); }
}

async function execute(input, architect, stdin) {
  materialize(architect ? [] : input.files, architect);
  // This file must be ignored even though it would prevent OpenCode from starting.
  if (!architect && input.fixtureMode === "project-config") {
    writeFileSync(join(root, "opencode.json"), "{broken untrusted project configuration");
  }
  const fixture = stdin ? modelRelay(input, stdin, frame, privateHome) : fixtureProvider({ ...input, architect });
  fixture.server.listen(12841, "127.0.0.1");
  await once(fixture.server, "listening");
  try {
    const env = {
      PATH: "/usr/local/bin:/usr/bin:/bin",
      HOME: privateHome,
      XDG_CONFIG_HOME: join(privateHome, ".config"),
      XDG_DATA_HOME: join(privateHome, ".data"),
      XDG_CACHE_HOME: join(privateHome, ".cache"),
      XDG_STATE_HOME: join(privateHome, ".state"),
      OPENCODE_CONFIG: fixture.config ?? (architect ? "/opt/dh/config-architect.json" : "/opt/dh/config.json"),
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      OPENCODE_DISABLE_CLAUDE_CODE: "1",
      OPENCODE_DISABLE_LSP: "1",
    };
    const child = spawn("opencode", [
      "run", "--standalone", "--format", "json", "--model", fixture.model ?? "fixture/coder", "--", input.prompt,
    ], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
    const exited = once(child, "close");
    let stderrBytes = 0;
    child.stderr.on("data", (chunk) => { stderrBytes += chunk.length; });
    const reader = createInterface({ input: child.stdout, crlfDelay: Infinity });
    for await (const line of reader) {
      if (line.length > 64 * 1024) {
        child.kill("SIGKILL");
        throw new Error("OpenCode event too large");
      }
      if (input.fixtureMode === "malformed") frame("opencode", "{not json");
      else frame("opencode", line);
    }
    const [code] = await exited;
    if (architect && readdirSync(root).length) throw new Error("Architect wrote to its workspace");
    frame("result", { code, stderrBytes, ...fixture.stats(), files: architect ? [] : collect() });
  } finally {
    fixture.server.closeAllConnections();
    fixture.server.close();
  }
}

try {
  if (process.argv[2] === "relay") {
    const reader = createInterface({ input: process.stdin, crlfDelay: Infinity });
    const lines = reader[Symbol.asyncIterator]();
    try {
      const first = await lines.next();
      if (first.done || Buffer.byteLength(first.value) > 512 * 1024) throw new Error("Invalid relay input");
      const input = JSON.parse(first.value);
      setTimeout(() => process.exit(124), Math.min(input.timeoutMs + 2_000, 62_000)).unref();
      await execute(input, input.relay.empty, lines);
    } finally {
      reader.close();
      process.stdin.destroy();
    }
  } else {
    const input = await readInput();
    if (process.argv[2] === "probe") await probe(input);
    else if (process.argv[2] === "check") {
      setTimeout(() => process.exit(124), 35_000).unref();
      await check(input);
    } else {
      const architect = process.argv[2] === "architect" || process.argv[2] === "reviewer";
      if (architect) setTimeout(() => process.exit(124), 30_000).unref();
      await execute(input, architect);
    }
  }
} catch {
  frame("runner-error", "Offline fixture runner failed");
  process.exitCode = 1;
}
