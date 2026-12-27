import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { initWithAgent, serve, tempDir } from "./harness.ts";

test("container admin CLI uses REST, protects credentials and manages grants", async t => {
  const dir = tempDir(t);
  const home = tempDir(t);
  const { adminToken, agentToken } = initWithAgent(dir);
  const { url } = await serve(t, dir);
  function run(args: string[], input = "", env: NodeJS.ProcessEnv = {}) {
    const result = spawnSync(process.execPath, ["src/app/admin.ts", ...args], {
      env: { HOME: home, ...env }, input, encoding: "utf8", timeout: 5000,
    });
    assert.ok(!(result.stdout + result.stderr).includes(adminToken));
    return result;
  }
  function json(...args: string[]) {
    const result = run([...args, "--json"]);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  assert.match(run(["token", "create", "--help"]).stdout, /--rw research/);
  assert.match(run(["whoami"]).stderr, /login/);
  assert.equal(run(["login", url], adminToken + "\n").status, 0);
  assert.equal(statSync(join(home, ".config/inf8n/credentials.json")).mode & 0o777, 0o600);
  assert.equal(run(["login", url], agentToken).status, 1);
  assert.equal(json("whoami").role, "admin");
  assert.match(run(["whoami"], "", { INF8N_URL: "https://example.invalid" }).stderr, /login/);
  const agent = { INF8N_TOKEN: agentToken, INF8N_URL: url };
  assert.match(run(["token", "list"], "", agent).stderr, /403/);
  json("workspace", "create", "research");
  assert.match(run(["workspace", "list"]).stdout, /name: research/);
  assert.match(run(["workspace", "create", "research"]).stderr, /WORKSPACE_EXISTS/);
  const issued = json("token", "create", "analyst", "--role", "agent", "--rw", "research", "--publish", "research", "--sdk", "research", "--ro", "default");
  const list = run(["token", "list"]);
  assert.match(list.stdout, /default:ro, research:rw\+publish\+sdk/);
  assert.ok(!list.stdout.includes(issued.token));
  assert.deepEqual(json("tree", "research").files, []);
  assert.ok(Array.isArray(json("history", "--limit", "10").revisions));
  const id = String(issued.id);
  for (const flags of [[],["--publish","research"],["--sdk","research"],["--clear","--ro","default"]])
    assert.notEqual(run(["token","update",id,...flags]).status,0);
  assert.match(run(["token","update",id,"--clear"]).stdout,/name: analyst[\s\S]*grants: —/);
  assert.match(run(["token","update",id,"--rw","default","--publish","default","--sdk","default"]).stdout,/default:rw\+publish\+sdk/);
  assert.match(run(["audit","--event","token_update","--limit","1"]).stdout,/targetName.*analyst[\s\S]*More: --offset 1/);
  assert.equal(json("audit","--event","token_update","--status","ok").events.length,2);
  assert.equal(json("token", "revoke", String(issued.id)).revoked, true);
  assert.doesNotMatch(run(["token", "list"]).stdout, /analyst/);
  assert.deepEqual(json("workspace", "delete", "research"), { name: "research", deleted: true });
  assert.doesNotMatch(run(["workspace", "list"]).stdout, /research/);
  json("logout");
  assert.equal(run(["whoami"]).status, 1);
});
