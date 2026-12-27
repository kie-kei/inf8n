import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { invokeCli, tempDir } from "./harness.ts";
import { sdkServer } from "./sdk-harness.ts";

test("commit limits UTF-8 message bytes without losing earlier staging or blocking history",async t=>{
  const {start,api,agent} = await sdkServer(t);
  const {run} = await start(agent);
  await run('sdk.write("default","file","saved")');
  await run('sdk.commit("я".repeat(4096)+"!")',"MESSAGE_LIMIT");
  assert.equal((await (await api("history")).json()).headRev,0);
  assert.equal((await run('return sdk.commit("я".repeat(4096))')).rev,1);
  assert.equal((await (await api("history")).json()).revisions[0].message,"я".repeat(4096));
  assert.equal(await (await api("files?workspace=default&path=file")).text(),"saved");
});

test("optional undefined is omitted across SDK methods; explicit null and bad arity still fail",async t=>{
  const {start} = await sdkServer(t);
  const {run} = await start();
  assert.deepEqual(await run(`
    sdk.writeBase64("default","a.md","IyBB",undefined);
    sdk.edit("default","a.md","A","A",undefined);
    sdk.diff("default","a.md",undefined);
    sdk.diff(undefined); sdk.status(undefined);
    sdk.commit("add",undefined);
    sdk.rebase();
    Array.prototype.push = () => { throw 1 };
    Object.defineProperty(Array.prototype,"0",{set(){throw 1}});
    sdk.publish("default","a.md",undefined,{idempotencyKey:"link"});
    sdk.tree("default",undefined,undefined,undefined);
    sdk.ls("default",undefined,undefined,{limit:1});
    sdk.history(undefined); sdk.search("A",undefined);
    sdk.workspaces(undefined);
    return [sdk.help(undefined)===sdk.help(),sdk.read("default","a.md",undefined),
      sdk.publish("default","a.md",undefined).rev];
  `),[true,"# A",1]);
  for (const call of ['sdk.help(null)','sdk.read("default","a.md",null)','sdk.read("default",undefined)',
    'sdk.publish("default","a.md",null)','sdk.rollback(0,null)','sdk.rollback(0,{},undefined)',
    'sdk.edit("default","a.md","A","B",null)','sdk.edit("default","a.md","A","B",{},undefined)',
    'sdk.move("default","a.md","b",null)','sdk.replaceSection("default","a.md",1,"",undefined)',
    'sdk.rebase(undefined)','sdk.unstage("default")','sdk.unstage("default","a",undefined)',
    'sdk.commit("bad",null)','sdk.commit("bad",{extra:1})','sdk.commit("bad",{idempotencyKey:" "})',
    'sdk.publish("default","a.md",null,{idempotencyKey:"link"})','sdk.publish("default","a.md",undefined,null)',
    'sdk.discard(undefined)','sdk.write("default","a.md",undefined)']) {
    await run(call,"INVALID_PARAMETER");
  }
  assert.equal((await run("return sdk.rollback(0,undefined)")).rev,2);
});

test("start tree matches its base_rev during concurrent commits and FTS reads",async t=>{
  const {start,api} = await sdkServer(t);
  for (let i=0;i<75;i++) assert.equal((await api("workspaces","POST",{name:"a"+i})).status,201);
  const writer = await start();
  await writer.run('sdk.write("default","file1","test");sdk.commit("1")');
  const writing = writer.run(`
    for(let i=2;i<=120;i++){
      sdk.delete("default","file"+(i-1));
      sdk.write("default","file"+i,"test");sdk.commit("next");
    }
  `);
  for (let i=0;i<200;i++) {
    if ((await (await api("history?limit=1")).json()).headRev > 1) break;
    await new Promise(resolve=>setTimeout(resolve,5));
  }
  const reads = Array.from({length:100},async()=>{
    const {base_rev,tree} = (await start()).preview;
    return [base_rev,tree.map((item:{path:string})=>item.path)];
  });
  const searches = Array.from({length:8},async()=> (await api("search?q=test")).json());
  const [,views,results] = await Promise.all([writing,Promise.all(reads),Promise.all(searches)]);
  for (const [rev,paths] of views) assert.deepEqual(paths,["file"+rev]);
  for (const result of results) assert.equal(result.results.length,1);
});

