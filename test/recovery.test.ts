import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { invokeCli, tempDir } from "./harness.ts";
import { sdkServer } from "./sdk-harness.ts";

test("history sees committed revisions past the snapshot but hides private headers and mixed changes", async t => {
  const {start,agent,api} = await sdkServer(t);
  const reader = await start(agent);
  await api("workspaces","POST",{name:"hidden"});
  const writer = await start();
  await writer.run(`
    sdk.write("default","a.md","first");
    sdk.write("hidden","private","secret");
    sdk.commit("confidential");
    sdk.write("hidden","second","secret");sdk.commit("hidden only");
    sdk.write("default","a.md","second");sdk.commit("later");
  `);
  const page = await reader.run("return sdk.history({limit:1})");
  assert.equal(page.items[0].rev,3);
  assert.equal(page.nextOffset,1);
  const last = await reader.run("return sdk.history({limit:1,offset:1})");
  assert.equal(last.items[0].rev,1);
  assert.equal(last.nextOffset,null);
  assert.deepEqual(Object.keys(last.items[0]).sort(),["author","createdAt","rev"]);
  const mixed = await reader.run("return sdk.history({rev:1})");
  assert.deepEqual(mixed.items,[{workspace:"default",path:"a.md",type:"markdown",size:5,kind:"created"}]);
  assert.doesNotMatch(JSON.stringify(mixed),/confidential|hidden|private|tokenId|summary|parentRev/);
  await reader.run("sdk.history({rev:2})","NOT_FOUND");
  const owner = await writer.run("return sdk.history({rev:1})");
  assert.equal(owner.message,"confidential");
  assert.equal(owner.items.length,2);
  assert.equal(await reader.run("return sdk.status().base_rev"),0);
});

test("readAt ignores staging and session age, preserves types, tombstones and current grants", async t => {
  const {start,agent,api} = await sdkServer(t);
  await api("workspaces","POST",{name:"hidden"});
  const reader = await start(agent), writer = await start();
  await writer.run(`
    sdk.write("default","a.md","old");sdk.write("hidden","private","secret");sdk.commit("mixed");
    sdk.writeBase64("default","a.md","b2xk","application/octet-stream");sdk.commit("type");
    sdk.delete("default","a.md");sdk.commit("delete");
  `);
  assert.deepEqual(await reader.run(`
    sdk.write("default","a.md","mine");
    return [sdk.read("default","a.md"),sdk.readAt("default","a.md",1),sdk.readAt("default","a.md",2)];
  `),["mine","old",{type:"binary",base64:"b2xk",version:2,size:3}]);
  for (const rev of [0,3,4]) await reader.run('sdk.readAt("default","a.md",'+rev+')',"NOT_FOUND");
  await reader.run('sdk.readAt("hidden","private",1)',"NOT_FOUND");
  await reader.run('sdk.readAt("default","../a.md",1)',"INVALID_PATH");
  await reader.run('sdk.readAt("default","a.md",-1)',"INVALID_PARAMETER");
});

test("rollback checks admin and global base, preserves other workspaces and checkpoints before failure", async t => {
  const {start,agent,admin,url,api} = await sdkServer(t);
  await api("workspaces","POST",{ name:"second" });
  const owner = await start(), staleSession = await start();
  await owner.run(`
    sdk.write("default","a.md","before");
    sdk.write("second","a.md","other");
    sdk.commit("start");
    sdk.write("default","a.md","after");
    sdk.write("second","a.md","unchanged");
    sdk.commit("second");
    sdk.write("default","temp","staged");
  `);
  await (await start(agent)).run('sdk.rollback(1)',"SCRIPT_ERROR");
  await staleSession.run('sdk.rollback(1)',"OCC_CONFLICT");
  await owner.run('sdk.rollback(1)',"STAGING_NOT_EMPTY");
  assert.equal((await owner.run('return sdk.status()')).items.length,1);
  await owner.run('sdk.discard();sdk.rollback(1,{workspace:"default"});sdk.write("default","x","lost");throw 1',"SCRIPT_ERROR");
  const state = await owner.run(`
    return [sdk.status().base_rev,sdk.status().items,sdk.read("default","a.md"),sdk.read("second","a.md"),
            sdk.readAt("default","a.md",2),sdk.search("before").items.length];
  `);
  assert.deepEqual(state,[3,[],"before","unchanged","after",1]);
  const dest = join(tempDir(t),"out");
  const p = invokeCli(["pull","default","a.md",dest],{INF8N_URL:url,INF8N_TOKEN:admin});
  assert.equal(p.status,0,p.stderr);
  assert.equal(readFileSync(dest,"utf8"),"before");
  await owner.run("sdk.rollback(99)","NOT_FOUND");
  await owner.run("sdk.rollback(3)","NO_CHANGES");
  assert.deepEqual(await owner.run("return sdk.rollback(0)"),{rev:4,changed:2});
  assert.equal((await owner.run("return sdk.search('before')")).items.length,0);
  assert.equal((await owner.run("return sdk.history()")).headRev,4);
});

