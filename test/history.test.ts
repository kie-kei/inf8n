import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { initWithAgent, serve, tempDir } from "./harness.ts";
import { sdkServer } from "./sdk-harness.ts";

async function setup(t: TestContext) {
  const dir = tempDir(t);
  const { adminToken: admin, agentToken: agent } = initWithAgent(dir);
  let server = await serve(t, dir);
  function api(route: string, token = admin, options: RequestInit = {}) {
    return fetch(server.url + "/api/" + route, {
      ...options, headers: { authorization: `Bearer ${token}`, ...options.headers },
    });
  }
  function post(route: string, data: unknown, token = admin) {
    return api(route, token, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data),
    });
  }
  async function write(path: string, body: string | Uint8Array<ArrayBuffer> | null,
                       version?: number, workspace = "default", mime?: string) {
    const params = new URLSearchParams({ workspace, path });
    if (version !== undefined) params.set("ifVersion", String(version));
    const result = await api("files?" + params, admin, {
      method: body === null ? "DELETE" : "PUT",
      body: typeof body === "string" ? Buffer.from(body) : body,
      headers: mime ? { "content-type": mime } : {},
    });
    assert.ok(result.ok, await result.clone().text());
    return (await result.json()).version as number;
  }
  async function restart() {
    await server.stop();
    server = await serve(t, dir);
  }
  return { api, post, write, restart, admin, agent };
}

test("readAt returns the path version at the requested revision, never falling back to HEAD", async (t) => {
  const { api, write, agent } = await setup(t);
  const bytes = Uint8Array.of(0, 0xff, 13);
  await write("a.md", bytes);
  await write("other", "other");
  await write("a.md", null, 1);
  await write("a.md", "recreated");
  const read = (rev: number | string) => api("files?workspace=default&path=a.md&rev=" + rev, agent);
  const old = await read(2);
  assert.equal(old.headers.get("x-file-version"), "1");
  assert.equal(old.headers.get("x-file-type"), "binary");
  assert.deepEqual(new Uint8Array(await old.arrayBuffer()), bytes);
  for (const rev of [0, 3, 5]) assert.equal((await read(rev)).status, 404);
  assert.equal((await read("invalid")).status, 400);
  assert.equal(await (await read(4)).text(), "recreated");
});

test("historical downloads credit the file version, not the hidden revision or HEAD", async (t) => {
  const { api, post, write, agent } = await setup(t);
  await post("workspaces", { name: "private" });
  const reader = await (await post("tokens", {
    name: "viewer", role: "reader", grants: [{ workspace: "default", access: "ro" }],
  })).json();
  const path = "files?workspace=default&path=x";
  const bytes = Uint8Array.of(0xff, 0, 10);
  const first = await api(path, agent, { method: "PUT", body: bytes });
  assert.equal((await first.json()).version, 1);
  await write("y", "hidden", undefined, "private");
  await write("x", "replacement", 1);

  assert.equal((await api("revisions/2", reader.token)).status, 404);
  const old = await api(path + "&rev=2", reader.token);
  assert.equal(old.headers.get("x-file-version"), "1");
  assert.equal(old.headers.get("x-file-author"), "agent");
  assert.deepEqual(new Uint8Array(await old.arrayBuffer()), bytes);
  const current = await api(path, reader.token);
  assert.equal(current.headers.get("x-file-version"), "3");
  assert.equal(current.headers.get("x-file-author"), "admin");
  assert.equal(await current.text(), "replacement");
});

test("history filters before pagination, hides private revisions and admin metadata", async (t) => {
  const { api, post, write, agent } = await setup(t);
  const empty = await (await api("history")).json();
  assert.deepEqual(empty, { headRev: 0, revisions: [], truncated: false, nextOffset: null });
  await post("workspaces", { name: "private" });
  await write("a", "first");
  await write("secret", "private", undefined, "private");
  await write("a", "next", 1);
  const deletion = await api("files?workspace=default&path=a&ifVersion=3", agent, { method: "DELETE" });
  assert.ok(deletion.ok);
  assert.equal((await (await api("revisions/4", agent)).json()).author, "agent");
  await write("notes", "private", undefined, "private");
  const owner = await (await api("history?limit=1")).json();
  assert.equal(owner.headRev, 5);
  assert.equal(owner.revisions[0].rev, 5);
  assert.equal(owner.revisions[0].parentRev, 4);
  assert.equal(owner.revisions[0].author, "admin");
  assert.match(owner.revisions[0].message, /notes/);
  assert.equal(typeof owner.revisions[0].tokenId, "number");
  assert.deepEqual(owner.revisions[0].summary, { created: 1, modified: 0, deleted: 0 });
  const page = await (await api("history?limit=2", agent)).json();
  assert.deepEqual(page, {
    revisions: [
      { rev: 4, author: "agent", createdAt: page.revisions[0].createdAt },
      { rev: 3, author: "admin", createdAt: page.revisions[1].createdAt },
    ], truncated: true, nextOffset: 2,
  });
  assert.equal(typeof page.revisions[0]!.createdAt, "string");
  const last = await (await api("history?limit=2&offset=2", agent)).json();
  assert.equal(last.revisions.length, 1);
  assert.equal(last.revisions[0].rev, 1);
  assert.equal(last.nextOffset, null);
  assert.equal((await api("history?limit=0")).status, 400);
  assert.equal((await api("history?offset=-1")).status, 400);
});

