import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { invokeCli, tempDir } from "./harness.ts";
import { sdkServer } from "./sdk-harness.ts";

test("the manual, help and frozen SDK reflect global grants, not workspace authorization",async t=>{
  const {start,api,agent,admin} = await sdkServer(t);
  await api("workspaces","POST",{name:"other"});
  async function token(name:string,role:string,grants:unknown[]) {
    return (await (await api("tokens","POST",{name,role,grants})).json()).token;
  }
  const ro = {workspace:"default",access:"ro"};
  const publisher = await token("both","agent",[ro,{workspace:"other",access:"rw",publish:true}]);
  for(const key of [admin,publisher,agent,await token("ro","agent",[ro]),await token("none","agent",[]),await token("read-only","reader",[ro])]) {
    assert.ok(key);
    const {preview,run} = await start(key);
    const [names,manual,files,frozen] = await run('return [Object.keys(sdk),sdk.help(),sdk.help("files"),Object.isFrozen(sdk)]');
    assert.ok(frozen);
    assert.equal(manual,preview.manual);
    const writable = [agent,admin,publisher].includes(key);
    assert.equal(/write|delete|append/.test(files),writable);
    for(const method of ["status","diff","discard","refresh","read","write","writeBase64","append","delete","edit","replaceSection","move","commit","rebase","unstage","publish","rollback"]) {
      const expected = method==="rollback" ? key===admin : method==="publish" ? key===admin || key===publisher :
        ["write","writeBase64","append","delete","edit","replaceSection","move","commit","rebase","unstage"].includes(method) ? writable : true;
      assert.equal(names.includes(method),expected,method);
      assert.equal(manual.includes(method),expected,method);
    }
    assert.match(await run('return sdk.help("find")'),/segments/);
    assert.match(await run('return sdk.help("grep")'),/2048/);
    if (key!==admin) await run('sdk.help("rollback")',"INVALID_PARAMETER");
    if (key!==admin && key!==publisher) await run('sdk.help("publish")',"INVALID_PARAMETER");
    if (writable) {
      assert.match(await run('return sdk.help("edit")'),/replaceSection.*move/);
      assert.match(await run('return sdk.help("commit")'),/context.*hunks/);
    } else {
      await run('sdk.help("edit")',"INVALID_PARAMETER");
      for (const method of ["edit","replaceSection","move"]) {
        assert.equal((await run("sdk."+method+"()","SCRIPT_ERROR")).name,"TypeError");
      }
      await run('sdk.help("commit")',"INVALID_PARAMETER");
      assert.equal((await run('sdk.write("default","x","y")',"SCRIPT_ERROR")).name,"TypeError");
    }
    if (key===publisher) {
      await run('sdk.write("default","x","y")',"FORBIDDEN");
      for (const call of ['sdk.edit(ws,"x","a","b")','sdk.replaceSection(ws,"x",1,"")','sdk.move(ws,"a","b")']) {
        await run('const ws="default";'+call,"FORBIDDEN");
        await run('const ws="hidden";'+call,"NOT_FOUND");
      }
      await run('sdk.publish("default","x")',"FORBIDDEN");
    }
  }
});

test("staged text survives runs but is private and discarded on script failure", async t => {
  const { start, agent } = await sdkServer(t);
  const a = await start(agent), b = await start(agent);
  assert.equal(await a.run('sdk.write("default","a.md","one");return sdk.read("default","a.md")'), "one");
  await b.run('return sdk.read("default","a.md")', "NOT_FOUND");
  await a.run('sdk.write("default","a.md","wrong"); throw 42', "SCRIPT_ERROR");
  assert.equal(await a.run('return sdk.read("default","a.md")'), "one");
  assert.equal((await a.run('return sdk.diff("default","a.md")')).items[0].lines[0], "+one");
  assert.equal((await a.run("return sdk.status()")).items.length, 1);
});

test("commit spans workspaces, rebases disjoint edits and checkpoints before output errors", async t => {
  const { start, api } = await sdkServer(t);
  await api("workspaces","POST",{ name:"second" });
  const a = await start(), b = await start();
  await a.run('sdk.write("default","a","A");sdk.write("second","b","B")');
  assert.equal((await b.run('sdk.write("default","x","X");return sdk.commit("other")')).rev, 1);
  await a.run('return sdk.read("default","x")', "NOT_FOUND");
  await a.run('sdk.commit("both");sdk.write("default","a","lost");return "x".repeat(1200000)', "OUTPUT_LIMIT");
  const details = await (await api("revisions/2")).json();
  assert.equal(details.message, "both");
  assert.deepEqual(details.changes.map((c: {path:string}) => c.path), ["a","b"]);
  assert.deepEqual(await a.run('return [sdk.read("default","x"),sdk.read("default","a"),sdk.read("second","b")]'), ["X","A","B"]);
  await b.run('return sdk.read("default","a")', "NOT_FOUND");
  assert.deepEqual(await a.run("return [sdk.status().items,sdk.diff().items]"),[[],[]]);
  await a.run('sdk.commit("empty")', "NO_CHANGES");
  assert.equal((await (await api("history")).json()).headRev, 2);
});

