import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { initWithAgent, invokeCli, serverClock, tempDir } from "./harness.ts";
import { sdkServer } from "./sdk-harness.ts";

test("system paths stay protected without path rules, after authorization and before OCC", async t => {
  const s = await sdkServer(t);
  const rules = "rules?workspace=default";
  assert.deepEqual(await (await s.api(rules,"PUT",{rules:[]})).json(),{rules:[]});
  assert.deepEqual(await (await s.api(rules)).json(),{rules:[]});
  const file = "files?workspace=default&path=.sdk/a.js";
  assert.equal((await s.api(file,"PUT","x")).status,201);
  for (const method of ["PUT","DELETE"]) {
    for (const path of [".sdk",".sdk/a.js",".sdk/sub/b.txt"])
      assert.equal((await s.api("files?workspace=default&path="+path,method,undefined,s.agent)).status,403);
  }
  assert.equal((await s.api(file,"GET",undefined,s.agent)).status,200);
  const push = invokeCli(["push","default","README.md",".sdk/README.md"],{INF8N_URL:s.url,INF8N_TOKEN:s.agent});
  assert.notEqual(push.status,0);
  assert.match(push.stderr,/FORBIDDEN/);
  assert.equal((await s.api(file,"PUT","x","invalid")).status,401);
  const {run} = await s.start(s.agent);
  assert.equal(await run('return sdk.read("default",".sdk/a.js")'),'"x"');
  for (const code of ['write("default",".sdk","x")','writeBase64("default",".sdk/b","YQ==")',
    'edit("default",".sdk/a.js","x","y")','replaceSection("default",".sdk/a.md",1,"")',
    'move("default",".sdk/a.js","out")','move("default","a",".sdk/a.js")',
    'append("default",".sdk/a.js","y")','delete("default",".sdk/a.js")'])
    await run("sdk."+code,"FORBIDDEN");
  await run('sdk.write("hidden",".sdk","x")',"NOT_FOUND");
  await s.api("tokens?id=2","PUT",{grants:[{workspace:"default",access:"ro"}]});
  await run('sdk.write("default",".sdk","x")',"SCRIPT_ERROR");
  assert.equal((await s.api(file,"PUT","x",s.agent)).status,403);
});

async function upgradeLegacy(s: Awaited<ReturnType<typeof sdkServer>>) {
  await s.stop();
  const db = new DatabaseSync(join(s.dir,"inf8n.sqlite"));
  db.exec("DROP TABLE sdk_trusted_versions; DROP TABLE sdk_helper_cache; PRAGMA user_version=11");
  db.close();
  await s.restart();
}

test("upgrade trusts no legacy helpers; rollback restores trust even for identical bytes", async t => {
  const s = await sdkServer(t);
  const path = "files?workspace=default&path=.sdk/old.js";
  const save = (suffix = "") => fetch(s.url+"/api/"+path+suffix,{
    method:"PUT",body:"export default 42",headers:{authorization:"Bearer "+s.admin},
  });
  assert.equal((await save()).status,201);
  await upgradeLegacy(s);
  const legacy = [{workspace:"default",name:"old",error:"UNTRUSTED"}];
  const before = await s.start();
  assert.deepEqual(before.preview.helpers,legacy);
  assert.deepEqual(await before.run("return Object.keys(sdk.ext)"),[]);
  await before.run('sdk.write("default",".sdk/old.js","export default 1")');
  assert.deepEqual(await before.run("return Object.keys(sdk.ext)"),[]);
  assert.equal((await save("&ifVersion=1")).status,200);
  assert.deepEqual((await s.start()).preview.helpers,[{workspace:"default",name:"old",exports:["default"],summary:null}]);
  assert.equal((await s.api("rollback","POST",{targetRev:1,expectedHead:2})).status,201);
  const three = await s.start();
  assert.deepEqual(three.preview.helpers,legacy);
  assert.deepEqual(await three.run("return Object.keys(sdk.ext)"),[]);
  assert.deepEqual(await three.run("return sdk.rollback(2)"),{rev:4,changed:1});
  assert.equal((await s.start()).preview.helpers[0].error,undefined);
  await three.run(`sdk.rollback(1);
    sdk.write("default",".sdk/main.js","import './old.js'");sdk.commit("import legacy")`);
  await three.run("return sdk.ext.default.main","SCRIPT_ERROR");
});