test("start uses its full workspace budget before tree entries, even beyond the first 100",async t=>{
  const {start,api} = await sdkServer(t);
  await (await start()).run('sdk.write("default","file","test");sdk.commit("init")');
  for(let i=0;i<100;i++) assert.equal((await api("workspaces","POST",{name:"w"+i})).status,201);
  const {preview:all} = await start();
  assert.equal(all.workspaces.length,101);
  assert.equal(all.tree[0].path,"file");
  assert.equal(all.truncated,false);
  await api("workspaces","POST",{name:"z".repeat(15000)});
  const {preview:page} = await start();
  assert.equal(page.workspaces.length,101);
  assert.equal(page.truncated,true);
  assert.deepEqual(page.tree,[]);
  assert.ok(Buffer.byteLength(JSON.stringify(page))<=16384);
});

test("workspace REST always includes pagination and cuts large pages at whole records",async t=>{
  const {api} = await sdkServer(t);
  const initial = await (await api("workspaces")).json();
  assert.equal(initial.truncated,false);
  assert.equal(initial.nextOffset,null);
  const expected = ["default"];
  for (let i=0;i<20;i++) {
    const name="w"+i.toString().padStart(2,"0")+"a".repeat(61000);
    expected.push(name);
    assert.equal((await api("workspaces","POST",{name})).status,201);
  }
  const first = await api("workspaces");
  const body = await first.text();
  assert.ok(Buffer.byteLength(body)<=1024*1024);
  const {workspaces,truncated,nextOffset} = JSON.parse(body);
  assert.equal(truncated,true);
  assert.equal(nextOffset,workspaces.length);
  const last = await (await api("workspaces?offset="+nextOffset)).json();
  assert.equal(last.nextOffset,null);
  assert.deepEqual([...workspaces,...last.workspaces].map(w=>w.name),expected);
});

test("oversized single tree record returns 413 rather than a non-advancing page",async t=>{
  const {start,api} = await sdkServer(t);
  const writer = await start();
  await writer.run('sdk.write("default","a".repeat(1048576),"body");sdk.commit("long path")');
  const response = await api("tree?workspace=default");
  assert.equal(response.status,413);
  assert.deepEqual(await response.json(),{error:"OUTPUT_LIMIT"});
  await writer.run('return sdk.tree("default")',"OUTPUT_LIMIT");
  for (const code of ['return sdk.find("*")','return sdk.grep("body")']) {
    const result = await api("run","POST",{session_id:writer.session_id,code});
    assert.equal(result.status,413);
    assert.deepEqual(await result.json(),{error:"OUTPUT_LIMIT"});
  }
});

test("Setext excludes frontmatter, lists and quotes without shifting CRLF section offsets",async t=>{
  const {run} = await (await sdkServer(t)).start();
  const body = "Глава\r\n---\r\n- first\r\n---\r\n1) second\r\n===\r\n> quote\r\n---\r\n";
  const source = "---\r\n# comment\r\ntitle: metadata\r\n---\r\n"+body+"# Next";
  const heads = await run('sdk.write("default","a.md",'+JSON.stringify(source)+');return sdk.outline("default","a.md")');
  assert.deepEqual(heads.map((h:{title:string})=>h.title),["Глава","Next"]);
  assert.equal(heads[0].line,5);
  assert.equal(heads[0].size,Buffer.byteLength(body));
  assert.equal(await run('return sdk.readSection("default","a.md",5)'),body);
  const other = await run('sdk.write("default","b.md","---\\ntitle: normal\\n# Keep");return sdk.outline("default","b.md")');
  assert.equal(other[0].title,"Keep");
});

