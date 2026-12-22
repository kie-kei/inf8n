import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

function tempDir(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "inf8n-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function run(command: string, dir: string) {
  return spawnSync(process.execPath, [cli, command, "--data-dir", dir], {
    encoding: "utf8", timeout: 5000,
  });
}

function init(dir: string) {
  const result = run("init", dir);
  assert.equal(result.status, 0, result.stderr);
  const credentials = JSON.parse(result.stdout);
  assert.equal(credentials.workspace, "default");
  assert.match(credentials.adminToken, /^inf8n_[\w-]{43}$/);
  assert.match(credentials.agentToken, /^inf8n_[\w-]{43}$/);
  assert.notEqual(credentials.adminToken, credentials.agentToken);
  assert.doesNotMatch(result.stderr, /inf8n_[\w-]{43}/);
  return credentials as { adminToken: string; agentToken: string };
}

test("init issues two distinct credentials only once", (t) => {
  const dir = tempDir(t);
  init(dir);
  const again = run("init", dir);
  assert.equal(again.status, 1);
  assert.match(again.stderr, /already initialized/);
  assert.equal(again.stdout, "");
  assert.doesNotMatch(again.stderr, /inf8n_[\w-]{43}/);
});

test("concurrent init has one winner and only its credentials are issued", async (t) => {
  const dir = tempDir(t);
  const attempts = await Promise.all([0, 1].map(async () => {
    const child = spawn(process.execPath, [cli, "init", "--data-dir", dir]);
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
    const [status] = await once(child, "close");
    return { status, output };
  }));
  assert.deepEqual(attempts.map(a => a.status).sort(), [0, 1]);
  assert.equal(attempts.find(a => a.status === 1)?.output, "");
  const { adminToken, agentToken } = JSON.parse(attempts.find(a => a.status === 0)!.output);
  const { url } = await serve(t, dir);
  for (const token of [adminToken, agentToken]) {
    const response = await fetch(`${url}/api/workspaces`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(response.status, 200);
    await response.body?.cancel();
  }
});

test("serve refuses an uninitialized directory", (t) => {
  const dir = tempDir(t);
  const result = run("serve", dir);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /not initialized/);
  assert.equal(result.stdout, "");
  init(dir);
});

async function serve(t: TestContext, dir: string) {
  const child = spawn(process.execPath, [cli, "serve", "--data-dir", dir, "--port", "0"]);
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
  return { url, stop };
}

test("serve exposes health on an ephemeral loopback port", async (t) => {
  const dir = tempDir(t);
  init(dir);
  const { url } = await serve(t, dir);
  const response = await fetch(`${url}/health`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "ok" });
});

test("workspace listing rejects missing, malformed and unknown credentials", async (t) => {
  const dir = tempDir(t);
  const { agentToken } = init(dir);
  const { url } = await serve(t, dir);
  for (const authorization of ["", `Basic ${agentToken}`, `Bearer ${agentToken}x`, "Bearer invalid"]) {
    const response = await fetch(`${url}/api/workspaces`, {
      headers: authorization ? { authorization } : {},
    });
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("www-authenticate"), "Bearer");
    assert.deepEqual(await response.json(), { error: "UNAUTHORIZED" });
  }
});

test("both credentials retain their original grants after restart and rejected init", async (t) => {
  const dir = tempDir(t);
  const { adminToken, agentToken } = init(dir);
  for (let i = 0; i < 2; i++) {
    const { url, stop } = await serve(t, dir);
    for (const [token, publish] of [[adminToken, true], [agentToken, false]] as const) {
      const response = await fetch(`${url}/api/workspaces`, {
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), {
        workspaces: [{ name: "default", access: "rw", publish }],
      });
    }
    await stop();
    if (i === 0) assert.equal(run("init", dir).status, 1);
  }
});