test("lazy modules share one run-start snapshot, console, SDK rights and audited imports", async t => {
  const s = await sdkServer(t);
  const a = await s.start();
  assert.ok(!("helpers" in a.preview));
  await a.run(`
    sdk.write("default",".sdk/lib/a.js","export {n} from '../counter.js'");
    sdk.write("default",".sdk/counter.js","export const n = globalThis.loads = (globalThis.loads||0)+1");
    sdk.write("default",".sdk/main.js",\`import {n} from "./lib/a.js";
      console.log(sdk.whoami().role);
      export default async () => n; export const tag="old"\`);
    sdk.commit("helpers")`);
  const b = await s.start(s.agent);
  assert.deepEqual(await b.run("return [Object.keys(sdk.ext),Object.keys(sdk.ext.default),globalThis.loads]"),
    [["default"],["counter","main"],null]);
  const {result,stdout} = await (await s.api("run","POST",{session_id:b.session_id,code:`
    const m=sdk.ext.default.main;
    return [await m.default(),m===sdk.ext.default.main,sdk.ext.default.counter.n,loads,m.tag]`},s.agent)).json();
  assert.deepEqual(result,[1,true,1,1,"old"]);
  assert.equal(stdout,"agent\n");
  const {events:[log,keys]} = await (await s.api("audit?sessionId="+b.session_id)).json();
  assert.equal(keys.rpcCount,0);
  assert.equal(log.methods.ext,3);
  assert.deepEqual(log.reads,["main","lib/a","counter"].map(name=>({m:"ext",ws:"default",path:".sdk/"+name+".js",ok:true})));
  assert.equal(await a.run(`
    sdk.write("default",".sdk/main.js","export const tag='new'");
    sdk.commit("replace"); return sdk.ext.default.main.tag`),"old");
  assert.equal(await a.run("return sdk.ext.default.main.tag"),"new");
  assert.equal(await b.run("sdk.refresh();return sdk.ext.default.main.tag"),"old");
  assert.equal(await b.run("return sdk.ext.default.main.tag"),"new");
  assert.match(await b.run('return sdk.help("ext")'),/sdk\.ext/);
});

test("hardened namespace, sticky failures, cycles, top-level await and import confinement", async t => {
  const s = await sdkServer(t);
  const a = await s.start();
  for (const name of ["constructor","then","__proto__"])
    assert.equal((await s.api("workspaces","POST",{name})).status,201);
  const modules = {
    ok:"export default 42",
    boom:"globalThis.times=(globalThis.times||0)+1;throw Error('ouch')",
    cycle:"sdk.ext.default.loop",loop:"sdk.ext.default.cycle",
    wait:"await 1; sdk.write('default','leaked','x'); export default 1",
    escape:"import '../bad.js'",cross:"import 'ext:then/.sdk/ok.js'",
    emptySeg:"import './ok.js/'",dblSlash:"import './/ok.js'",
    huge:"import './big.js'",binary:"import './bytes.js'",bad:"import './missing.js'",
  };
  await a.run(`
    for(const ws of ["constructor","then","__proto__"]) sdk.write(ws,".sdk/ok.js","export default 1");
    for(const [k,v] of Object.entries(${JSON.stringify(modules)})) sdk.write("default",".sdk/"+k+".js",v);
    sdk.write("default","bad.js","export default 0");
    sdk.write("default",".sdk/big.js"," ".repeat(65537));
    sdk.writeBase64("default",".sdk/bytes.js","YQ==","application/octet-stream");
    sdk.commit("test")`);
  assert.deepEqual(await a.run(`
    const e=sdk.ext, d=e.default;
    const bad=()=>{throw 0};
    Object.defineProperty=Object.freeze=Object.keys=Reflect.defineProperty=Map.prototype.get=Map.prototype.set=bad;
    const m=d.ok;
    return [e.constructor.ok.default,e.then.ok.default,e.__proto__.ok.default,m.default,d.ok===m,
      ...[e,d,m].map(x=>Object.isFrozen(x)&&Object.getPrototypeOf(x)===null)]`),[1,1,1,42,true,true,true,true]);
  assert.deepEqual(await a.run(`
    const e=sdk.ext.default, errors=[];
    for(const name of ["boom","boom","loop","escape","cross","emptySeg","dblSlash","huge","binary","bad"]){
      try{void e[name]}catch(x){errors.push(x.message)}
    }
    for(const spec of ["node:http","ext:default/.sdk/boom.js","./ok.js"]){
      try{await import(spec);return spec}catch{}
    }
    return [times,errors.length,...errors.slice(0,3)]`),
    [1,10,"ouch","ouch","Circular helper load"]);
  const tla = await a.run("try{void sdk.ext.default.wait}catch{} await Promise.resolve(); return 1","SCRIPT_ERROR");
  assert.equal(tla.message,"Top-level await is not supported in helpers");
  assert.deepEqual(await a.run("return sdk.status().items"),[]);
  const err = await a.run("return sdk.ext.default.boom","SCRIPT_ERROR");
  assert.match(err.stack,/<ext:default\/.sdk\/boom.js>:1:/);
});

