import assert from "node:assert/strict";
import { once } from "node:events";
import { request } from "node:http";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { sdkServer } from "./sdk-harness.ts";
import { initWithAgent, invokeCli, serve, tempDir } from "./harness.ts";

test("only admins can delete an empty workspace; reuse isolates history, links and grants", async t => {
  const server = await sdkServer(t);
  const { api, start, agent } = server;
  const remove = (token?: string) => api("workspaces?name=default", "DELETE", undefined, token);
  assert.equal((await remove(agent)).status, 403);
  assert.equal((await api("workspaces", "DELETE")).status, 400);
  const { run } = await start();
  await run('sdk.write("default","nested/doc.md",""); sdk.commit("empty file")');
  const denied = await remove();
  assert.equal(denied.status, 409);
  assert.equal((await denied.json()).error, "WORKSPACE_NOT_EMPTY");
  const link = await (await api("publish","POST",{workspace:"default",path:"nested/doc.md",rev:1})).json();
  assert.equal((await fetch(server.url + link.url)).status, 200);
  await run('sdk.delete("default","nested/doc.md"); sdk.commit("clear")');
  await run('sdk.write("default","draft","pending")');
  assert.equal((await remove()).status, 200);
  assert.equal((await remove()).status, 404);
  assert.equal((await fetch(server.url + link.url)).status, 404);
  assert.deepEqual((await (await api("workspaces")).json()).workspaces, []);
  assert.equal((await api("workspaces","POST",{name:"default"})).status, 201);
  await run('sdk.commit("stale")', "OCC_CONFLICT");
  await server.restart();
  assert.equal((await api("tree?workspace=default","GET",undefined,agent)).status, 404);
  assert.equal((await api("files?workspace=default&path=nested/doc.md&rev=1")).status, 404);
  assert.equal((await (await api("revisions/1")).json()).changes[0].workspace, "default");
  const rollback = await api("rollback","POST",{targetRev:1,expectedHead:2});
  assert.equal((await rollback.json()).error, "NO_CHANGES");
});

function checkTokenList(list: { tokens: { id: number; name: string; role: string; grants: unknown[] }[] }, secrets: string[]) {
  for (const secret of secrets) assert.ok(!JSON.stringify(list).includes(secret));
  for (const item of list.tokens) assert.deepEqual(Object.keys(item).sort(), ["grants", "id", "name", "role"]);
  return list.tokens;
}

async function setup(t: TestContext) {
  const dir = tempDir(t);
  const { adminToken: admin, agentToken: agent } = initWithAgent(dir);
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
    workspaces: [{ name: "default", access: "rw", publish: false, sdk: false }],
    truncated: false, nextOffset: null,
  });
  assert.deepEqual(await page(admin, 1), {
    workspaces: [{ name: "default", access: "rw", publish: true, sdk: true }],
    truncated: true, nextOffset: 2,
  });
  assert.equal((await page(admin, 2)).workspaces[0].name, "личное");
  assert.equal((await api(admin, "workspaces?limit=501")).status, 400);
  assert.equal((await api(agent, "tree?workspace=aaa")).status, 404);
});

test("REST requires a complete 1–64 character token name and preserves names across restart", async (t) => {
  const { api, admin, agent, restart } = await setup(t);
  const issue = (role: string, name: unknown) => api(admin, "tokens", "POST", { role, name });
  for (const name of [undefined, null, 1, "", "a".repeat(65), " a", "a ", "a b", "A", "я", "a.b", "a\n", "a\0"]) {
    assert.equal((await issue("agent", name)).status, 400, JSON.stringify(name));
  }
  const names = ["x", "z".repeat(64), "reader_1-2"];
  for (const [index, role] of ["admin", "agent", "reader"].entries()) {
    assert.equal((await issue(role, names[index])).status, 201);
  }
  await restart();
  const entries = checkTokenList(await (await api(admin, "tokens")).json(), [admin, agent]);
  assert.deepEqual(entries.map(entry => entry.name), ["admin", "agent", ...names]);
});

test("concurrent issuance reserves one name across roles and workspaces, even after revocation", async (t) => {
  const { api, admin, agent, restart } = await setup(t);
  assert.equal((await api(admin, "workspaces", "POST", { name: "work" })).status, 201);
  const reader = { name: "shared", role: "reader", grants: [{ workspace: "work", access: "ro" }] };
  const writer = { name: "shared", role: "agent", grants: [{ workspace: "default", access: "rw" }] };
  const results = await Promise.all([
    api(admin, "tokens", "POST", writer),
    api(admin, "tokens", "POST", reader),
  ]);
  assert.deepEqual(results.map(r => r.status).sort(), [201, 409]);
  const winner = await results.find(r => r.status === 201)!.json();
  const names = async () => checkTokenList(await (await api(admin, "tokens")).json(),
    [admin, agent, winner.token]).map(entry => entry.name);
  assert.deepEqual(await names(), ["admin", "agent", "shared"]);
  assert.equal((await api(admin, "tokens?id=" + winner.id, "DELETE")).status, 200);
  await restart();
  assert.equal((await api(admin, "tokens", "POST", { name: "shared", role: "admin" })).status, 409);
  assert.deepEqual(await names(), ["admin", "agent"]);
});

