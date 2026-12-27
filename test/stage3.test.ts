import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:net";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { existsSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { initWithAgent, invokeCli, serve, tempDir, serverClock } from "./harness.ts";
import { sdkServer } from "./sdk-harness.ts";

test("commit retries checkpoint once even if the script fails; publish receipts span SDK and REST", async t => {
  const {start, restart, api} = await sdkServer(t);
  const {run} = await start();
  const write = 'sdk.write("default","a.md","# Hi");';
  const commit = 'sdk.commit("save",{idempotencyKey:"a"})';
  await run(write);
  await run(commit + '; throw 1', "SCRIPT_ERROR");
  await restart();
  assert.deepEqual(await run("return "+commit), {rev:1,changed:1});
  assert.deepEqual(await run(write+"return "+commit), {rev:1,changed:1});
  await run(write.replace("Hi","Bye")+commit,"IDEMPOTENCY_CONFLICT");
  await run(commit.replace("save","changed"),"IDEMPOTENCY_CONFLICT");
  const link = await run('return sdk.publish("default","a.md",undefined,{idempotencyKey:"a"})');
  const data = {workspace:"default",path:"a.md",rev:1,idempotencyKey:"a"};
  assert.deepEqual(await (await api("publish","POST",data)).json(),link);
  assert.equal((await api("publish","POST",{...data,title:"new"})).status,409);
  await run('sdk.write("default","b","b"); sdk.commit("next"); sdk.write("default","c","c")');
  await run("sdk.discard();"+commit+";throw 1","SCRIPT_ERROR");
  assert.deepEqual(await run("const s=sdk.status(); return [s.base_rev,s.items]"),[2,[]]);
});

test("rebase flags survive no-op edits and restart; failed rebase and unstage are reversible", async t => {
  const {start,restart} = await sdkServer(t);
  const a = await start(), b = await start();
  await a.run('sdk.write("default","a","mine"); sdk.write("default","p/q","text")');
  await b.run('sdk.write("default","a","other"); sdk.write("default","p","file"); sdk.commit("race")');
  await a.run('sdk.rebase();throw 1',"SCRIPT_ERROR");
  assert.equal(await a.run("return sdk.status().base_rev"),0);
  const r = await a.run("return sdk.rebase()");
  assert.deepEqual(r.conflicts.map((c: {conflictReason:string})=>c.conflictReason),["recreated","path_conflict"]);
  await restart();
  await a.run('sdk.edit("default","p/q","text","new")',"PATH_CONFLICT");
  await a.run('sdk.move("default","a","b")',"OCC_CONFLICT");
  await a.run('sdk.unstage("default","a");throw 1',"SCRIPT_ERROR");
  assert.deepEqual(await a.run('sdk.edit("default","a","mine","mine");return sdk.rebase().conflicts'),r.conflicts);
  assert.deepEqual((await a.run('sdk.commit("bad")',"OCC_CONFLICT")).conflicts,r.conflicts);
  assert.deepEqual(await a.run('return sdk.status({conflictsOnly:true}).items'),r.conflicts);
  assert.equal(await a.run('sdk.unstage("default","p/q");sdk.write("default","a","merged");return sdk.commit("ok").rev'),2);
});

test("exclusive serve lock survives contention but recovers from SIGKILL", async t => {
  const dir = tempDir(t);
  const {adminToken} = initWithAgent(dir);
  const server = await serve(t,dir);
  await assert.rejects(serve(t,dir), /already in use/);
  assert.equal(invokeCli(["token","list","--data-dir",dir],{INF8N_TOKEN:adminToken}).status,0);
  await server.crash();
  await (await serve(t,dir)).stop();
  assert.ok(!existsSync(join(dir,".serve.lock")));
  writeFileSync(join(dir,".serve.lock"),"corrupt");
  await (await serve(t,dir)).stop();
  const occupied = createServer();
  occupied.listen(0,"127.0.0.1");
  await once(occupied,"listening");
  t.after(() => occupied.close());
  const port = (occupied.address() as { port: number }).port;
  assert.equal(invokeCli(["serve","--data-dir",dir,"--port",String(port)]).status,1);
  assert.ok(!existsSync(join(dir,".serve.lock")));
});