test("probe isolates failures, measures memory and caches clipped metadata without SDK access", async t => {
  const s = await sdkServer(t);
  const a = await s.start();
  const sources = {
    alloc:"export const a=new Uint8Array(10*1024*1024)",
    badSurrogate:'export const description="\\uD800\\0\\0";export default 1',
    broken:"export const = 1",
    hardOom:"export const a=new Uint8Array(8*1024*1024-90000);const b=[];while(true)b.push([1,2,3,4])",
    loop:"while(true){}",
    manyExports:Array.from({length:35},(_,i)=>"export const e"+String(i).padStart(2,"0")+"="+i).join(";"),
    misleading:"throw Error('out of memory')",
    needsSdk:"export const me = sdk.whoami().role",
    pending:"await 1",
    summary:"\n// @summary hello   \nexport const description='bad\\tstring';export default 1",
    valid:"// @summary ignored\nexport const description='🙂'.repeat(31), a=1;export default 2",
  };
  await a.run(`for(const [k,v] of Object.entries(${JSON.stringify(sources)}))
    sdk.write("default",".sdk/"+k+".js",v);sdk.commit("metadata")`);
  const {preview,run} = await s.start(s.agent);
  assert.deepEqual(preview.helpers,[
    {name:"alloc",error:"MEMORY_LIMIT"},
    {name:"badSurrogate",exports:["default","description"],summary:null},
    {name:"broken",error:"SYNTAX_ERROR"},
    {name:"hardOom",error:"MEMORY_LIMIT"},
    {name:"loop",error:"TIMEOUT"},
    {name:"manyExports",exports:Array.from({length:32},(_,i)=>"e"+String(i).padStart(2,"0")),summary:null},
    {name:"misleading",error:"LOAD_ERROR"},{name:"needsSdk",error:"LOAD_ERROR"},
    {name:"pending",error:"TOP_LEVEL_AWAIT"},
    {name:"summary",exports:["default","description"],summary:"hello"},
    {name:"valid",exports:["a","default","description"],summary:"🙂".repeat(29)+"…"},
  ].map(item=>({workspace:"default",...item})));
  assert.equal(await run("return sdk.ext.default.needsSdk.me"),"agent");
});

test("concurrency 1 and 3 reserve every active session during sweep and staging accounting", async t => {
  for (const n of [1,3]) {
    const clock = serverClock(t);
    const s = await sdkServer(t,{...clock.env,INF8N_MAX_CONCURRENT_RUNS:String(n),INF8N_MAX_STAGING_BYTES:"450"});
    const active = [];
    for (let i=0;i<n;i++) {
      const session = await s.start();
      await session.run('sdk.write("default","a","draft")');
      active.push(session);
    }
    const controller = new AbortController();
    const running = active.map(a=>a.run('sdk.write("default","a","updated"); while(true){}',
      undefined,controller.signal).catch(e=>e));
    try {
      await sleep(500);
      clock.shift(25*60*60*1000);
      const extra = await s.start(); // Sweep must protect every active ID past its TTL.
      for (const session of active) await session.run("return 0","SESSION_BUSY");
      const response = await s.api("run","POST",{session_id:extra.session_id,code:"return 1"});
      assert.equal(response.status,503);
      assert.equal((await response.json()).error,"SERVER_BUSY");
    } finally {
      controller.abort();
      await Promise.all(running);
      await s.stop();
    }
  }
  assert.match(readFileSync("compose.yaml","utf8"),/INF8N_MAX_CONCURRENT_RUNS: "2"/);
});