test("Code Mode finds my earlier revision across pages and keeps its author after revocation", async (t) => {
  const { api, start, agent } = await sdkServer(t);
  await api("workspaces", "POST", { name: "private" });
  const writer = await start(agent);
  await writer.run(`
    sdk.write("default", "x", "first");
    sdk.write("default", "y", "unchanged");
    sdk.commit("initial");
  `);
  const admin = await start();
  await admin.run(`
    sdk.write("default", "x", "second");
    sdk.write("private", "secret", "hidden");
    sdk.commit("confidential");
    sdk.write("private", "secret", "later");
    sdk.commit("hidden only");
  `);
  assert.deepEqual(await writer.run(`
    const me = sdk.whoami().name;
    const latest = sdk.history({limit:1});
    const previous = sdk.history({limit:1, offset:latest.nextOffset});
    const mine = previous.items.find(r => r.author === me);
    return [latest.items[0].author, mine.rev, sdk.history({rev:mine.rev}).author,
            sdk.readAt("default", "x", mine.rev), sdk.readAt("default", "x", latest.items[0].rev)];
  `), ["admin", 1, "agent", "first", "second"]);
  const reader = await (await api("tokens", "POST", {
    name: "viewer", role: "reader", grants: [{ workspace: "default", access: "ro" }],
  })).json();
  const viewer = await start(reader.token);
  for (const session of [writer, viewer]) {
    const mixed = await session.run("return sdk.history({rev:2})");
    assert.deepEqual(mixed, {
      rev: 2, author: "admin", createdAt: mixed.createdAt, truncated: false, nextOffset: null,
      items: [{ workspace: "default", path: "x", kind: "modified", type: "text", size: 6 }],
    });
    await session.run("sdk.history({rev:3})", "NOT_FOUND");
  }
  const { tokens } = await (await api("tokens")).json();
  const author = tokens.find((token: { name: string }) => token.name === "agent");
  assert.equal((await api("tokens?id=" + author.id, "DELETE")).status, 200);
  assert.equal((await (await api("tokens")).json()).tokens.some((t:{name:string}) => t.name === "agent"),false);
  assert.deepEqual(await viewer.run(`
    const meta = page => page.items.map(f => [f.path,f.version,f.author]);
    return [meta(sdk.tree("default")), meta(sdk.ls("default")),
      meta(sdk.search("second")), meta(sdk.search("unchanged"))];
  `), [
    [["x",2,"admin"],["y",1,"agent"]], [["x",2,"admin"],["y",1,"agent"]],
    [["x",2,"admin"]], [["y",1,"agent"]],
  ]);
  const get = (route:string) => api(route, "GET", undefined, reader.token);
  const tree = await (await get("tree?workspace=default")).json();
  const search = await (await get("search?q=unchanged")).json();
  for (const file of [tree.files[1],search.results[0]]) {
    assert.deepEqual([file.path,file.version,file.author],["y",1,"agent"]);
  }
  const download = await get("files?workspace=default&path=y");
  assert.equal(download.headers.get("x-file-author"),"agent");
  assert.equal(download.headers.get("x-file-version"),"1");
  assert.equal(await download.text(),"unchanged");
  assert.deepEqual(await viewer.run(`
    return [sdk.history().items.map(r => [r.rev, r.author]), sdk.history({rev:1}).author,
            sdk.readAt("default", "y", 1)];
  `), [[[2, "admin"], [1, "agent"]], "agent", "unchanged"]);
});

