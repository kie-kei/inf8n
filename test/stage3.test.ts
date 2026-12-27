import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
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
  cli(server.url,"run",id,`
    sdk.write("default","a","old");sdk.commit("old");
    sdk.write("default","a","new");sdk.commit("new");
    sdk.writeBase64("default","draft","/w==");
  `);
  const backup = (dest:string) => invokeCli(["backup","--data-dir",dir,"--output",dest]);
  const result = backup(output);
  assert.equal(result.status,0,result.stderr);
  assert.equal(JSON.parse(result.stdout).blobBytes,6);
  assert.deepEqual(readdirSync(output).sort(),["blobs","inf8n.sqlite"]);
  assert.equal(backup(output).status,1);
  assert.equal(backup(join(dir,"inside")).status,1);
  const copy = await serve(t,output);
  assert.deepEqual(cli(copy.url,"run",id,
    'return [sdk.readAt("default","a",1),sdk.read("default","a"),sdk.readBase64("default","draft")]').result,
    ["old","new","/w=="]);
  await server.stop();
  const blobs = join(dir,"blobs");
  writeFileSync(join(blobs,readdirSync(blobs)[0]!),"bad");
  const bad = join(parent,"broken");
  assert.equal(backup(bad).status,1);
  assert.ok(!existsSync(bad));
  assert.ok(!readdirSync(parent).some(name=>name.startsWith(".inf8n-backup-")));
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
