import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";
import { cli, invokeCli, tempDir, run, initWithAgent, serve } from "./harness.ts";

test("init issues only the named admin, even after a second attempt", (t) => {
  const dir = tempDir(t);
  const first = run("init", dir);
  assert.equal(first.status, 0, first.stderr);
  const credentials = JSON.parse(first.stdout);
  assert.deepEqual(Object.keys(credentials).sort(), ["adminToken", "workspace"]);
  assert.equal(credentials.workspace, "default");
  const again = run("init", dir);
  assert.equal(again.status, 1);
  assert.match(again.stderr, /already initialized/);
  assert.equal(again.stdout, "");
  assert.doesNotMatch(again.stderr, /inf8n_[\w-]{43}/);
  const list = invokeCli(["token", "list", "--data-dir", dir], { INF8N_TOKEN: credentials.adminToken });
  assert.equal(list.status, 0, list.stderr);
  assert.deepEqual(JSON.parse(list.stdout).tokens, [{ id: 1, name: "admin", role: "admin", grants: [] }]);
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
  const { adminToken } = JSON.parse(attempts.find(a => a.status === 0)!.output);
  const { url } = await serve(t, dir);
  const response = await fetch(`${url}/api/tokens`, {
    headers: { authorization: `Bearer ${adminToken}` },
  });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).tokens.map(({ name }: { name: string }) => name), ["admin"]);
});

test("serve refuses an uninitialized directory", (t) => {
  const dir = tempDir(t);
  const result = run("serve", dir);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /not initialized/);
  assert.equal(result.stdout, "");
  initWithAgent(dir);
});

test("serve exposes health on an ephemeral loopback port", async (t) => {
  const dir = tempDir(t);
  initWithAgent(dir);
  const { url } = await serve(t, dir);
  const response = await fetch(`${url}/health`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "ok" });
});

test("workspace listing rejects missing, malformed and unknown credentials", async (t) => {
  const dir = tempDir(t);
  const { agentToken } = initWithAgent(dir);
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
  const { adminToken, agentToken } = initWithAgent(dir);
  for (let i = 0; i < 2; i++) {
    const { url, stop } = await serve(t, dir);
    for (const [token, publish] of [[adminToken, true], [agentToken, false]] as const) {
      const response = await fetch(`${url}/api/workspaces`, {
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), {
        workspaces: [{ name: "default", access: "rw", publish, sdk: publish }],
        truncated: false, nextOffset: null,
      });
    }
    await stop();
    if (i === 0) assert.equal(run("init", dir).status, 1);
  }
});