test("after restart live sessions retain private staging, committed data, FTS and history survive", async t => {
  const clock = join(tempDir(t),"clock");
  writeFileSync(clock,"0");
  const preload = `import { readFileSync } from "node:fs";
    const now = Date.now;
    Date.now = () => now() + Number(readFileSync(${JSON.stringify(clock)}, "utf8"));`;
  const {start,restart} = await sdkServer(t, {NODE_OPTIONS:"--import=data:text/javascript,"+encodeURIComponent(preload)});
  const old = await start();
  await old.run(`
    sdk.write("default","a.md","confirmed");sdk.commit("checkpoint");
    sdk.write("default","a.md","changed");sdk.commit("replace");
    sdk.rollback(1);
    sdk.write("default","a.md","draft");sdk.write("default","b.md","draft");
  `);
  assert.equal((await old.run('return sdk.search("draft")')).items.length,2);
  await restart();
  assert.equal((await old.run('return sdk.search("draft")')).items.length,2);
  const fresh = await start();
  assert.equal(fresh.base_rev,3);
  assert.deepEqual(await fresh.run(`
    return [sdk.history().items.map(r=>r.rev),sdk.read("default","a.md"),sdk.status().items,
      sdk.search("confirmed").items.length,sdk.search("draft").items.length,sdk.tree("default").items.length,
      sdk.readAt("default","a.md",2),sdk.readAt("default","a.md",3),sdk.search("changed").items.length]
  `),[[3,2,1],"confirmed",[],1,0,1,"changed","confirmed",0]);
  await fresh.run('sdk.read("default","b.md")',"NOT_FOUND");
  writeFileSync(clock,String(86400_000));
  await restart();
  await old.run("return 1","SESSION_EXPIRED");
  assert.equal(await (await start()).run('return sdk.read("default","a.md")'),"confirmed");
});

test("revoked admin cannot roll back from an already running session", async t => {
  const {start,api} = await sdkServer(t);
  const admin = await (await api("tokens","POST",{name:"extra-admin", role:"admin"})).json();
  const revoked = await start(admin.token);
  await revoked.run('sdk.write("default","a","important");sdk.commit("keep")');
  const pending = revoked.run(`
    const started = Date.now();
    while(Date.now()-started < 900){}
    sdk.rollback(0);
  `,"UNAUTHORIZED");
  await new Promise(resolve=>setTimeout(resolve,200));
  await revoked.run("return 1","SESSION_BUSY");
  assert.equal((await api("tokens?id="+admin.id,"DELETE")).status,200);
  await pending;
  assert.equal((await (await api("history")).json()).headRev,1);
  assert.equal(await (await api("files?workspace=default&path=a")).text(),"important");
});

test("recovery help explains the distinction between history and the session snapshot", async t => {
  const {start} = await sdkServer(t);
  const session = await start();
  assert.match(await session.run('return sdk.help("history")'),/readAt/);
  assert.match(await session.run('return sdk.help("rollback")'),/base_rev/);
});

test("readAt rejects JSON-escaped text beyond the RPC envelope and leaves the session usable", async t => {
  const {start,url,agent} = await sdkServer(t);
  const local = join(tempDir(t),"quotes");
  writeFileSync(local,'"'.repeat(5*1024*1024));
  const pushed = invokeCli(["push","default",local,"q.txt"],{INF8N_URL:url,INF8N_TOKEN:agent});
  assert.equal(pushed.status,0,pushed.stderr);
  const reader = await start(agent);
  await reader.run('return sdk.readAt("default","q.txt",1).length',"RPC_LIMIT");
  assert.equal(await reader.run("return sdk.history().items[0].rev"),1);
});
