import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

function tempDir(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "inf8n-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Shift wall time in the CLI subprocess and its workers without changing product TTLs.
export function serverClock(t: TestContext) {
  const path = join(tempDir(t), "clock");
  const shift = (ms: number) => writeFileSync(path,String(ms));
  shift(0);
  const preload = `import { readFileSync } from "node:fs";
    const now = Date.now;
    Date.now = () => now() + Number(readFileSync(${JSON.stringify(path)}, "utf8"));`;
  return {shift, env: {NODE_OPTIONS: "--import=data:text/javascript," + encodeURIComponent(preload)}};
}

export function invokeCli(args: string[], env: NodeJS.ProcessEnv = {}, input?: string) {
  return spawnSync(process.execPath, [cli, ...args], {
    env: { ...process.env, ...env }, input, encoding: "utf8", timeout: 15000, maxBuffer: 2 * 1024 * 1024,
  });
}

function run(command: string, dir: string) {
  return invokeCli([command, "--data-dir", dir]);
}

function initWithAgent(dir: string) {
  const result = run("init", dir);
  assert.equal(result.status, 0, result.stderr);
  const credentials = JSON.parse(result.stdout);
  assert.equal(credentials.workspace, "default");
  assert.match(credentials.adminToken, /^inf8n_[\w-]{43}$/);
  assert.doesNotMatch(result.stderr, /inf8n_[\w-]{43}/);
  const { adminToken } = credentials;
  const issued = invokeCli([
    "token", "create", "--data-dir", dir, "--role", "agent", "--name", "agent",
    "--grants", JSON.stringify([{ workspace: "default", access: "rw" }]),
  ], { INF8N_TOKEN: adminToken });
  assert.equal(issued.status, 0, issued.stderr);
  const { token: agentToken } = JSON.parse(issued.stdout);
  assert.match(agentToken, /^inf8n_[\w-]{43}$/);
  assert.notEqual(adminToken, agentToken);
  return { adminToken, agentToken } as { adminToken: string; agentToken: string };
}

async function serve(t: TestContext, dir: string, env: NodeJS.ProcessEnv = {}) {
  const child = spawn(process.execPath, [cli, "serve", "--data-dir", dir, "--port", "0"], {
    env: { ...process.env, ...env },
  });
  let errors = "";
  child.stderr.setEncoding("utf8").on("data", (text) => { errors += text; });
  const closed = once(child, "close");
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  };
  t.after(stop);
  const lines = createInterface({ input: child.stdout });
  const [line] = await Promise.race([
    once(lines, "line", { signal: AbortSignal.timeout(5000) }),
    closed.then(() => { throw new Error(`Server exited before listening: ${errors}`); }),
  ]);
  const { url } = JSON.parse(line);
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
  const crash = async () => {
    child.kill("SIGKILL");
    await closed;
  };
  return { url, stop, crash };
}

export { cli, tempDir, run, initWithAgent, serve };