test("CLI requires a valid unused name for every role and issues no credentials on failure", async (t) => {
  const { dir, api, admin, agent } = await setup(t);
  const create = (role: string, ...args: string[]) =>
    invokeCli(["token", "create", "--data-dir", dir, "--role", role, ...args], { INF8N_TOKEN: admin });
  for (const role of ["admin", "agent", "reader"]) {
    const missing = create(role);
    assert.equal(missing.status, 1);
    assert.equal(missing.stdout, "");
  }
  for (const name of ["", "Admin", "a".repeat(65), "admin", "agent"]) {
    const rejected = create("reader", "--name", name);
    assert.equal(rejected.status, 1);
    assert.equal(rejected.stdout, "");
    assert.doesNotMatch(rejected.stderr, /inf8n_[\w-]{43}/);
  }
  const created = create("admin", "--name", "another-admin");
  assert.equal(created.status, 0, created.stderr);
  const { token } = JSON.parse(created.stdout);
  const entries = checkTokenList(await (await api(token, "tokens")).json(), [admin, agent, token]);
  assert.deepEqual(entries.map(entry => entry.name), ["admin", "agent", "another-admin"]);
});

test("token grants are atomic, deny by default and separate publish from write", async (t) => {
  const { api, admin, agent } = await setup(t);
  const issue = (role: string, grants: unknown[]) => api(admin, "tokens", "POST", { name: `test-${role}`, role, grants });
  const grant = { workspace: "default", access: "rw" };
  assert.equal((await api(agent, "tokens")).status, 403);
  assert.equal((await api(agent, "tokens", "POST", { name: "other", role: "admin" })).status, 403);
  for (const bad of [
    issue("reader", [grant]), issue("reader", [{ ...grant, access: "ro", sdk: true }]), issue("admin", [grant]), issue("owner", []),
    issue("agent", [grant, grant]), issue("agent", [{ ...grant, access: "ro", publish: true }]),
    issue("agent", [{ ...grant, access: "ro", sdk: true }]), issue("agent", [{ ...grant, access: "none", sdk: true }]),
    issue("agent", [{ ...grant, publish: "false" }]), issue("agent", [{ ...grant, sdk: "false" }]),
    issue("agent", [grant, { ...grant, workspace: "unknown" }]),
  ]) {
    assert.equal((await bad).status, 400);
  }
  assert.equal((await (await api(admin, "tokens")).json()).tokens.length, 2);
  await api(admin, "workspaces", "POST", { name: "work" });
  await api(admin, "workspaces", "POST", { name: "hidden" });
  const grants = [{ ...grant, publish: true, sdk: true }, { workspace: "work", access: "ro" }];
  const created = await issue("agent", [...grants, { workspace: "hidden", access: "none" }]);
  assert.equal(created.status, 201);
  const { id, token } = await created.json();
  assert.ok(token);
  assert.deepEqual((await (await api(token, "workspaces")).json()).workspaces, [
    { name: "default", access: "rw", publish: true, sdk: true }, { name: "work", access: "ro", publish: false, sdk: false },
  ]);
  assert.equal((await api(token, "files?workspace=work&path=x", "PUT", "no")).status, 403);
  assert.equal((await api(token, "files?workspace=default&path=x", "PUT", "ok")).status, 201);
  assert.equal((await api(token, "tree?workspace=hidden")).status, 404);
  const list = await (await api(admin, "tokens")).json();
  const entries = checkTokenList(list, [admin, agent, token]);
  assert.deepEqual(entries.find(entry => entry.id === id), {
    id, name: "test-agent", role: "agent", grants: [grants[0], { ...grants[1], publish: false, sdk: false }],
  });
  const reader = await (await issue("reader", [{ ...grant, access: "ro" }])).json();
  assert.equal((await api(reader.token, "files?workspace=default&path=x")).status, 200);
  assert.equal((await api(reader.token, "files?workspace=default&path=x&ifVersion=1", "DELETE")).status, 403);
});

test("revoked tokens stop working across restarts, IDs are not reused", async (t) => {
  const { admin, agent, api, restart } = await setup(t);
  const issue = (name: string) => api(admin, "tokens", "POST", { name, role: "admin" }).then(r => r.json());
  const other = await issue("other");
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
  const next = await issue("next");
  assert.ok(next.token);
  assert.notEqual(next.id, other.id);
});

test("local token CLI shares live permissions with REST and never lists secrets", async (t) => {
  const { dir, admin, agent, api } = await setup(t);
  const local = (caller: string, ...args: string[]) =>
    invokeCli(["token", ...args, "--data-dir", dir], { INF8N_TOKEN: caller });
  assert.equal(local(agent, "list").status, 1);
  const grants = [{ workspace: "default", access: "ro" }];
  const created = local(admin, "create", "--name", "local", "--role", "reader", "--grants", JSON.stringify(grants));
  assert.equal(created.status, 0, created.stderr);
  const { token, id } = JSON.parse(created.stdout);
  assert.ok(!created.stderr.includes(token));
  const list = local(admin, "list");
  assert.equal(list.status, 0, list.stderr);
  const entries = checkTokenList(JSON.parse(list.stdout), [admin, agent, token]);
  assert.ok(entries.some(entry => entry.id === id && entry.name === "local"));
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
  const issued = await api(admin, "tokens", "POST", { name: "transfer", role: "agent", grants });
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
  const issued = await api(admin, "tokens", "POST", { name: "upload", role: "agent", grants: [grant] });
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