test("JSON budgets stop at the first oversized prefix, before later getters or toJSON",async t=>{
  const {run} = await (await sdkServer(t)).start();
  for (const prefix of [
    'Array(65000).fill(12345678901234568)',
    'Array(200).fill({["k".repeat(6000)]:0})',
    'Array(1100).fill(Array(500).fill(null))',
    '"\\u0001".repeat(180000)',
    '"😺".repeat(270000)',
    'Array(120000).fill("a\\n\\t\\\\")',
  ]) {
    await run('return ['+prefix+', {toJSON(){throw Error("visited too late")}}]',"OUTPUT_LIMIT");
  }
  await run('sdk.help([Array(1500).fill({["k".repeat(6000)]:false}),{get x(){throw 1}}])',"RPC_LIMIT");
  assert.deepEqual(await run(`
    let reads = 0;
    const value = {get x(){return ++reads}, no:undefined, "":1, y:{toJSON(){return ++reads}}};
    return [value,value,{z:NaN},null,undefined,,false,0,1e30,"😺"];
  `),[{x:1,"":1,y:2},{x:3,"":1,y:4},{z:null},null,null,null,false,0,1e30,"😺"]);
});

test("all four client commands honor --url and --token over environment defaults",async t=>{
  const {url,agent} = await sdkServer(t);
  const local = tempDir(t);
  const file = join(local,"note");
  writeFileSync(file,"test");
  function cli(...args:string[]) {
    const command = invokeCli([...args,"--url",url,"--token",agent],{
      INF8N_URL:"not-a-url",INF8N_TOKEN:"invalid",
    });
    assert.equal(command.status,0,command.stderr);
    assert.ok(!command.stdout.includes(agent));
    return JSON.parse(command.stdout);
  }
  assert.equal(cli("push","default",file,"note").version,1);
  const {session_id} = cli("start");
  assert.equal(cli("run",session_id,'return sdk.read("default","note")').result,"test");
  assert.equal(cli("pull","default","note",file+".copy").version,1);
  assert.equal(readFileSync(file+".copy","utf8"),"test");
});

test("JSON budget includes UTF-8, separators and stdout at the exact byte boundary",async t=>{
  const {run} = await (await sdkServer(t)).start();
  const result = {key:["😺","\n",null,1,false,""]};
  const remaining = 1024*1024-Buffer.byteLength(JSON.stringify({result,stdout:"log\n"}));
  const code = (n:number)=>'console.log("log");return {key:["😺","\\n",null,1,false,"a".repeat('+n+')]};';
  assert.equal((await run(code(remaining))).key[5].length,remaining);
  await run(code(remaining+1),"OUTPUT_LIMIT");
  await run('const x={};x.x=x;return x',"SCRIPT_ERROR");
  assert.deepEqual(await run('return [new String("x"),new Boolean(false),new Number(42),new Date(0)]'),
    ["x",false,42,"1970-01-01T00:00:00.000Z"]);
});

test("logging from a result getter shares the output budget before later getters execute",async t=>{
  const {run} = await (await sdkServer(t)).start();
  for (const code of [
    'return {get x(){console.log("a".repeat(600000));return "b".repeat(600000)},get y(){throw 1}}',
    'return ["x".repeat(600000), {toJSON(){console.log("b".repeat(600000));throw 1}}]',
  ]) await run(code,"OUTPUT_LIMIT");
  assert.deepEqual(await run('return {get x(){console.log("ok");return 42}}'),{x:42});
});

test("Setext ignores list and quote continuations, indented comments and quoted YAML keys",async t=>{
  const {run} = await (await sdkServer(t)).start();
  const doc = [
    "---","  # comment",'"key:part": value',"---","# Title",
    "- list","  more","---","> quote","lazy continuation","---",
    "Real section","---","body",
  ].join("\n");
  const headings = await run('sdk.write("default","a.md",'+JSON.stringify(doc)+');return sdk.outline("default","a.md")');
  assert.deepEqual(headings.map((h:{line:number;title:string})=>[h.line,h.title]),[[5,"Title"],[12,"Real section"]]);
});
