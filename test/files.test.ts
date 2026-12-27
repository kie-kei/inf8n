import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { once } from "node:events";
import { request } from "node:http";
import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { invokeCli, initWithAgent, serve, tempDir } from "./harness.ts";

const size = (dir: string): number => readdirSync(dir, { withFileTypes: true })
  .reduce((n, entry) => {
    const path = join(dir, entry.name);
    return n + (entry.isDirectory() ? size(path) : statSync(path).size);
  }, 0);

async function setup(t: TestContext) {
  const dir = tempDir(t);
  const { agentToken } = initWithAgent(dir);
  let server = await serve(t, dir);
  function request(route: string, options: RequestInit = {}) {
    return fetch(server.url + route, {
      ...options,
      headers: { authorization: `Bearer ${agentToken}`, ...options.headers },
    });
  }
  function file(path: string, options: RequestInit = {}, version?: number) {
    const query = new URLSearchParams({ workspace: "default", path });
    if (version !== undefined) query.set("ifVersion", String(version));
    return request("/api/files?" + query, options);
  }
  async function restart() {
    await server.stop();
    server = await serve(t, dir);
  }
  return { dir, agentToken, request, file, restart, get server() { return server; } };
}

test("a Markdown upload round-trips exact bytes and path version after restart", async (t) => {
  const { file, restart } = await setup(t);
  const path = "документы/один & два + 100%.MD";
  const body = Buffer.from("\uFEFF# Заголовок\r\n");
  const write = await file(path, { method: "PUT", body });
  assert.equal(write.status, 201);
  assert.deepEqual(await write.json(), { path, author: "agent", version: 1, type: "markdown", size: body.length });
  await restart();
  const read = await file(path);
  assert.equal(read.status, 200);
  assert.equal(read.headers.get("x-file-version"), "1");
  assert.equal(read.headers.get("x-file-author"), "agent");
  assert.equal(read.headers.get("x-file-type"), "markdown");
  assert.deepEqual(Buffer.from(await read.arrayBuffer()), body);
});

test("writes and deletes compare versions atomically, including after delete and recreate", async (t) => {
  const { file } = await setup(t);
  const put = (text: string, version?: number) => file("a", { method: "PUT", body: Buffer.from(text) }, version);
  assert.equal((await put("one")).status, 201);
  assert.equal((await file("b", { method: "PUT", body: "another" }).then(r => r.json())).version, 2);
  assert.equal((await put("oops")).status, 409);
  const race = await Promise.all([put("two", 1), put("three", 1)]);
  assert.deepEqual(race.map(r => r.status).sort(), [200, 409]);
  assert.equal((await file("a", { method: "DELETE" })).status, 409);
  assert.equal((await file("a", { method: "DELETE" }, 1)).status, 409);
  const winner = await file("a");
  assert.equal(winner.headers.get("x-file-version"), "3");
  assert.equal(await winner.text(), race[0]!.ok ? "two" : "three");
  assert.deepEqual(await file("a", { method: "DELETE" }, 3).then(r => r.json()), { path: "a", author: "agent", version: 4, deleted: true });
  assert.equal((await file("a")).status, 404);
  assert.equal((await put("stale", 3)).status, 409);
  assert.equal((await put("one")).status, 201);
  assert.equal((await put("ABA", 1)).status, 409);
  assert.equal((await file("a")).headers.get("x-file-version"), "5");
});

test("paths are canonical, decoded once and cannot collide with directories", async (t) => {
  const { file, request } = await setup(t);
  const put = (path: string) => file(path, { method: "PUT", body: "ok" });
  for (const path of ["", "/", "/x", "./x", "a//b", "a/../b", "a/", "a\\b", "a\0b", "a\u007f", "e\u0301", "C:/file"]) {
    assert.equal((await put(path)).status, 400, JSON.stringify(path));
  }
  for (const path of ["bad%FF", "bad%zz", "x&path=y"]) {
    assert.equal((await request("/api/files?workspace=default&path=" + path, { method: "PUT" })).status, 400);
  }
  assert.equal((await put("%2E%2E/file")).status, 201);
  assert.equal(await (await file("%2E%2E/file")).text(), "ok");
  assert.equal((await put("a/b")).status, 201);
  assert.equal((await put("a/b/c")).status, 409);
  const conflict = await put("a");
  assert.equal(conflict.status, 409);
  assert.deepEqual(await conflict.json(), { error: "PATH_CONFLICT" });
  assert.equal((await put("A")).status, 201);
  assert.equal((await put("a-b")).status, 201);
});