test("CLI push -> run append and binary replacement -> pull uses committed bytes and types", async t => {
  const { url, agent, api } = await sdkServer(t);
  const local = tempDir(t);
  const write = join(local,"in"), out = join(local,"out");
  writeFileSync(write,"first");
  const env = { INF8N_URL:url, INF8N_TOKEN:agent };
  function cli(...args:string[]) {
    const p = invokeCli(args,env);
    assert.equal(p.status,0,p.stderr);
    return JSON.parse(p.stdout);
  }
  cli("push","default",write,"note.md","--mime","text/plain");
  const {session_id} = cli("start");
  const { result } = cli("run", session_id, `
    sdk.append("default","note.md","!");
    sdk.writeBase64("default","a.md","/wA=","application/octet-stream");
    const text = sdk.read("default","note.md");
    sdk.commit("append and add");
    return [text, sdk.readBase64("default","a.md")];
  `);
  assert.deepEqual(result,["first!", "/wA="]);
  assert.equal(cli("pull","default","note.md",out).type,"text");
  assert.equal(readFileSync(out,"utf8"),"first!");
  assert.equal(cli("pull","default","a.md",out+"2").type,"binary");
  assert.deepEqual(readFileSync(out+"2"),Buffer.from([255,0]));
  assert.notEqual(invokeCli(["push","default",write,"note.md","--if-version","1"],env).status,0);
  cli("run", session_id, 'sdk.delete("default","a.md");sdk.commit("remove")');
  assert.equal((await api("files?workspace=default&path=a.md")).status,404);
});

test("staging budget is shared, discard frees space, failed runs restore the prior checkpoint", async t => {
  const {start} = await sdkServer(t,{ INF8N_MAX_STAGING_BYTES:"1024" });
  const a = await start(), b = await start();
  const write = 'sdk.write("default","a","A".repeat(700))';
  await a.run(write);
  await b.run(write, "STAGING_LIMIT");
  await a.run('sdk.discard(); throw 1', "SCRIPT_ERROR");
  assert.equal(await a.run('return sdk.read("default","a").length'),700);
  await a.run("sdk.refresh()", "STAGING_NOT_EMPTY");
  await a.run("sdk.discard()");
  await b.run(write+';sdk.commit("B")');
  assert.equal(await a.run('sdk.refresh();return sdk.read("default","a").length'),700);
  await b.run('sdk.append("default","a","Z".repeat(700))', "STAGING_LIMIT");
  assert.equal(await b.run('return sdk.read("default","a").length'),700);
});

test("ABA and create-delete conflicts keep the entire attempted commit for paged recovery", async t => {
  const {start, api} = await sdkServer(t);
  const a = await start();
  await a.run('sdk.write("default","a","A");sdk.commit("base")');
  const b = await start();
  await b.run(`
    sdk.write("default","a","B");sdk.write("default","b","B");sdk.commit("temporary");
    sdk.write("default","a","A");sdk.delete("default","b");sdk.commit("undo");
  `);
  await a.run('sdk.write("default","a","mine")');
  const failure = await a.run(`
    sdk.write("default","b","also mine"); sdk.write("default","z","new");
    sdk.commit("must fail")
  `, "OCC_CONFLICT");
  assert.deepEqual(failure.conflicts, [
    { workspace:"default",path:"a",baseVersion:1,headVersion:3,deletedAtHead:false },
    { workspace:"default",path:"b",baseVersion:0,headVersion:3,deletedAtHead:true },
  ]);
  assert.equal((await (await api("history")).json()).headRev,3);
  assert.equal((await api("files?workspace=default&path=z")).status,404);
  const page = await a.run('return sdk.status({conflictsOnly:true,limit:1})');
  assert.equal(page.nextOffset,1);
  assert.deepEqual(page.items,[failure.conflicts[0]]);
  assert.deepEqual((await a.run('return sdk.status({conflictsOnly:true,limit:1,offset:1})')).items,[failure.conflicts[1]]);
  assert.equal((await a.run("return sdk.status()")).items.length,3);
  assert.deepEqual((await a.run('return sdk.diff("default","a")')).items,[{oldStart:1,oldLines:1,newStart:1,newLines:1,
    lines:["-A","\\ No newline at end of file","+mine","\\ No newline at end of file"]}]);
  assert.equal(await a.run('return sdk.read("default","z")'),"new");
  assert.equal(await a.run('sdk.discard(); sdk.refresh(); return sdk.read("default","a")'),"A");
});