test("revision details show create, modify, delete and recreation only to current readers", async (t) => {
  const { api, post, write, agent } = await setup(t);
  await post("workspaces", { name: "private" });
  await write("doc", "one");
  await write("doc", "two", 1);
  await write("doc", null, 2);
  await write("doc", "new");
  await write("secret", "private", undefined, "private");
  for (const [i, kind] of ["created", "modified", "deleted", "created"].entries()) {
    const details = await (await api("revisions/" + (i + 1), agent)).json();
    assert.equal(details.rev, i + 1);
    assert.deepEqual(details.changes, [{
      workspace: "default", path: "doc", kind,
      type: kind === "deleted" ? null : "text", size: kind === "deleted" ? null : 3,
    }]);
    assert.equal(details.author, "admin");
    assert.deepEqual(Object.keys(details).sort(), ["author", "changes", "createdAt", "nextOffset", "rev", "truncated"]);
  }
  assert.equal((await api("revisions/5", agent)).status, 404);
  assert.equal((await api("revisions/99")).status, 404);
  assert.equal((await api("files?workspace=private&path=secret&rev=5", agent)).status, 404);
  const grant = { workspace: "private", access: "ro" };
  const reader = await (await post("tokens", { name: "private-reader", role: "reader", grants: [grant] })).json();
  assert.equal((await (await api("revisions/5", reader.token)).json()).author, "admin");
  assert.equal(await (await api("files?workspace=private&path=secret&rev=5", reader.token)).text(), "private");
  await api("tokens?id=" + reader.id, undefined, { method: "DELETE" });
  assert.equal((await api("revisions/5", reader.token)).status, 401);
  assert.equal((await api("history", reader.token)).status, 401);
  assert.equal((await api("files?workspace=private&path=secret&rev=5", reader.token)).status, 401);
});

test("admin rollback restores only the selected workspace and preserves prior snapshots on disk", async (t) => {
  const { api, post, write, restart, agent } = await setup(t);
  await post("workspaces", { name: "private" });
  await write("a.md", "old");
  await write("b", Uint8Array.of(0xff, 10));
  await write("same", "keep");
  const targetRev = await write("doc", "before", undefined, "private");
  await write("a.md", "old", 1, "default", "application/octet-stream");
  await write("b", null, 2);
  await write("c", "extra");
  const expectedHead = await write("doc", "untouched", 4, "private");
  const rules = [{ path: "a.md", scope: "exact", mode: "protected" }];
  await api("rules?workspace=default", undefined, { method: "PUT", body: JSON.stringify({ rules }) });
  const result = await post("rollback", { targetRev, expectedHead, workspace: "default" });
  assert.equal(result.status, 201);
  assert.deepEqual(await result.json(), { rev: 9, changed: 3 });
  await restart();
  const history = await (await api("history")).json();
  assert.equal(history.headRev, 9);
  assert.deepEqual(history.revisions[0].summary, { created: 1, modified: 1, deleted: 1 });
  const details = await (await api("revisions/9")).json();
  assert.deepEqual(details.summary, history.revisions[0].summary);
  assert.equal(details.parentRev, expectedHead);
  assert.equal(details.changes.length, 3);
  const a = await api("files?workspace=default&path=a.md");
  assert.equal(a.headers.get("x-file-type"), "markdown");
  assert.equal(a.headers.get("x-file-version"), "9");
  assert.equal(await a.text(), "old");
  const b = await api("files?workspace=default&path=b", agent);
  assert.equal(b.headers.get("x-file-version"), "9");
  assert.deepEqual(new Uint8Array(await b.arrayBuffer()), Uint8Array.of(0xff, 10));
  assert.equal((await api("files?workspace=default&path=c")).status, 404);
  assert.equal((await api("files?workspace=default&path=same")).headers.get("x-file-version"), "3");
  const other = await api("files?workspace=private&path=doc");
  assert.equal(other.headers.get("x-file-version"), "8");
  assert.equal(await other.text(), "untouched");
  const earlier = await api("files?workspace=default&path=a.md&rev=8");
  assert.equal(earlier.headers.get("x-file-type"), "binary");
  assert.equal((await api("files?workspace=default&path=b&rev=8")).status, 404);
  assert.equal(await (await api("files?workspace=default&path=c&rev=8")).text(), "extra");
  assert.equal((await api("files?workspace=default&path=a.md&ifVersion=9", agent, { method: "DELETE" })).status, 403);
  assert.equal((await api("tree?workspace=private", agent)).status, 404);
});