test("file type belongs to a version, not its shared bytes or extension", async (t) => {
  const { file } = await setup(t);
  const bytes = Buffer.from("data");
  const write = (path: string, body: Buffer, mime?: string, version?: number) =>
    file(path, { method: "PUT", body: new Uint8Array(body), headers: mime ? { "Content-Type": mime } : {} }, version);
  const binary = await write("a.md", bytes, "application/octet-stream");
  assert.equal((await binary.json()).type, "binary");
  const text = await write("a.md", bytes, "application/json", 1);
  assert.deepEqual(await text.json(), { path: "a.md", type: "text", size: 4, author: "agent", version: 2 });
  const md = await write("a.md", bytes, "Text/Markdown; charset=UTF-8", 2);
  assert.equal((await md.json()).type, "markdown");
  for (const body of [Buffer.of(0xff), Buffer.of(65, 0), Buffer.of(0xc3)]) {
    assert.equal((await write("a.md", body, "text/plain", 3)).status, 400);
  }
  assert.equal(await (await file("a.md")).text(), "data");
  const raw = Buffer.of(0, 0xfe, 0x7f);
  assert.equal((await (await write("b.md", raw)).json()).type, "binary");
  assert.deepEqual(Buffer.from(await (await file("b.md")).arrayBuffer()), raw);
  assert.equal((await (await write("empty", Buffer.alloc(0))).json()).type, "text");
});

test("tree pages are ordered and filtered by directory before pagination", async (t) => {
  const { file, request } = await setup(t);
  for (const path of ["x/c", "x/b", "xy/a", "x/a", "x/d/e", "x0", "y"]) {
    assert.equal((await file(path, { method: "PUT", body: "1" })).status, 201);
  }
  const route = "/api/tree?workspace=default&prefix=x";
  const first = await request(route + "&limit=2").then(r => r.json());
  assert.deepEqual(first, {
    files: [
      { path: "x/a", type: "text", size: 1, author: "agent", version: 4 },
      { path: "x/b", type: "text", size: 1, author: "agent", version: 2 },
    ], truncated: true, nextOffset: 2,
  });
  const last = await request(route + "&limit=2&offset=2").then(r => r.json());
  assert.deepEqual(last.files.map((f: {path:string}) => f.path), ["x/c", "x/d/e"]);
  assert.equal(last.truncated, false);
  assert.equal(last.nextOffset, null);
  const shallow = await request(route + "&depth=1&offset=2").then(r => r.json());
  assert.deepEqual(shallow.files.map((f: {path:string}) => f.path), ["x/c"]);
  for (const invalid of ["limit=501", "limit=0", "offset=-1", "offset=1.5", "depth=0"]) {
    assert.equal((await request(route + "&" + invalid)).status, 400);
  }
});

test("CLI does not expose SDK operations as standalone commands", async (t) => {
  const { agentToken, server } = await setup(t);
  for (const command of ["tree", "search", "history", "rollback", "publish"]) {
    const result = invokeCli([command, "default"], { INF8N_URL: server.url, INF8N_TOKEN: agentToken });
    assert.equal(result.status, 1, command);
    assert.match(result.stderr, /Usage: inf8n/);
    assert.equal(result.stdout, "");
  }
});