test("live backup restores historical blobs and private drafts, never publishes corrupt snapshots", async t => {
  const parent = tempDir(t), dir = join(parent,"data"), output = join(parent,"data-backup");
  const {adminToken} = initWithAgent(dir);
  const server = await serve(t,dir);
  const cli = (url:string,...args:string[]) => {
    const p = invokeCli(args,{INF8N_URL:url,INF8N_TOKEN:adminToken});
    assert.equal(p.status,0,p.stderr);
    return JSON.parse(p.stdout);
  };
  const id = cli(server.url,"start").session_id;
  const pub = cli(server.url,"run",id,`
    sdk.write("default","a.md","# old");sdk.commit("old");
    sdk.write("default","a.md","# new");sdk.commit("new",{idempotencyKey:"k1"});
    const link = sdk.publish("default","a.md",undefined,{idempotencyKey:"p1"});
    sdk.writeBase64("default","draft","/w==");
    return link;
  `).result;
  const backup = (dest:string) => invokeCli(["backup","--data-dir",dir,"--output",dest]);
  const result = backup(output);
  assert.equal(result.status,0,result.stderr);
  assert.equal(JSON.parse(result.stdout).blobBytes,10);
  assert.deepEqual(readdirSync(output).sort(),["blobs","inf8n.sqlite"]);
  assert.equal(backup(output).status,1);
  assert.equal(backup(join(dir,"inside")).status,1);
  assert.equal(backup(join(parent,"missing-parent","out")).status,1);
  assert.ok(!existsSync(join(parent,"missing-parent")));
  const copy = await serve(t,output);
  assert.deepEqual(cli(copy.url,"run",id,
    'const draft=sdk.readBase64("default","draft");sdk.unstage("default","draft");return [sdk.readAt("default","a.md",1),sdk.read("default","a.md"),draft,sdk.search("new").items.length,sdk.publish("default","a.md",undefined,{idempotencyKey:"p1"}).slug,sdk.commit("new",{idempotencyKey:"k1"}).rev]').result,
    ["# old","# new","/w==",1,pub.slug,2]);
  await server.stop();
  const blobs = join(dir,"blobs");
  const firstBlob = readdirSync(blobs)[0]!;
  writeFileSync(join(blobs,firstBlob),"bad");
  const bad = join(parent,"broken");
  assert.equal(backup(bad).status,1);
  assert.ok(!existsSync(bad));
  assert.ok(!readdirSync(parent).some(name=>name.startsWith(".inf8n-backup-")));
  rmSync(join(blobs,firstBlob));
  symlinkSync(join(dir,"inf8n.sqlite"),join(blobs,firstBlob));
  assert.equal(backup(join(parent,"symlink-bad")).status,1);
  const v1Dir = join(parent,"v1"), v1Out = join(parent,"v1-backup");
  assert.equal(invokeCli(["init","--data-dir",v1Dir]).status,0);
  assert.equal(invokeCli(["backup","--data-dir",v1Dir,"--output",v1Out]).status,0);
  const v1Db = new DatabaseSync(join(v1Dir,"inf8n.sqlite"),{readOnly:true});
  assert.equal(Number(v1Db.prepare("PRAGMA user_version").get()?.user_version),1);
  v1Db.close();
});

test("unstage prefers the live workspace over an orphan with the same path", async t => {
  const {start,api} = await sdkServer(t);
  const {run} = await start();
  await run('sdk.write("default","a","old")');
  assert.equal((await api("workspaces?name=default","DELETE")).status,200);
  const conflict = (await run('sdk.commit("stale")',"OCC_CONFLICT")).conflicts[0];
  assert.equal(conflict.conflictReason,"workspace_replaced");
  assert.equal((await api("workspaces","POST",{name:"default"})).status,201);
  const remove = 'sdk.unstage("default","a");';
  assert.deepEqual(await run('sdk.write("default","a","new");'+remove+'return sdk.rebase().conflicts'),[conflict]);
  assert.deepEqual(await run(remove+'return sdk.status().items'),[]);
});

test("tombstones protect tree integrity and retain concurrent deletion conflicts", async t => {
  const {start,restart} = await sdkServer(t);
  const {run} = await start();
  await run('sdk.write("default","a","A"); sdk.commit("add"); sdk.delete("default","a"); sdk.write("default","a/b","B")');
  await run('sdk.unstage("default","a")',"PATH_CONFLICT");
  await (await start()).run('sdk.delete("default","a"); sdk.commit("remove")');
  const result = await run("return sdk.rebase()");
  assert.equal(result.rebased,1);
  assert.equal(result.conflicts[0].conflictReason,"deleted");
  await restart();
  await run('sdk.move("default","a/b","a")',"OCC_CONFLICT");
  assert.equal(await run('sdk.unstage("default","a");return sdk.commit("child").changed'),1);
});