test("rollback rejects stale HEAD, missing targets, ambiguous scope and empty deltas without a revision", async (t) => {
  const { api, post, write, agent } = await setup(t);
  await post("workspaces", { name: "private" });
  await write("a", "initial");
  const head = (await (await api("history")).json()).headRev;
  await write("a", "other", undefined, "private");
  const request = { expectedHead: 2, targetRev: 0 };
  async function rejected(response: Response, status: number, error: string) {
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), { error });
  }
  await rejected(await post("rollback", request, agent), 403, "FORBIDDEN");
  await rejected(await post("rollback", { ...request, workspace: "default", expectedHead: head }), 409, "OCC_CONFLICT");
  await rejected(await post("rollback", { ...request, targetRev: 3 }), 404, "NOT_FOUND");
  await rejected(await post("rollback", { ...request, workspace: "missing" }), 404, "NOT_FOUND");
  await rejected(await post("rollback", { ...request, targetRev: 1, workspace: "default" }), 409, "NO_CHANGES");
  for (const body of [{ targetRev: 1 }, { expectedHead: 2 }, { ...request, targetRev: -1 },
                      { ...request, workspace: null }, { ...request, workspace: "" }, { ...request, ws: "default" }]) {
    await rejected(await post("rollback", body), 400, "INVALID_PARAMETER");
  }
  await rejected(await post("rollback?workspace=default", request), 400, "INVALID_PARAMETER");
  assert.equal((await (await api("history")).json()).headRev, 2);
  assert.equal(await (await api("files?workspace=default&path=a")).text(), "initial");
  assert.equal(await (await api("files?workspace=private&path=a")).text(), "other");
  await write("a", "changed", 1);
  await write("a", "initial", 3);
  await rejected(await post("rollback", { expectedHead: 4, targetRev: 2 }), 409, "NO_CHANGES");
  assert.equal((await (await api("history")).json()).headRev, 4);
});

test("global rollback creates one mixed revision with paginated, permission-filtered changes", async (t) => {
  const { api, post, write, restart, agent } = await setup(t);
  await post("workspaces", { name: "closed" });
  await write("file", "before");
  const targetRev = await write("secret", "private", undefined, "closed");
  await write("file", null, 1);
  await write("file/child", "after");
  const expectedHead = await write("secret", "changed", 2, "closed");
  const owner = await (await post("tokens", { name: "restorer", role: "admin" })).json();
  const result = await post("rollback", { targetRev, expectedHead }, owner.token);
  assert.deepEqual(await result.json(), { rev: 6, changed: 3 });
  assert.equal((await api("tokens?id=" + owner.id, undefined, { method: "DELETE" })).status, 200);
  await restart();
  const restored = await (await api("history")).json();
  assert.equal(restored.headRev, 6);
  assert.equal(restored.revisions[0].author, "restorer");
  assert.deepEqual(restored.revisions[0].summary, { created: 1, modified: 1, deleted: 1 });
  const details = await (await api("revisions/6")).json();
  assert.equal(details.author, "restorer");
  assert.equal(details.tokenId, owner.id);
  assert.equal(details.authorRole, "admin");
  assert.deepEqual(details.changes.map((c: { path: string }) => c.path), ["secret", "file", "file/child"]);
  const page = await (await api("history?limit=1", agent)).json();
  assert.deepEqual(page.revisions, [{ rev: 6, author: "restorer", createdAt: details.createdAt }]);
  assert.deepEqual(await (await api("revisions/6?limit=1", agent)).json(), {
    rev: 6, author: "restorer", createdAt: details.createdAt, truncated: true, nextOffset: 1,
    changes: [{ workspace: "default", path: "file", kind: "created", type: "text", size: 6 }],
  });
  const next = await (await api("revisions/6?limit=1&offset=1", agent)).json();
  assert.equal(next.nextOffset, null);
  assert.deepEqual(next.changes, [{ workspace: "default", path: "file/child", kind: "deleted", type: null, size: null }]);
  assert.equal((await api("files?workspace=closed&path=secret&rev=6", agent)).status, 404);
  const file = await api("files?workspace=default&path=file&rev=6", agent);
  assert.equal(file.headers.get("x-file-author"), "restorer");
  assert.equal(await file.text(), "before");
  assert.equal(await (await api("files?workspace=closed&path=secret")).text(), "private");
  assert.equal((await api("files?workspace=default&path=file/child")).status, 404);
  assert.equal((await api("files?workspace=default&path=file&ifVersion=1", undefined, { method: "DELETE" })).status, 409);
  assert.deepEqual(await (await post("rollback", { targetRev: 0, expectedHead: 6 })).json(), { rev: 7, changed: 2 });
  for (const workspace of ["default", "closed"]) {
    assert.deepEqual((await (await api("tree?workspace=" + workspace)).json()).files, []);
  }
  assert.equal(await (await api("files?workspace=closed&path=secret&rev=5")).text(), "changed");
  const history = await (await api("history")).json();
  assert.equal(history.headRev, 7);
  assert.equal(history.revisions.length, 7);
  assert.ok(!JSON.stringify(history).includes(owner.token));
});

test("historical file URLs are read-only even with a matching current version", async (t) => {
  const { api, write } = await setup(t);
  await write("a", "initial");
  const path = "files?workspace=default&path=a&rev=0&ifVersion=1";
  for (const method of ["DELETE", "PUT"]) {
    assert.equal((await api(path, undefined, { method })).status, 400);
  }
  assert.equal((await (await api("history")).json()).headRev, 1);
});
