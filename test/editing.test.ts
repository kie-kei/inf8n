import assert from "node:assert/strict";
import { test } from "node:test";
import { sdkServer } from "./sdk-harness.ts";

test("unified hunks preserve line boundaries, empty ranges and missing newlines", async t => {
  const {run} = await (await sdkServer(t)).start();
  const marker = "\\ No newline at end of file";
  async function compare(before: string, after: string, context = 0) {
    return run(`sdk.write("default","a",${JSON.stringify(before)}); sdk.commit("base");
      sdk.write("default","a",${JSON.stringify(after)}); return sdk.diff("default","a",{context:${context}})`);
  }
  const base = "a\nb\nc\nd\ne\n";
  assert.deepEqual((await compare(base,"+\n"+base,3)).items,[
    {oldStart:1,oldLines:3,newStart:1,newLines:4,lines:["++"," a"," b"," c"]}]);
  assert.deepEqual((await compare(base,"+\n"+base)).items,[
    {oldStart:0,oldLines:0,newStart:1,newLines:1,lines:["++"]}]);
  assert.deepEqual((await compare(base,"a\nx\nb\nc\nd\ne\n")).items,[
    {oldStart:1,oldLines:0,newStart:2,newLines:1,lines:["+x"]}]);
  assert.deepEqual((await compare("a","a\n")).items[0].lines,["-a",marker,"+a"]);
  assert.deepEqual((await compare("a\nb","a\nb\nc\n")).items,[
    {oldStart:2,oldLines:1,newStart:2,newLines:2,lines:["-b",marker,"+b","+c"]}]);
  assert.deepEqual((await compare("a\nb\nc\n","a\nb")).items,[
    {oldStart:2,oldLines:2,newStart:2,newLines:1,lines:["-b","-c","+b",marker]}]);
  assert.deepEqual((await compare("hello\r\n","hello\n")).items[0].lines,["-hello\r","+hello"]);
  const same = await compare(base,base);
  assert.deepEqual([same.items,same.truncated,same.nextOffset],[[],false,null]);
  for (const context of [-1,11,1.5]) await run(`sdk.diff("default","a",{context:${context}})`,"INVALID_PARAMETER");
  await run('sdk.diff("default","a",{unknown:1})',"INVALID_PARAMETER");
  await run('sdk.diff("default","missing")',"NOT_FOUND");
});

test("diff limits line count, edit distance and oversized pages independently", async t => {
  const {run} = await (await sdkServer(t)).start();
  await run('sdk.write("default","a","\\n".repeat(40001));sdk.diff("default","a")',"DIFF_TOO_LARGE");
  await run('sdk.write("default","a","a\\n".repeat(2049));sdk.commit("base")');
  await run('sdk.write("default","a","b\\n".repeat(2048));sdk.diff("default","a")',"DIFF_TOO_LARGE");
  assert.equal(await run('sdk.write("default","a","b\\n".repeat(2047));return sdk.diff("default","a").items[0].lines.length'),4096);
  await run('sdk.write("default","a","a".repeat(1048576));sdk.diff("default","a")',"OUTPUT_LIMIT");
  await run('sdk.write("default","a","a\\ngap\\nb\\n");sdk.commit("separate")');
  const first = await run('sdk.write("default","a","x\\ngap\\n"+"b".repeat(1048576));return sdk.diff("default","a",{context:0})');
  assert.equal(first.nextOffset,1);
  await run('sdk.diff("default","a",{context:0,offset:1})',"OUTPUT_LIMIT");
});

test("large sections, moves and literal edits bypass the RPC read cap; diff enforces its own byte cap", async t => {
  const {run} = await (await sdkServer(t)).start();
  await run(`sdk.write("default","a.md","# Title\\n");
    for(let i=0;i<9;i++) sdk.append("default","a.md","x".repeat(1024*1024));`);
  await run('sdk.diff("default","a.md")',"OUTPUT_LIMIT");
  await run('sdk.commit("large");sdk.edit("default","a.md","Title","New")');
  await run('sdk.diff("default","a.md")',"DIFF_TOO_LARGE");
  await run('sdk.edit("default","a.md","x","x".repeat(10000),{replaceAll:true})',"STAGING_LIMIT");
  assert.equal(await run(`sdk.move("default","a.md","b");sdk.replaceSection("default","b",1,"# End");
    return sdk.read("default","b")`),"# End");
});

test("edit counts non-overlapping literal matches, preserves MIME and validates no-ops", async t => {
  const {run} = await (await sdkServer(t)).start();
  await run('sdk.writeBase64("default","a.md","YWFh","text/plain");sdk.writeBase64("default","z","/w==");sdk.commit("base")');
  const edit = 'sdk.edit("default","a.md",';
  await run(edit+'"","b")',"INVALID_PARAMETER");
  await run(edit+'"a","b",{unknown:true})',"INVALID_PARAMETER");
  await run('sdk.edit("default","missing.txt","","b")',"INVALID_PARAMETER");
  await run('sdk.edit("default","missing.txt","\\0","b")',"INVALID_TEXT");
  await run('sdk.edit("default","missing.txt","a","b")',"NOT_FOUND");
  await run(edit+'"z","z")',"MATCH_NOT_FOUND");
  assert.equal((await run(edit+'"a","a")',"MULTIPLE_MATCHES")).count,3);
  await run('sdk.edit("default","z","x","x")',"NOT_TEXT");
  assert.deepEqual(await run(`return [${edit}"aa","aa"),sdk.status().items]`),
    [{path:"a.md",type:"text",size:3,replacements:1},[]]);
  assert.equal(await run(`${edit}"aa","$&$$");return sdk.read("default","a.md")`),"$&$$a");
  assert.deepEqual(await run(`return [${edit}"$","",{replaceAll:true}),sdk.read("default","a.md")]`),
    [{path:"a.md",type:"text",size:2,replacements:3},"&a"]);
  for (const value of ['"\\0"','"\\ud800"']) {
    await run(`${edit}${value},"a")`,"INVALID_TEXT");
    await run(`${edit}"a",${value})`,"INVALID_TEXT");
    await run(`sdk.replaceSection("default","a.md",1,${value})`,"INVALID_TEXT");
  }
  for (const path of ["a.md","z"]) await run(`sdk.replaceSection("default","${path}",1,"")`,"NOT_MARKDOWN");
});