test("rebase and unstage update the SQL tree within the same run", async t => {
  const {start} = await sdkServer(t);
  const a = await start(), b = await start();
  await b.run('sdk.write("default","remote","value");sdk.commit("other")');
  assert.deepEqual(await a.run(`
    sdk.write("default","local","draft");
    sdk.rebase();
    const paths = () => sdk.tree("default").items.map(i=>i.path);
    const both = paths();
    sdk.unstage("default","local");
    sdk.write("default","last","draft");
    return [both,paths()];
  `),[["local","remote"],["last","remote"]]);
});

test("expired receipts allow key reuse both on lookup and after a sweep", async t => {
  const clock = serverClock(t);
  const {start,api} = await sdkServer(t,clock.env);
  const save = 'sdk.write("default","a.md","A");return sdk.commit("add",{idempotencyKey:"same"})';
  assert.equal((await (await start()).run(save)).rev,1);
  const publish = async () => {
    const response = await api("publish","POST",{workspace:"default",path:"a.md",rev:1,idempotencyKey:"same"});
    assert.equal(response.status,201);
    return (await response.json()).slug;
  };
  const slug = await publish();
  clock.shift(7 * 86400_000);
  assert.notEqual(await publish(),slug);
  assert.equal((await (await start()).run(save)).rev,2);
});

test("delete resolves conflicted tombstones and commit validates idempotencyKey before OCC_CONFLICT", async t => {
  const {start} = await sdkServer(t);
  const a = await start(), b = await start();
  await a.run('sdk.write("default","a","v1"); sdk.commit("init",{idempotencyKey:"k1"}); sdk.delete("default","a"); sdk.write("default","a/b","child")');
  await b.run('sdk.rebase(); sdk.write("default","a","v2"); sdk.commit("edit")');
  const rebased = await a.run("return sdk.rebase()");
  assert.equal(rebased.conflicts[0].conflictReason,"modified");
  await a.run('sdk.write("default","temp","draft"); sdk.commit("bad",{idempotencyKey:123})',"INVALID_PARAMETER");
  await a.run('sdk.read("default","temp")',"NOT_FOUND");
  await a.run('sdk.commit("init",{idempotencyKey:"k1"})',"OCC_CONFLICT");
  assert.equal(await a.run('sdk.delete("default","a"); return sdk.commit("resolve").changed'),2);
});

test("publish receipts scope by workspaceId and base_rev; busy sessions stay opaque; unstage frees quota", async t => {
  const {start,api,agent} = await sdkServer(t,{INF8N_MAX_STAGING_BYTES:"900"});
  assert.equal((await api("workspaces","POST",{name:"temp"})).status,201);
  const admin = await start();
  await admin.run('sdk.write("temp","a.md","# One"); sdk.commit("v1")');
  const first = await admin.run('return sdk.publish("temp","a.md",undefined,{idempotencyKey:"p1"})');
  assert.equal((await api("publications?slug="+first.slug,"DELETE")).status,200);
  assert.deepEqual(await admin.run('return sdk.publish("temp","a.md",undefined,{idempotencyKey:"p1"})'),first);
  await admin.run('sdk.write("temp","b.md","# Two"); sdk.commit("v2")');
  await admin.run('sdk.publish("temp","a.md",undefined,{idempotencyKey:"p1"})',"IDEMPOTENCY_CONFLICT");
  await admin.run('sdk.delete("temp","a.md"); sdk.delete("temp","b.md"); sdk.commit("clear")');
  assert.equal((await api("workspaces?name=temp","DELETE")).status,200);
  assert.equal((await api("workspaces","POST",{name:"temp"})).status,201);
  assert.equal((await api("publish","POST",{workspace:"temp",path:"a.md",rev:1,idempotencyKey:"p1"})).status,409);
  assert.equal((await api("publish","POST",{workspace:"missing",path:"../bad",rev:1,idempotencyKey:"p2"})).status,404);
  await admin.run('sdk.write("default","big","x".repeat(650))');
  await admin.run('sdk.write("default","more","y".repeat(650))',"STAGING_LIMIT");
  assert.equal(await admin.run('sdk.unstage("default","big"); sdk.write("default","more","y".repeat(650)); return sdk.status().items[0].path'),"more");
  const controller = new AbortController();
  const busyRun = admin.run("for(;;){await 1;}",undefined,controller.signal).catch(()=>{});
  try {
    await new Promise(r=>setTimeout(r,200));
    const probe = await api("run","POST",{session_id:admin.session_id,code:"return 1"},agent);
    assert.equal(probe.status,410);
    assert.equal((await probe.json()).error,"SESSION_EXPIRED");
  } finally {
    controller.abort();
    await busyRun;
  }
});