test("invalid run limits fail at startup and release the data directory", t => {
  const dir = tempDir(t);
  initWithAgent(dir);
  for (const limit of ["0","-1","65","abc","1.0"," 2","2e0"]) {
    const cli = invokeCli(["serve","--data-dir",dir,"--port","0"],{INF8N_MAX_CONCURRENT_RUNS:limit});
    assert.match(cli.stderr,/Invalid INF8N_MAX_CONCURRENT_RUNS/);
    assert.ok(!existsSync(join(dir,".serve.lock")));
  }
});

test("probe unavailable: durable PUT and commit, no QuickJS at startup or preview, lazy fallback", async t => {
  const marker = join(tempDir(t),"launches");
  const preload = `
    import child from "node:child_process";
    import {appendFileSync} from "node:fs";
    import {syncBuiltinESMExports} from "node:module";
    const original = child.spawn;
    child.spawn = (cmd,args,...rest) => {
      const probe = args.some(a=>a.endsWith("/probe.ts"));
      appendFileSync(${JSON.stringify(marker)},probe?"P":"R");
      if (probe) throw Error("sandbox unavailable");
      return original(cmd,args,...rest);
    };
    syncBuiltinESMExports();`;
  const s = await sdkServer(t,{NODE_OPTIONS:"--import=data:text/javascript,"+encodeURIComponent(preload)});
  const url = s.url+"/api/files?workspace=default&path=.sdk/foo.js";
  assert.equal((await fetch(url,{method:"PUT",body:"export default 7",headers:{authorization:"Bearer "+s.admin}})).status,201);
  const a = await s.start();
  await a.run('sdk.write("default",".sdk/sub.js","export default 1"); sdk.commit("add")');
  await s.restart();
  const b = await s.start();
  assert.deepEqual(b.preview.helpers,["foo","sub"].map(name=>({name,workspace:"default",exports:null,summary:null})));
  assert.equal(readFileSync(marker,"utf8"),"PRP");
  assert.equal(await b.run("return sdk.ext.default.foo.default"),7);
});

test("cache tracks dependency sets, version types, deletes and rollback", async t => {
  const s = await sdkServer(t);
  const a = await s.start();
  await s.api("workspaces","POST",{name:"other"});
  await a.run(`
    for (const ws of ["default","other"]) sdk.write(ws,".sdk/main.js","export {n} from './lib.js'");
    sdk.write("default",".sdk/lib.js","export const n=1");
    sdk.write("default",".sdk/big.js"," ".repeat(65537));
    for (const k of ["constructor","then","bad-name","nested/no","toString"])
      sdk.write("default",".sdk/"+k+".js","export default 0");
    sdk.commit("add")`);
  const initial = (await s.start()).preview.helpers;
  assert.deepEqual(initial,[
    {workspace:"default",name:"lib",exports:["n"],summary:null},
    {workspace:"default",name:"main",exports:["n"],summary:null},
    {workspace:"other",name:"main",error:"LOAD_ERROR"},
    {workspace:"default",name:"big",error:"TOO_LARGE"},
  ]);
  assert.equal((await s.api("files?workspace=default&path=.sdk/lib.js&ifVersion=1","DELETE")).status,200);
  assert.equal((await s.start()).preview.helpers[0].error,"LOAD_ERROR");
  const body = "export const n=1";
  const uri = s.url+"/api/files?workspace=default&path=.sdk/lib.js";
  assert.equal((await fetch(uri,{method:"PUT",body,headers:{
    authorization:"Bearer "+s.admin,"content-type":"application/octet-stream"}})).status,201);
  const {preview,run} = await s.start(s.agent);
  assert.deepEqual(preview.helpers.map((h:{error:string})=>h.error),["LOAD_ERROR","NOT_TEXT","TOO_LARGE"]);
  assert.deepEqual(await run("return Object.keys(sdk.ext.default)"),["main"]);
  assert.equal((await s.api("rollback","POST",{targetRev:1,expectedHead:3})).status,201);
  assert.deepEqual((await s.start()).preview.helpers,initial);
});