test("staging and commit enforce workspace grants, protected and append-only paths, and tree integrity", async t => {
  const {start,agent,api} = await sdkServer(t);
  const a = await start(agent), owner = await start();
  await api("workspaces","POST",{ name:"private" });
  const reader = await (await api("tokens","POST",{name:"extra-reader", role:"reader",grants:[{workspace:"default",access:"ro"}]})).json();
  assert.equal((await (await start(reader.token)).run('sdk.write("default","a","bad")',"SCRIPT_ERROR")).name,"TypeError");
  await a.run('sdk.write("private","a","bad")',"NOT_FOUND");
  await a.run('sdk.write("default","../a","bad")',"INVALID_PATH");
  await a.run('sdk.write("default","p","staged")');
  const rules = [{ path:"p", scope:"exact",mode:"protected" },{path:"log",scope:"subtree",mode:"append-only"}];
  await api("rules?workspace=default","PUT",{rules});
  await a.run('sdk.commit("bad")',"FORBIDDEN");
  await a.run("sdk.discard()");
  await a.run('sdk.writeBase64("default","p","YQ==")',"FORBIDDEN");
  await a.run('sdk.writeBase64("default","log/x","YQ==");sdk.write("default","log/x","two")',"FORBIDDEN");
  await a.run('sdk.write("default","log/x","a");sdk.commit("create")');
  await a.run('sdk.append("default","log/x","b")',"FORBIDDEN");
  await a.run('sdk.delete("default","log/x")',"FORBIDDEN");
  await a.run('sdk.write("default","log","bad")',"PATH_CONFLICT");
  await a.run('sdk.write("default","dir","A");sdk.write("default","dir/x","B")',"PATH_CONFLICT");
  await a.run('sdk.write("default","dir/x","new")');
  await owner.run('sdk.write("default","dir","file");sdk.commit("parallel")');
  await a.run('sdk.commit("must not collide")',"PATH_CONFLICT");
  assert.equal((await api("files?workspace=default&path=dir/x")).status,404);
});

test("diff pages by path and hunk, binary diff is metadata only", async t => {
  const {start} = await sdkServer(t);
  const a = await start();
  await a.run('sdk.write("default","a","same\\nold\\ngap\\nend\\n");sdk.commit("start")');
  await a.run('sdk.writeBase64("default","z","/w==");sdk.write("default","a","same\\nnew\\ngap\\n")');
  const summary = await a.run('return sdk.diff({limit:1})');
  assert.equal(summary.nextOffset,1);
  assert.equal(summary.items[0].path,"a");
  const page = await a.run('return sdk.diff("default","a",{limit:1,context:0})');
  assert.deepEqual(page.items,[{oldStart:2,oldLines:1,newStart:2,newLines:1,lines:["-old","+new"]}]);
  assert.equal(page.nextOffset,1);
  assert.deepEqual((await a.run('return sdk.diff("default","a",{offset:1,context:0})')).items,
    [{oldStart:4,oldLines:1,newStart:3,newLines:0,lines:["-end"]}]);
  const binary = await a.run('return sdk.diff("default","z")');
  assert.deepEqual(binary.after,{type:"binary",size:1});
  assert.equal(binary.before,null);
  assert.equal(binary.items,undefined);
  await a.run('sdk.append("default","z","x")',"NOT_TEXT");
  await a.run('sdk.writeBase64("default","bad","/w==","text/plain")',"INVALID_TEXT");
});

test("bounded conflict report wins over pending output, full diff remains pageable", async t => {
  const {start} = await sdkServer(t);
  const a = await start(), b = await start();
  const write = 'for(let i=0;i<55;i++) sdk.write("default","file"+i,"x");';
  await b.run(write+'sdk.commit("first")');
  const error = await a.run(write+'console.log("a".repeat(1048000));sdk.commit("second")',"OCC_CONFLICT");
  assert.equal(error.truncated,true);
  assert.ok(error.conflicts.length < 55);
  const tail = await a.run('return sdk.status({conflictsOnly:true,limit:10,offset:50})');
  assert.equal(tail.items.length,5);
  assert.equal(tail.nextOffset,null);
});

test("CLI exposes conflict versions, not just HTTP status", async t => {
  const {start,url,agent} = await sdkServer(t);
  const a = await start(agent);
  const local = join(tempDir(t), "competing");
  writeFileSync(local,"other");
  assert.equal(invokeCli(["push","default",local,"a"],{INF8N_URL:url,INF8N_TOKEN:agent}).status,0);
  const p = invokeCli(["run",a.session_id,'sdk.write("default","a","mine");sdk.commit("second")'],
    { INF8N_URL:url,INF8N_TOKEN:agent });
  assert.notEqual(p.status,0);
  assert.match(p.stderr,/OCC_CONFLICT/);
  assert.match(p.stderr,/"headVersion":1/);
});

