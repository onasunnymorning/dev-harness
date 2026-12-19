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
  const activeInterfaces = readdirSync("/sys/class/net").filter((name) => {
    const flags = `/sys/class/net/${name}/flags`;
    return existsSync(flags) && (Number(readFileSync(flags, "utf8").trim()) & 1) !== 0;
  }).sort();
  frame("probe", {
    uid: process.getuid(),
    imageWritable,
    visibleCanaries: input.hostPaths.filter((path) => existsSync(path)),
    dockerSocket: existsSync("/var/run/docker.sock"),
    activeInterfaces,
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

async function verify(input, lines) {
  materialize(input.files);
  const [engine, script, ...args] = input.argv;
  if (engine !== "node" || !validPath(script) || !script.endsWith(".mjs")) {
    throw new Error("Invalid quality command");
  }
  const { default: check } = await import(join(root, script));
  if (typeof check !== "function") throw new Error("Approved verifier must export a check function");
  let waiting = false;
  async function request(value) {
    if (waiting) throw new Error("Verifier calls must run sequentially");
    waiting = true;
    try {
      frame("observation", value);
      const next = await lines.next();
      if (next.done) throw new Error("Missing host observation");
      return JSON.parse(next.value);
    } finally { waiting = false; }
  }

  const chunks = [];
  let used = 0;
  let truncated = false;
  const log = (message) => {
    const bytes = Buffer.from(`${message}\n`);
    const kept = bytes.subarray(0, 8192 - used);
    if (kept.length < bytes.length) truncated = true;
    if (kept.length) chunks.push(kept);
    used += kept.length;
  };
  let passed = false;
  try {
    await check({
      args, log,
      read: (path) => request({ kind: "read", path }),
      run: (path, stdin) => request({ kind: "script", path, stdin }),
      call: (path, name, args) => request({ kind: "export", path, name, args }),
    });
    passed = true;
  } catch (error) {
    log(error instanceof Error ? error.message : "Required check failed");
  }
  frame("verdict", { passed, log: Buffer.concat(chunks).toString("utf8"), truncated });
  process.exitCode = passed ? 0 : 1;
}

async function runCandidate(input) {
  materialize(input.files);
  const { path, kind } = input.request;
  if (!validPath(path) || !path.endsWith(".mjs")) throw new Error("Invalid candidate entry point");
  const entry = join(root, path);
  process.chdir(root);
  if (kind === "export") {
    const module = await import(entry);
    const exported = module[input.request.name];
    const result = typeof exported === "function" ? await exported(...input.request.args) : exported;
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } else if (kind === "script") {
    const child = spawn("/usr/local/bin/node", [entry], { stdio: ["pipe", "inherit", "inherit"] });
    child.stdin.on("error", () => {});
    child.stdin.end(input.request.stdin);
    const [code] = await once(child, "close");
    process.exitCode = code ?? 1;
  } else throw new Error("Invalid candidate call");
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
  const mode = process.argv[2];
  if (mode === "relay" || mode === "verify") {
    const reader = createInterface({ input: process.stdin, crlfDelay: Infinity });
    const lines = reader[Symbol.asyncIterator]();
    try {
      const first = await lines.next();
      if (first.done || Buffer.byteLength(first.value) > 512 * 1024) throw new Error("Invalid relay input");
      const input = JSON.parse(first.value);
      if (mode === "verify") await verify(input, lines);
      else {
        setTimeout(() => process.exit(124), Math.min(input.timeoutMs + 2_000, 62_000)).unref();
        await execute(input, input.relay.empty, lines);
      }
    } finally {
      reader.close();
      process.stdin.destroy();
    }
  } else {
    const input = await readInput();
    if (mode === "probe") await probe(input);
    else if (mode === "candidate") await runCandidate(input);
    else {
      const architect = mode === "architect" || mode === "reviewer";
      if (architect) setTimeout(() => process.exit(124), 30_000).unref();
      await execute(input, architect);
    }
  }
} catch {
  frame("runner-error", "Offline fixture runner failed");
  process.exitCode = 1;
}