test("live helper authorization aborts a run without disclosing revoked paths", async t => {
  const s = await sdkServer(t);
  await (await s.start()).run('sdk.write("default",".sdk/private.js","export default 0");sdk.commit("module")');
  const a = await s.start(s.agent);
  const pending = a.run(`
    sdk.write("default","ready","x");sdk.commit("ready");
    while (typeof sdk.write === "function" && sdk.workspaces().items.length) {}
    try {return sdk.ext.default.private.default} catch {return "caught"}`,"NOT_FOUND");
  for (let i=0;i<100;i++) {
    if ((await s.api("files?workspace=default&path=ready")).ok) break;
    await sleep(20);
  }
  await s.api("tokens?id=2","PUT",{grants:[]});
  await pending;
  const {events:[log]} = await (await s.api("audit?sessionId="+a.session_id)).json();
  assert.equal(log.methods.ext,1);
  assert.doesNotMatch(JSON.stringify(log),/private\.js|default/);
});

test("legacy entries cannot crowd out 32/64 trusted helpers; preview fits 16 KiB", async t => {
  const s = await sdkServer(t);
  const a = await s.start();
  for (const name of ["b","c"]) await s.api("workspaces","POST",{name});
  await a.run(`for(let i=0;i<33;i++)sdk.write("b",".sdk/a"+i+".js","export default 0");sdk.commit("old")`);
  await upgradeLegacy(s);
  await a.run(`
    for(const ws of ["b","c","default"]) for(let i=0;i<33;i++)
      sdk.write(ws,".sdk/z"+i+".js","export default 1");
    sdk.commit("new")`);
  const {preview,run} = await s.start();
  assert.ok(preview.truncated);
  assert.equal(preview.helpers.length,64);
  assert.ok(preview.helpers.every((h:{name:string})=>h.name.startsWith("z")));
  assert.deepEqual(await run("return Object.keys(sdk.ext).map(ws=>[ws,Object.keys(sdk.ext[ws]).length])"),
    [["b",32],["c",32]]);
  await s.api("workspaces","POST",{name:"x".repeat(13000)});
  const large = (await s.start()).preview;
  assert.ok(large.truncated && large.helpers.length < 64);
  assert.ok(Buffer.byteLength(JSON.stringify(large))<=16384);
  const withoutHelpers = Buffer.byteLength(JSON.stringify({...large,helpers:undefined,tree:[]}));
  const filler = 16384 - withoutHelpers - 75;
  assert.ok(filler > 0);
  await s.api("workspaces","POST",{name:"y".repeat(filler)});
  const tight = (await s.start()).preview;
  assert.equal(tight.truncated,true);
  assert.equal(tight.helpers,undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(tight))<=16384);
});

test("long workspace names pass through the internal frames and imports stop at 16 modules", async t => {
  const s = await sdkServer(t);
  const a = await s.start();
  const name = "w".repeat(61000);
  assert.equal((await s.api("workspaces","POST",{name})).status,201);
  await a.run(`
    sdk.write("w".repeat(61000),".sdk/ok.js","export default 5");
    for (let i=0;i<=16;i++) sdk.write("default",".sdk/m"+i+".js",
      i===16?"export default 16":"export {default} from './m"+(i+1)+".js'");
    sdk.commit("chain")`);
  assert.equal(await a.run('return sdk.ext["w".repeat(61000)].ok.default'),5);
  assert.deepEqual(await a.run(`
    const n=sdk.ext.default.m1.default;
    try{void sdk.ext.default.m0}catch{return [n,"blocked"]}`),[16,"blocked"]);
});