test("replaceSection uses outline boundaries and preserves separators but not a forced final LF", async t => {
  const srv = await sdkServer(t,{INF8N_MAX_STAGING_BYTES:"512"});
  const put = await fetch(srv.url+"/api/files?workspace=default&path=big.md",{
    method:"PUT",headers:{authorization:"Bearer "+srv.admin,"content-type":"text/markdown"},body:"# Big\n"+"x".repeat(600),
  });
  assert.equal(put.status,201);
  const {run} = await srv.start();
  await run('sdk.edit("default","big.md","x","y")',"STAGING_LIMIT");
  await run('sdk.replaceSection("default","big.md",1,"")',"STAGING_LIMIT");
  await run('sdk.replaceSection("default","missing.md",0,"")',"INVALID_PARAMETER");
  await run('sdk.replaceSection("default","missing.md",1,"")',"NOT_FOUND");
  for (const nl of ["\n","\r\n"]) {
    const prefix = ["---","title: Пример","---",""].join(nl);
    const section = ["Title","===","## Child","```","# Fake","```",""].join(nl);
    const source = prefix+section+"# Next";
    await run(`sdk.write("default","a.md",${JSON.stringify(source)});sdk.commit("base")`);
    const replace = 'sdk.replaceSection("default","a.md",';
    assert.deepEqual(await run(`${replace}4,sdk.readSection("default","a.md",4));return sdk.status().items`),[]);
    await run(`${replace}4,"x".repeat(400))`,"STAGING_LIMIT");
    assert.equal(await run(`${replace}4,"# New");return sdk.read("default","a.md")`),prefix+"# New"+nl+"# Next");
    assert.equal(await run(`${replace}4,"");return sdk.read("default","a.md")`),prefix+"# Next");
    assert.equal(await run(`${replace}4,"# Last");return sdk.read("default","a.md")`),prefix+"# Last");
  }
  for (const id of [0,-1,1.5,"1"]) await run(`sdk.replaceSection("default","a.md",${JSON.stringify(id)},"")`,"INVALID_PARAMETER");
  await run('sdk.replaceSection("default","a.md",90,"")',"NOT_FOUND");
});

test("move charges the net batch, handles ancestor swaps and rolls back both paths", async t => {
  const {run} = await (await sdkServer(t,{INF8N_MAX_STAGING_BYTES:"1024"})).start();
  await run('sdk.write("default","a","x".repeat(700))');
  assert.deepEqual(await run('sdk.move("default","a","a/b");return sdk.status().items.map(i=>i.path)'),["a/b"]);
  await run('sdk.move("default","a/b","a");throw 1',"SCRIPT_ERROR");
  await run('sdk.move("default","a","x")',"NOT_FOUND");
  await run('sdk.move("default","a/b","a/b")',"INVALID_PARAMETER");
  await run('sdk.write("default","a/c","c");sdk.move("default","a/b","a")',"PATH_CONFLICT");
  await run('sdk.move("default","a/b","a");sdk.commit("base")');
  assert.deepEqual(await run('sdk.move("default","a","a/b");return sdk.status().items.map(i=>i.kind)'),["deleted","created"]);
  await run('sdk.commit("move")');
  assert.equal(await run('return sdk.read("default","a/b").length'),700);
  await run('sdk.read("default","a")',"NOT_FOUND");
  await run('sdk.writeBase64("default","bin","AP8=");sdk.writeBase64("default","text.md","YQ==","text/plain");sdk.commit("files")');
  await run('sdk.move("default","bin","text.md")',"PATH_CONFLICT");
  assert.deepEqual(await run(`const a=sdk.move("default","bin","image.md"),b=sdk.move("default","text.md","other.md");
    sdk.commit("both");return [a,b.type,sdk.readBase64("default","image.md"),sdk.read("default","other.md")]`),
    [{from:"bin",to:"image.md",type:"binary",size:2},"text","AP8=","a"]);
});

test("path policies apply to edits and both ends of a move, including a staged deletion", async t => {
  const {start,agent,api} = await sdkServer(t);
  const {run} = await start(agent);
  await run(`for(const p of ["p.md","log/x.md","log/y.md","a.md"]) sdk.write("default",p,"# A");
    sdk.commit("base");sdk.delete("default","log/y.md")`);
  await api("rules?workspace=default","PUT",{rules:[{path:"log",scope:"subtree",mode:"append-only"},{path:"p.md",scope:"exact",mode:"protected"}]});
  for (const p of ["p.md","log/x.md"]) {
    await run(`sdk.edit("default","${p}","A","B")`,"FORBIDDEN");
    await run(`sdk.replaceSection("default","${p}",1,"")`,"FORBIDDEN");
    await run(`sdk.move("default","${p}","b")`,"FORBIDDEN");
  }
  for (const p of ["p.md","log/y.md"]) await run(`sdk.move("default","a.md","${p}")`,"FORBIDDEN");
  await run('sdk.discard();sdk.move("default","a.md","log/new");sdk.commit("capture")');
  await run('sdk.write("default","log/newer","capture");sdk.write("default","src","overwrite");sdk.move("default","src","log/newer")',"PATH_CONFLICT");
});