test("CLI push and pull preserve binary data and reject stale edits", async (t) => {
  const { agentToken, server, request } = await setup(t);
  const local = tempDir(t);
  const source = join(local, "input");
  const dest = join(local, "output");
  const bytes = Buffer.of(0xff, 0x00, 0x0d, 0x0a);
  writeFileSync(source, bytes);
  function invoke(...args: string[]) {
    return invokeCli(args, { INF8N_URL: server.url, INF8N_TOKEN: agentToken });
  }
  function remote(...args: string[]) {
    const result = invoke(...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  const path = "документы/a.bin";
  const meta = remote("push", "default", source, path);
  assert.deepEqual(meta, { path, size: 4, type: "binary", author: "agent", version: 1 });
  assert.deepEqual(remote("pull", "default", path, dest), meta);
  assert.deepEqual(readFileSync(dest), bytes);
  writeFileSync(source, "# UTF-8");
  const next = remote("push", "default", source, path, "--if-version", "1", "--mime", "text/markdown");
  assert.equal(next.version, 2);
  assert.equal(next.type, "markdown");
  const stale = invoke("push", "default", source, path, "--if-version", "1");
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /409.*OCC_CONFLICT/);
  assert.ok(!stale.stderr.includes(agentToken));
  remote("push", "default", source, "a.txt");
  const page = await request("/api/tree?workspace=default&limit=1&offset=1");
  assert.deepEqual((await page.json()).files, [next]);
  const retyped = remote("push", "default", source, path, "--if-version", "2", "--mime", "application/octet-stream");
  assert.deepEqual(retyped, { path, size: 7, type: "binary", author: "agent", version: 4 });
  const downloaded = join(local, "retyped");
  assert.deepEqual(remote("pull", "default", path, downloaded), retyped);
  assert.deepEqual(readFileSync(downloaded), readFileSync(source));
  assert.equal(invoke("pull", "default", path, dest).status, 1);
  assert.deepEqual(readFileSync(dest), bytes);
});

test("ten repeated 4 MiB attachments use at least 30 MiB less disk than ten distinct ones", async (t) => {
  const mib = 1024 * 1024;
  async function growth(repeat: boolean) {
    const { dir, server, file } = await setup(t);
    const before = size(dir);
    const bytes = randomBytes(4 * mib);
    for (let i = 0; i < 10; i++) {
      const body = repeat ? bytes : randomBytes(bytes.length);
      const response = await file(`attachments/${i}.bin`, { method: "PUT", body });
      assert.equal(response.status, 201);
      assert.equal((await response.json()).version, i + 1);
    }
    await server.stop();
    return size(dir) - before;
  }
  const copies = await growth(true);
  const distinct = await growth(false);
  t.diagnostic(`dataDir growth, bytes: repeated=${copies}, distinct=${distinct}`);
  assert.ok(distinct - copies >= 30 * mib);
});

test("file routes require a valid workspace grant and reject invalid preconditions", async (t) => {
  const { request, file } = await setup(t);
  for (const route of ["/api/files?workspace=default&path=a", "/api/tree?workspace=default"]) {
    const response = await request(route, { headers: { authorization: "Bearer unknown" } });
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("www-authenticate"), "Bearer");
  }
  assert.equal((await request("/api/files?workspace=other&path=a", { method: "PUT" })).status, 404);
  assert.equal((await request("/api/files?workspace=default&path=a&ifVersion=-1", { method: "PUT" })).status, 400);
  assert.equal((await file("a")).status, 404);
});

test("conditional creation compares zero and the latest tombstone, without losing create-only mode", async (t) => {
  const { file } = await setup(t);
  const put = (expected?: number) => file("path", { method: "PUT", body: "content" }, expected);
  assert.equal((await put(0)).status, 201);
  assert.equal((await file("path", { method: "DELETE" }, 1)).status, 200);
  assert.equal((await put(0)).status, 409);
  assert.equal((await put(1)).status, 409);
  const recreated = await put(2);
  assert.equal(recreated.status, 201);
  assert.equal((await recreated.json()).version, 3);
  assert.equal((await put()).status, 409);
  assert.equal((await file("path", { method: "DELETE" }, 3)).status, 200);
  assert.equal((await put()).status, 201);
});

test("startup reclaims interrupted uploads but preserves an active transfer and committed bytes",async t=>{
  const {dir,agentToken,file,server} = await setup(t);
  const bytes = randomBytes(3*1024*1024);
  const auth = {authorization:"Bearer "+agentToken};
  async function partial(url:string,name:string) {
    const upload = request(url+"/api/files?workspace=default&path="+name,{method:"PUT",headers:auth});
    upload.on("error",()=>{}); // expected disconnect when killing the first server
    t.after(()=>{upload.destroy()});
    if (!upload.write(bytes)) await once(upload,"drain");
    // The connection stays open, so the file is not committed yet.
    const pending = await fetch(url+"/api/files?workspace=default&path="+name,{headers:auth});
    assert.equal(pending.status,404);
    return upload;
  }
  assert.equal((await file("saved",{method:"PUT",body:"saved"})).status,201);
  const before = size(dir);
  await partial(server.url,"lost");
  await server.crash();
  const second = await serve(t,dir);
  assert.ok(size(dir)<before+bytes.length/2);
  const live = await partial(second.url,"live");
  await assert.rejects(serve(t,dir), /already in use/);
  const response = once(live,"response");
  live.end();
  assert.equal((await response)[0].statusCode,201);
  const read = (path:string)=>fetch(second.url+"/api/files?workspace=default&path="+path,{headers:auth});
  assert.equal(await (await read("saved")).text(),"saved");
  assert.equal((await read("lost")).status,404);
  assert.deepEqual(Buffer.from(await (await read("live")).arrayBuffer()),bytes);
});