test("workspace sdk grant allows scoped helper authoring, respects path rules and revokes cleanly", async t => {
  const s = await sdkServer(t);
  assert.equal((await s.api("workspaces","POST",{name:"other"})).status,201);
  assert.equal((await s.api("rules?workspace=default","PUT",{
    rules:[{path:".sdk/locked.js",scope:"exact",mode:"protected"}],
  })).status,200);
  const grants = (sdk: boolean) => [
    {workspace:"default",access:"rw",sdk},
    {workspace:"other",access:"rw",sdk:false},
  ];
  assert.equal((await s.api("tokens?id=2","PUT",{grants:grants(true)})).status,200);

  // REST writes/deletes on granted workspace are trusted and probed; exact .sdk, locked rule and other workspace stay forbidden.
  const put = (ws: string, path: string, body: string, token = s.agent) => fetch(
    `${s.url}/api/files?workspace=${ws}&path=${path}`,
    {method:"PUT",body,headers:{authorization:"Bearer "+token}},
  );
  assert.equal((await put("default",".sdk/rest.js","export const v = 1")).status,201);
  assert.equal((await put("default",".sdk","no")).status,403);
  assert.equal((await put("default",".sdk/locked.js","no")).status,403);
  assert.equal((await put("other",".sdk/no.js","no")).status,403);
  assert.equal((await put("default",".sdk/locked.js","export default 9",s.admin)).status,201);
  assert.equal((await s.api("files?workspace=default&path=.sdk/rest.js&ifVersion=1","DELETE",undefined,s.agent)).status,200);

  // Code Mode authoring, rename and commit trust and probe helpers on granted workspace only.
  const a = await s.start(s.agent);
  assert.deepEqual(a.preview.helpers,[{workspace:"default",name:"locked",exports:["default"],summary:null}]);
  await a.run('sdk.write("default",".sdk","no")',"FORBIDDEN");
  await a.run('sdk.write("default",".sdk/locked.js","no")',"FORBIDDEN");
  await a.run('sdk.write("other",".sdk/no.js","no")',"FORBIDDEN");
  await a.run(`
    sdk.write("default",".sdk/tmp.js","export const answer = 41");
    sdk.edit("default",".sdk/tmp.js","41","42");
    sdk.move("default",".sdk/tmp.js",".sdk/calc.js");
    sdk.commit("add calc helper")`);
  const b = await s.start(s.agent);
  assert.deepEqual(b.preview.helpers,[
    {workspace:"default",name:"calc",exports:["answer"],summary:null},
    {workspace:"default",name:"locked",exports:["default"],summary:null},
  ]);
  assert.equal(await b.run("return sdk.ext.default.calc.answer"),42);

  // Removing sdk while keeping rw purges staged .sdk/* drafts immediately and blocks in-flight save/commit.
  await b.run('sdk.write("default","note.md","keep"); sdk.write("default",".sdk/draft.js","export default 1")');
  assert.equal((await s.api("tokens?id=2","PUT",{grants:grants(false)})).status,200);
  assert.deepEqual(await b.run("return sdk.status().items.map(i=>i.path)"),["note.md"]);
  await b.run('sdk.write("default",".sdk/draft.js","export default 1")',"FORBIDDEN");

  // Re-grant: multi-workspace commit succeeds for default/.sdk/* + other/regular, then test mid-run revoke on save() and commit().
  assert.equal((await s.api("tokens?id=2","PUT",{grants:grants(true)})).status,200);
  const c = await s.start(s.agent);
  await c.run(`
    sdk.write("default",".sdk/multi.js","export const ok = true");
    sdk.write("other","regular.md","hi");
    sdk.commit("multi")`);
  assert.equal(await (await s.start(s.agent)).run("return sdk.ext.default.multi.ok"),true);

  const race = async (signalPath: string, tail: string, expectedError?: string) => {
    assert.equal((await s.api("tokens?id=2","PUT",{grants:grants(true)})).status,200);
    const session = await s.start(s.agent);
    const pending = session.run(`
      sdk.write("default",${JSON.stringify(signalPath)},"1"); sdk.commit("signal");
      sdk.write("default","kept.md","yes");
      sdk.write("default",".sdk/race.js","export default 2");
      while (sdk.workspaces().items.find(w=>w.name==="default")?.sdk) {}
      ${tail}`,expectedError);
    for (let i=0;i<100;i++) {
      if ((await s.api("files?workspace=default&path="+signalPath)).ok) break;
      await sleep(20);
    }
    assert.equal((await s.api("tokens?id=2","PUT",{grants:grants(false)})).status,200);
    await pending;
    return session;
  };
  const saved = await race("signal-save",'return "saved"');
  assert.deepEqual(await saved.run("return sdk.status().items.map(i=>i.path)"),["kept.md"]);
  await race("signal-commit",'sdk.commit("race")',"FORBIDDEN");
});