test("cancellation, memory limits and revocation prevent late commits and preserve checkpoints", async t => {
  const {start,api} = await sdkServer(t);
  const a = await start();
  await a.run('sdk.write("default","a","save")');
  await a.run('sdk.append("default","a","bad");new ArrayBuffer(42000000)', "MEMORY_LIMIT");
  const script = `
    sdk.append("default","a","late");
    const start = Date.now(); while(Date.now()-start < 850) {}
    sdk.commit("late");
  `;
  await assert.rejects(a.run(script,undefined,AbortSignal.timeout(400)),{name:"TimeoutError"});
  const token = await (await api("tokens","POST",{name:"extra-admin", role:"admin"})).json();
  const b = await start(token.token);
  const pending = b.run('sdk.write("default","a","x");'+script,"UNAUTHORIZED");
  await new Promise(resolve=>setTimeout(resolve,400));
  await api("tokens?id="+token.id,"DELETE");
  await pending;
  assert.equal(await a.run('return sdk.read("default","a")'),"save");
  assert.equal((await (await api("history")).json()).headRev,0);
});

test("expiry reclaims staging for an existing session before next sweep", async t => {
  const clock = join(tempDir(t),"clock");
  writeFileSync(clock,"0");
  const preload = `import { readFileSync } from "node:fs";
    const now = Date.now; Date.now = () => now() + Number(readFileSync(${JSON.stringify(clock)}, "utf8"));`;
  const {start} = await sdkServer(t,{INF8N_MAX_STAGING_BYTES:"1024",
    NODE_OPTIONS:"--import=data:text/javascript," + encodeURIComponent(preload)});
  const a = await start();
  const write = 'sdk.write("default","a","A".repeat(700))';
  await a.run(write);
  writeFileSync(clock,String(3600000));
  const b = await start();
  await b.run(write,"STAGING_LIMIT");
  writeFileSync(clock,String(24*3600000));
  await b.run(write);
  await a.run("return 1","SESSION_EXPIRED");
});

test("append to a large file is bounded by staging, not RPC response size", async t => {
  const {start,url,agent,api} = await sdkServer(t);
  const local = join(tempDir(t),"large");
  const size = 9*1024*1024;
  writeFileSync(local,"a".repeat(size));
  assert.equal(invokeCli(["push","default",local,"large"],{INF8N_URL:url,INF8N_TOKEN:agent}).status,0);
  const a = await start();
  await a.run('sdk.readBase64("default","large")',"RPC_LIMIT");
  await a.run('sdk.append("default","large","!");sdk.commit("append")');
  assert.equal((await (await api("tree?workspace=default")).json()).files[0].size,size+1);
});

test("oversized conflict still preserves edits across both workspaces", async t => {
  const {start,api} = await sdkServer(t);
  await api("workspaces","POST",{ name:"second" });
  const a = await start(), b = await start();
  const write = 'sdk.write("default","a".repeat(1050000),"conflict");';
  await a.run(write+'sdk.commit("winner")');
  const error = await b.run(write+'sdk.write("second","z","mine");sdk.commit("loser")',"OCC_CONFLICT");
  assert.equal(error.truncated,true);
  assert.deepEqual(error.conflicts,[]);
  assert.equal(await b.run('return sdk.read("second","z",{})'),"mine");
  assert.equal((await api("files?workspace=second&path=z")).status,404);
  assert.equal((await (await api("history")).json()).headRev,1);
});

test("cancelling an in-flight commit RPC leaves no late revision", async t => {
  const marker = join(tempDir(t),"delay");
  const slow = `import { isMainThread } from 'node:worker_threads';
    import { existsSync } from 'node:fs';
    if (!isMainThread && existsSync(${JSON.stringify(marker)})) await new Promise(resolve=>setTimeout(resolve,900));`;
  const {start,api} = await sdkServer(t,{NODE_OPTIONS:"--import=data:text/javascript," + encodeURIComponent(slow)});
  const a = await start();
  await a.run('sdk.write("default","a","save")');
  writeFileSync(marker,"1");
  await assert.rejects(a.run('sdk.commit("cancelled")',undefined,AbortSignal.timeout(400)),{name:"TimeoutError"});
  await new Promise(resolve=>setTimeout(resolve,1000));
  assert.equal((await (await api("history")).json()).headRev,0);
  assert.equal(await a.run('return sdk.read("default","a")'),"save");
});
