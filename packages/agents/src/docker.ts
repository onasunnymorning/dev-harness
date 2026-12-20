import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

export const fixtureImage = "dev-harness-e03:opencode-2.5.1";
const label = "io.dev-harness.e03.workspace";
const maxOutput = 512 * 1024;
// The relay accepts request bodies up to 192 KiB. Leave room for the frame around them.
const relayFrame = 200 * 1024;
const exec = promisify(execFile);
export const environmentLabel = "io.dev-harness.project.environment";
export const projectImage = (digest: string) => `dev-harness-project:${digest.slice(0, 32)}`;

export class DockerFixture {
  private readonly config = mkdtempSync(join(tmpdir(), "dh-e03-docker-"));
  private readonly args: string[];
  private readonly env = { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin" };

  constructor() {
    const socket = process.platform === "darwin" ? join(homedir(), ".docker/run/docker.sock") : "/var/run/docker.sock";
    this.args = ["--config", this.config, "--host", `unix://${socket}`];
  }

  close(): void {
    rmSync(this.config, { recursive: true, force: true });
  }

  private async docker(args: string[]): Promise<string> {
    const result = await exec("docker", [...this.args, ...args], {
      env: this.env, timeout: 12_000, maxBuffer: 32_768,
    });
    return result.stdout.trim();
  }

  private name(workspace: string): string {
    if (!/^[a-f0-9]{64}$/.test(workspace)) throw new Error("Invalid fixture workspace identity");
    return `dh-e03-${workspace.slice(0, 32)}`;
  }

  async find(workspace: string): Promise<string | undefined> {
    const ids = await this.docker(["container", "ls", "-aq", "--no-trunc", "--filter", `name=^/${this.name(workspace)}$`]);
    if (!ids) return undefined;
    if (!/^[a-f0-9]{64}$/.test(ids)
      || await this.docker(["container", "inspect", "--format", `{{index .Config.Labels "${label}"}}`, ids]) !== workspace) {
      throw new Error("Fixture container ownership could not be verified");
    }
    return ids;
  }

  async remove(workspace: string, id: string): Promise<void> {
    // Never target a name that could have been assigned to a replacement container.
    if (await this.find(workspace) !== id) throw new Error("Fixture container changed before reconciliation");
    await this.docker(["container", "rm", "--force", id]);
    if (await this.find(workspace)) throw new Error("Fixture container cleanup could not be confirmed");
  }

  async running(id: string): Promise<boolean> {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("Invalid fixture container ID");
    return await this.docker(["container", "inspect", "--format", "{{.State.Running}}", id]) === "true";
  }

  async networkMode(id: string): Promise<string> {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("Invalid fixture container ID");
    return this.docker(["container", "inspect", "--format", "{{.HostConfig.NetworkMode}}", id]);
  }

  async exited(id: string, code: number): Promise<boolean> {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("Invalid fixture container ID");
    const state = await this.docker(["container", "inspect", "--format", "{{.State.Status}} {{.State.ExitCode}} {{.State.OOMKilled}}", id]);
    return state === `exited ${code} false`;
  }

  async create(workspace: string, mode: "implementer" | "probe" | "architect" | "reviewer" | "verify" | "candidate" | "relay" = "implementer"): Promise<string> {
    const image = await this.docker(["image", "inspect", "--format", "{{.Id}}", fixtureImage]);
    if (!/^sha256:[a-f0-9]{64}$/.test(image)) throw new Error("Invalid fixture image ID");
    const id = await this.docker([
      "container", "create", "--interactive", "--init", "--pull=never", "--platform=linux/arm64",
      "--name", this.name(workspace), "--label", `${label}=${workspace}`,
      "--network=none", "--read-only", "--user=1000:1000", "--cap-drop=ALL",
      "--security-opt=no-new-privileges", "--memory=768m", "--cpus=1", "--pids-limit=96",
      "--tmpfs=/tmp:rw,nosuid,nodev,size=64m,mode=1777",
      "--log-driver=none",
      image, ...(mode === "implementer" ? [] : [mode]),
    ]);
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("Invalid fixture container ID");
    return id;
  }

  /** Return the ID of the prepared check image, or undefined when it has not been built. */
  async projectImage(digest: string): Promise<string | undefined> {
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid project environment");
    const id = await this.docker(["image", "ls", "--quiet", "--no-trunc", "--filter", `reference=${projectImage(digest)}`]);
    if (!id) return undefined;
    if (!/^sha256:[a-f0-9]{64}$/.test(id)
      || await this.docker(["image", "inspect", "--format", `{{index .Config.Labels "${environmentLabel}"}}`, id]) !== digest) {
      throw new Error("The project check image does not match its environment");
    }
    return id;
  }

  /** Create an offline container for a project's own commands. Only its two memory-backed folders are writable. */
  async createProject(workspace: string, image: string): Promise<string> {
    const id = await this.docker([
      "container", "create", "--interactive", "--init", "--pull=never", "--platform=linux/arm64",
      "--name", this.name(workspace), "--label", `${label}=${workspace}`,
      "--network=none", "--read-only", "--user=1000:1000", "--cap-drop=ALL",
      "--security-opt=no-new-privileges", "--memory=3g", "--memory-swap=3g", "--cpus=4", "--pids-limit=512",
      "--tmpfs=/workspace:rw,nosuid,nodev,size=1g,mode=1777", "--tmpfs=/tmp:rw,nosuid,nodev,size=512m,mode=1777",
      "--log-driver=none", image,
    ]);
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("Invalid fixture container ID");
    return id;
  }

  /** Send one JSON input and pass on raw output. The exit code here is the client's. Confirm it with `exited`. */
  async stream(id: string, payload: unknown, signal: AbortSignal, onOutput: (chunk: Buffer) => void): Promise<number> {
    signal.throwIfAborted();
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("Invalid fixture container ID");
    const child = spawn("docker", [...this.args, "container", "start", "-ai", id], {
      env: this.env, stdio: ["pipe", "pipe", "pipe"], signal, killSignal: "SIGKILL",
    });
    child.stdout.on("data", onOutput);
    child.stderr.on("data", onOutput);
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(payload) + "\n");
    const [code] = await once(child, "close");
    signal.throwIfAborted();
    if (typeof code !== "number") throw new Error("Docker attachment ended without a status");
    return code;
  }

