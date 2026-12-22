import assert from "node:assert/strict";
import { once } from "node:events";
import { request } from "node:http";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { init, invokeCli, serve, tempDir } from "./harness.ts";

function checkTokenList(list: { tokens: { id: number; role: string; grants: unknown[] }[] }, secrets: string[]) {
  for (const secret of secrets) assert.ok(!JSON.stringify(list).includes(secret));
  for (const item of list.tokens) assert.deepEqual(Object.keys(item).sort(), ["grants", "id", "role"]);
  return list.tokens;
}

async function setup(t: TestContext) {
  const dir = tempDir(t);
  const { adminToken: admin, agentToken: agent } = init(dir);
  let server = await serve(t, dir);
  function api(token: string, route: string, method = "GET", data?: unknown) {
    return fetch(server.url + "/api/" + route, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
  }
  async function restart() {
    await server.stop();
    server = await serve(t, dir);
  }
  return { dir, admin, agent, api, restart, get url() { return server.url; } };
}

test("only admins create workspaces; pagination counts visible workspaces only", async (t) => {
  const { api, admin, agent } = await setup(t);
  const create = (name: string, token = admin) => api(token, "workspaces", "POST", { name });
  assert.equal((await create("private", agent)).status, 403);
  for (const name of ["", " ", "bad/name", ".", "a\0b", "e\u0301"]) {
    assert.equal((await create(name)).status, 400);
  }
  assert.equal((await create("aaa")).status, 201);
  assert.equal((await create("aaa")).status, 409);
  assert.equal((await create("личное")).status, 201);
  const page = (token: string, offset: number) =>
    api(token, "workspaces?limit=1&offset=" + offset).then(r => r.json());
  assert.deepEqual(await page(agent, 0), {
    workspaces: [{ name: "default", access: "rw", publish: false }],
    truncated: false, nextOffset: null,
  });
  assert.deepEqual(await page(admin, 1), {
    workspaces: [{ name: "default", access: "rw", publish: true }],
    truncated: true, nextOffset: 2,
  });
  assert.equal((await page(admin, 2)).workspaces[0].name, "личное");
  assert.equal((await api(admin, "workspaces?limit=501")).status, 400);
  assert.equal((await api(agent, "tree?workspace=aaa")).status, 404);
});

test("token grants are atomic, deny by default and separate publish from write", async (t) => {
  const { api, admin, agent } = await setup(t);
  const issue = (role: string, grants: unknown[]) => api(admin, "tokens", "POST", { role, grants });
  const grant = { workspace: "default", access: "rw" };
  assert.equal((await api(agent, "tokens")).status, 403);
  assert.equal((await api(agent, "tokens", "POST", { role: "admin" })).status, 403);
  for (const bad of [
    issue("reader", [grant]), issue("admin", [grant]), issue("owner", []),
    issue("agent", [grant, grant]), issue("agent", [{ ...grant, access: "ro", publish: true }]),
    issue("agent", [{ ...grant, publish: "false" }]), issue("agent", [grant, { ...grant, workspace: "unknown" }]),
  ]) {
    assert.equal((await bad).status, 400);
  }
  assert.equal((await (await api(admin, "tokens")).json()).tokens.length, 2);
  await api(admin, "workspaces", "POST", { name: "work" });
  await api(admin, "workspaces", "POST", { name: "hidden" });
  const grants = [{ ...grant, publish: true }, { workspace: "work", access: "ro" }];
  const created = await issue("agent", [...grants, { workspace: "hidden", access: "none" }]);
  assert.equal(created.status, 201);
  const { id, token } = await created.json();
  assert.ok(token);
  assert.deepEqual((await (await api(token, "workspaces")).json()).workspaces, [
    { name: "default", access: "rw", publish: true }, { name: "work", access: "ro", publish: false },
  ]);
  assert.equal((await api(token, "files?workspace=work&path=x", "PUT", "no")).status, 403);
  assert.equal((await api(token, "files?workspace=default&path=x", "PUT", "ok")).status, 201);
  assert.equal((await api(token, "tree?workspace=hidden")).status, 404);
  const list = await (await api(admin, "tokens")).json();
  const entries = checkTokenList(list, [admin, agent, token]);
  assert.deepEqual(entries.find(entry => entry.id === id), {
    id, role: "agent", grants: [grants[0], { ...grants[1], publish: false }],
  });
  const reader = await (await issue("reader", [{ ...grant, access: "ro" }])).json();
  assert.equal((await api(reader.token, "files?workspace=default&path=x")).status, 200);
  assert.equal((await api(reader.token, "files?workspace=default&path=x&ifVersion=1", "DELETE")).status, 403);
});

test("revoked tokens stop working across restarts, IDs are not reused", async (t) => {
  const { admin, agent, api, restart } = await setup(t);
  const issue = () => api(admin, "tokens", "POST", { role: "admin" }).then(r => r.json());
  const other = await issue();
  const revoke = (caller: string) => api(caller, "tokens?id=" + other.id, "DELETE");
  assert.equal((await revoke(agent)).status, 403);
  assert.equal((await api(other.token, "tokens")).status, 200);
  assert.equal((await revoke(admin)).status, 200);
  assert.equal((await api(other.token, "workspaces")).status, 401);
  assert.equal((await api(other.token, "tokens")).status, 401);
  assert.equal((await api(other.token, "tokens", "DELETE")).status, 401);
  assert.equal((await api(other.token, "rules", "POST")).status, 401);
  assert.equal((await api(other.token, "workspaces?offset=-1")).status, 401);
  assert.equal((await api(other.token, "tree?workspace=default")).status, 401);
  assert.equal((await revoke(admin)).status, 404);
  const active = checkTokenList(await (await api(admin, "tokens")).json(), [admin, agent, other.token]);
  assert.equal(active.length, 2);
  const last = active.find(entry => entry.role === "admin");
  assert.ok(last);
  assert.equal((await api(admin, "tokens?id=" + last.id, "DELETE")).status, 409);
  await restart();
  assert.equal((await api(other.token, "files?workspace=default&path=a", "PUT", "no")).status, 401);
  assert.notEqual((await issue()).id, other.id);
});

test("local token CLI shares live permissions with REST and never lists secrets", async (t) => {
  const { dir, admin, agent, api } = await setup(t);
  const local = (caller: string, ...args: string[]) =>
    invokeCli(["token", ...args, "--data-dir", dir], { INF8N_TOKEN: caller });
  assert.equal(local(agent, "list").status, 1);
  const grants = [{ workspace: "default", access: "ro" }];
  const created = local(admin, "create", "--role", "reader", "--grants", JSON.stringify(grants));
  assert.equal(created.status, 0, created.stderr);
  const { token, id } = JSON.parse(created.stdout);
  assert.ok(!created.stderr.includes(token));
  const list = local(admin, "list");
  assert.equal(list.status, 0, list.stderr);
  const entries = checkTokenList(JSON.parse(list.stdout), [admin, agent, token]);
  assert.ok(entries.some(entry => entry.id === id));
  assert.equal((await api(token, "tree?workspace=default")).status, 200);
  assert.equal(local(agent, "revoke", String(id)).status, 1);
  const revoke = local(admin, "revoke", String(id));
  assert.equal(revoke.status, 0, revoke.stderr);
  assert.equal((await api(token, "tree?workspace=default")).status, 401);
});

test("workspace rules are atomic, segment-aware and apply to writes but not reads", async (t) => {
  const { api, admin, agent, restart } = await setup(t);
  const route = "rules?workspace=default";
  const rules = [
    { path: "sources", scope: "subtree", mode: "append-only" },
    { path: "sources/private", scope: "subtree", mode: "protected" },
    { path: "sources/private/inbox", scope: "subtree", mode: "append-only" },
    { path: "rules.md", scope: "exact", mode: "protected" },
  ];
  assert.equal((await api(agent, route, "PUT", { rules })).status, 403);
  assert.equal((await api(admin, route, "PUT", { rules })).status, 200);
  const invalid = { ...rules[0], path: "notes/../rules.md" };
  assert.equal((await api(admin, route, "PUT", { rules: [rules[0], invalid] })).status, 400);
  assert.equal((await api(admin, route, "PUT", { rules: [rules[0], rules[0]] })).status, 400);
  await restart();
  const configured = await (await api(admin, route)).json();
  assert.deepEqual(new Set(configured.rules), new Set(rules));
  const file = (path: string) => "files?workspace=default&path=" + encodeURIComponent(path);
  const put = (path: string) => api(agent, file(path), "PUT", "agent");
  for (const path of ["sources/private", "sources/private/inbox/a", "rules.md"]) {
    assert.equal((await put(path)).status, 403, path);
  }
  assert.equal((await put("rules.md/child")).status, 201);
  assert.equal((await api(agent, file("rules.md/child") + "&ifVersion=1", "DELETE")).status, 200);
  const saved = await (await api(admin, file("rules.md"), "PUT", "owner")).json();
  assert.equal((await api(agent, file("rules.md"))).status, 200);
  const update = file("rules.md") + "&ifVersion=" + saved.version;
  assert.equal((await api(agent, update, "PUT", "bad")).status, 403);
  assert.equal((await api(agent, update, "DELETE")).status, 403);
  const replacement = await api(admin, update, "PUT", "allowed");
  assert.equal(replacement.status, 200);
  const latest = (await replacement.json()).version;
  assert.equal((await api(admin, file("rules.md") + "&ifVersion=" + latest, "DELETE")).status, 200);
  for (const path of ["sources/a", "sources-old/a", "AGENTS.md", "capture/data"]) {
    const created = await put(path);
    assert.equal(created.status, 201);
    const target = file(path) + "&ifVersion=" + (await created.json()).version;
    const expected = path === "sources/a" ? 403 : 200;
    assert.equal((await api(agent, target, "PUT", "changed")).status, expected, path);
    if (path === "sources/a") {
      const amended = await api(admin, target, "PUT", "corrected");
      assert.equal(amended.status, 200);
      const deletion = file(path) + "&ifVersion=" + (await amended.json()).version;
      assert.equal((await api(admin, deletion, "DELETE")).status, 200);
    }
  }
  assert.equal((await api(admin, route, "PUT", { rules: [] })).status, 200);
  assert.deepEqual(await (await api(admin, route)).json(), { rules: [] });
});

test("CLI binary transfers obey per-workspace rules and do not expose hidden paths", async (t) => {
  const { api, admin, agent, url } = await setup(t);
  await api(admin, "workspaces", "POST", { name: "work" });
  const grants = ["default", "work"].map(workspace => ({ workspace, access: "rw" }));
  const issued = await api(admin, "tokens", "POST", { role: "agent", grants });
  const { token } = await issued.json();
  const rules = [
    { path: "sources", scope: "subtree", mode: "append-only" },
    { path: "rules.md", scope: "exact", mode: "protected" },
  ];
  assert.equal((await api(admin, "rules?workspace=default", "PUT", { rules })).status, 200);
  const local = tempDir(t);
  const source = join(local, "attachment");
  const dest = join(local, "copy");
  const bytes = Buffer.of(0xff, 0, 0x7f);
  writeFileSync(source, bytes);
  const path = "sources/тест.bin";
  const run = (bearer: string, ...args: string[]) =>
    invokeCli(args, { INF8N_URL: url, INF8N_TOKEN: bearer });
  for (const ws of ["default", "work"]) {
    const push = ["push", ws, source, path];
    const created = run(token, ...push);
    assert.equal(created.status, 0, created.stderr);
    const { version, type } = JSON.parse(created.stdout);
    assert.equal(type, "binary");
    const replace = run(token, ...push, "--if-version", String(version));
    assert.equal(replace.status, ws === "default" ? 1 : 0, ws);
    if (ws === "default") {
      assert.match(replace.stderr, /403.*FORBIDDEN/);
      const route = "files?workspace=default&path=" + encodeURIComponent(path) + "&ifVersion=" + version;
      assert.equal((await api(token, route, "DELETE")).status, 403);
    }
  }
  assert.equal(run(token, "push", "default", source, "rules.md").status, 1);
  assert.equal(run(token, "push", "work", source, "rules.md").status, 0);
  const denied = run(agent, "pull", "work", path, dest);
  assert.match(denied.stderr, /404.*NOT_FOUND/);
  assert.equal(existsSync(dest), false);
  assert.equal(run(agent, "pull", "default", path, dest).status, 0);
  assert.deepEqual(readFileSync(dest), bytes);
  assert.equal((await api(agent, "files?workspace=default&path=sources%2F..%2Fother", "PUT", "bad")).status, 400);
  assert.equal((await api(agent, "files?workspace=default&path=sources%2F%D1%82%D0%B5%D1%81%D1%82.bin&ifVersion=1", "PUT", "bad")).status, 403);
});

test("revoking a token during upload prevents the final write", async (t) => {
  const { api, admin, url } = await setup(t);
  const grant = { workspace: "default", access: "rw" };
  const issued = await api(admin, "tokens", "POST", { role: "agent", grants: [grant] });
  const { id, token } = await issued.json();
  const route = "files?workspace=default&path=inflight.bin";
  const upload = request(url + "/api/" + route, {
    method: "PUT",
    headers: { authorization: "Bearer " + token, expect: "100-continue" },
  });
  t.after(() => { upload.destroy(); });
  const response = once(upload, "response");
  upload.flushHeaders();
  await once(upload, "continue", { signal: AbortSignal.timeout(3000) });
  upload.write("part one");
  assert.equal((await api(admin, "tokens?id=" + id, "DELETE")).status, 200);
  upload.end("part two");
  const [result] = await response;
  result.resume();
  assert.equal(result.statusCode, 401);
  assert.equal((await api(admin, route)).status, 404);
  const next = await api(admin, route, "PUT", "first successful write");
  assert.equal((await next.json()).version, 1);
});