  capture(id: string, payload: unknown, signal: AbortSignal): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    signal.throwIfAborted();
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("Invalid fixture container ID");
    const input = JSON.stringify(payload) + "\n";
    if (Buffer.byteLength(input) > maxOutput) throw new Error("Fixture input too large");
    return new Promise((resolve, reject) => {
      const child = execFile("docker", [...this.args, "container", "start", "-ai", id], {
        env: this.env, signal, encoding: "utf8", maxBuffer: 8192, killSignal: "SIGKILL",
      }, (error, stdout, stderr) => {
        if (signal.aborted) reject(signal.reason);
        else if (!error) resolve({ exitCode: 0, stdout, stderr });
        else if (typeof error.code === "number") resolve({ exitCode: error.code, stdout, stderr });
        else reject(error);
      });
      child.stdin?.on("error", () => {});
      child.stdin?.end(input);
    });
  }

  async attach(
    id: string, payload: unknown, signal: AbortSignal,
    onLine: (line: string) => unknown, duplex = false, modelRequests = 0,
  ): Promise<number> {
    signal.throwIfAborted();
    const input = JSON.stringify(payload) + "\n";
    if (Buffer.byteLength(input) > maxOutput) throw new Error("Fixture input too large");
    const child = spawn("docker", [...this.args, "container", "start", "-ai", id], {
      env: this.env, stdio: ["pipe", "pipe", "pipe"],
    });
    const closed = once(child, "close");
    void closed.catch(() => {});
    const abort = () => child.kill("SIGKILL");
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    let bytes = 0;
    let overflow = false;
    // Every model request repeats the whole conversation, so the allowance grows with the approved request count.
    const limit = maxOutput + modelRequests * relayFrame;
    const account = (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > limit) {
        overflow = true;
        abort();
      }
    };
    child.stdout.on("data", account);
    child.stderr.on("data", account);
    child.stdin.on("error", () => {});
    if (duplex) child.stdin.write(input);
    else child.stdin.end(input);
    try {
      for await (const line of lines) {
        if (overflow || signal.aborted) break;
        const response = await onLine(line);
        if (duplex && response !== undefined && !signal.aborted) {
          const reply = JSON.stringify(response) + "\n";
          if (Buffer.byteLength(reply) > maxOutput) throw new Error("Fixture response too large");
          if (!child.stdin.write(reply)) await once(child.stdin, "drain", { signal });
        }
      }
    } catch (error) {
      abort();
      await closed;
      throw error;
    } finally {
      lines.close();
      signal.removeEventListener("abort", abort);
    }
    const [code] = await closed;
    signal.throwIfAborted();
    if (overflow) throw new Error("Fixture output exceeded its limit");
    if (typeof code !== "number") throw new Error("Docker attachment ended without a status");
    return code;
  }
}
