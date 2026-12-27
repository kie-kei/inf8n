import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { auditService, entry } from "../src/infrastructure/audit.ts";
import { currentSchemaVersion, initialize, openStorage, issueToken } from "../src/infrastructure/storage.ts";
import { initWithAgent, invokeCli, serve, serverClock, tempDir } from "./harness.ts";
import { sdkServer } from "./sdk-harness.ts";

test("legacy publish grants migrate to capabilities on real workspace records", t => {
  const dir = tempDir(t);
  initialize(dir);
  const old = new DatabaseSync(join(dir,"inf8n.sqlite"));
  const {id} = issueToken(old,"agent","writer");
  old.prepare("INSERT INTO workspace_grants SELECT ?,id,'rw',1 FROM workspaces").run(id);
  old.close();
  const db = openStorage(dir);
  try {
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version,currentSchemaVersion);
    assert.equal(db.prepare("SELECT capability FROM token_capabilities WHERE token_id=? AND workspace_id>0").get(id)?.capability,"publish");
    assert.ok(!db.prepare("PRAGMA table_info(workspace_grants)").all().some(r=>r.name==="can_publish"));
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);
  } finally { db.close(); }
});

test("grant replacement keeps identity, removes drafts and changes SDK on an open session", async t => {
  const s = await sdkServer(t);
  const a = await s.start(s.agent);
  const put = (grants: unknown[]) => s.api("tokens?id=2","PUT",{grants});
  const rw = {workspace:"default",access:"rw",publish:true,sdk:false};
  assert.deepEqual(await (await put([rw])).json(),{id:2,name:"agent",role:"agent",grants:[rw]});
  await a.run('sdk.write("default","a.md","secret"); return typeof sdk.publish');
  for (const grants of [[rw,rw],[{...rw,access:"ro"}],[{...rw,workspace:"unknown"}]])
    assert.equal((await put(grants)).status,400);
  assert.equal((await put([])).status,200);
  assert.equal(await a.run("return typeof sdk.write"),"undefined");
  await s.restart();
  await put([rw]);
  assert.deepEqual(await a.run("return [typeof sdk.publish,sdk.status().items.length]"),["function",0]);
});

test("audit is admin-only and redacts task, input, diagnostics and foreign paths", async t => {
  const s = await sdkServer(t);
  const {session_id} = await (await s.api("start","POST",{task:"hidden"},s.agent)).json();
  const run = (code:string) => s.api("run","POST",{session_id,code},s.agent);
  await run('sdk.search("hidden"); sdk.read("default","missing.md")');
  await run('sdk.read("hidden","hidden")');
  await run('sdk.status(); throw Object.assign(new Error("hidden"),{name:"hidden"})');
  assert.equal((await s.api("audit","GET",undefined,s.agent)).status,403);
  const {events} = await (await s.api("audit?sessionId="+session_id)).json();
  assert.doesNotMatch(JSON.stringify(events),/hidden/);
  const [script,foreign,missing,start] = events;
  assert.equal(start.taskBytes,6);
  assert.equal(start.taskPreview,null);
  assert.deepEqual(missing.reads,[{m:"search",ok:true},{m:"read",ws:"default",path:"missing.md",ok:false,err:"NOT_FOUND"}]);
  assert.deepEqual(foreign.reads,[{m:"read",ok:false,err:"NOT_FOUND"}]);
  assert.equal(script.status,"SCRIPT_ERROR");
  assert.equal(script.errorName,"Error");
  assert.deepEqual(script.methods,{status:1});
});

test("audit distinguishes replay from a new commit; restored publishing rights reuse receipts", async t => {
  const s = await sdkServer(t);
  const grant = (publish:boolean) => s.api("tokens?id=2","PUT",{grants:[{workspace:"default",access:"rw",publish}]});
  await grant(true);
  const a = await s.start(s.agent);
  const commit = 'return sdk.commit("private",{idempotencyKey:"save"})';
  await a.run('sdk.write("default","a.md","# private");'+commit);
  await a.run(commit);
  const data = {workspace:"default",path:"a.md",rev:1,idempotencyKey:"share"};
  const publish = () => s.api("publish","POST",data,s.agent);
  const link = await (await publish()).json();
  assert.ok(link.slug);
  await grant(false);
  assert.equal((await publish()).status,403);
  await grant(true);
  assert.deepEqual(await (await publish()).json(),link);
  await a.run('for(let i=0;i<35;i++) sdk.ls("default"); return 1');
  const {events:[many,replay,first]} = await (await s.api("audit?event=run&tokenId=2&status=ok&since=0")).json();
  assert.equal(first.committedRev,1);
  assert.equal(replay.committedRev,null);
  assert.equal(many.reads.length,32);
  assert.equal(many.readsTruncated,true);
  assert.equal(many.methods.ls,35);
  assert.equal(many.rpcCount,35);
  assert.ok(many.outputBytes>0);
});

test("file audit records versions and validates paths, filters and session ownership", async t => {
  const s = await sdkServer(t);
  const file = "files?workspace=default&path=a";
  await s.api(file,"PUT","secret");
  await (await s.api(file)).text();
  await s.api(file+"%00secret");
  await s.api("files?workspace=secret&path=secret","PUT","secret",s.agent);
  await s.api("files?path=%");
  const {session_id} = await s.start();
  for (const id of [session_id,"secret".repeat(90000)])
    await s.api("run","POST",{session_id:id,code:"secret"},s.agent);
  const {events} = await (await s.api("audit")).json();
  assert.doesNotMatch(JSON.stringify(events),/secret/);
  const [big,foreign,,invalid,denied,badPath,pull,push] = events;
  assert.equal(big.sessionId,null);
  assert.equal(foreign.sessionId,null);
  assert.equal(invalid.status,"INVALID_PARAMETER");
  assert.equal(denied.details,null);
  assert.equal(badPath.details,null);
  assert.deepEqual(pull.details,{path:"a",workspace:"default",size:8,rev:1});
  assert.equal(push.committedRev,1);
  assert.equal((await s.api("audit","POST")).status,405);
  for (const q of ["sessionId=%00","event=bad","tokenId=0","status=bad!","offset=-1","limit=501","x=0","since=0&since=1"])
    assert.equal((await s.api("audit?"+q)).status,400);
});

test("retention and row cap apply before listing; task previews end on code points", async t => {
  const clock = serverClock(t);
  const s = await sdkServer(t,{...clock.env,INF8N_AUDIT_MAX_ROWS:"2",INF8N_AUDIT_RETENTION_DAYS:"1",INF8N_AUDIT_TASK:"1"});
  for (let i=0;i<3;i++) await s.api("start","POST",{task:"🌍".repeat(40)});
  const audit = async () => (await (await s.api("audit")).json()).events;
  const events = await audit();
  assert.equal(events.length,2);
  assert.equal(events[0].taskPreview,"🌍".repeat(31)+"…");
  clock.shift(86400001);
  assert.deepEqual(await audit(),[]);
});

test("local mutations survive backup; broken audit does not hide a new secret", async t => {
  const dir = tempDir(t), output = join(tempDir(t),"copy");
  const {adminToken,agentToken} = initWithAgent(dir);
  const local = (...args:string[]) => invokeCli(["token",...args,"--data-dir",dir],{INF8N_TOKEN:adminToken});
  assert.notEqual(local("update","2").status,0);
  assert.notEqual(local("update","2","--grants","[]","--name","x").status,0);
  const update = local("update","2","--grants",'[{"workspace":"default","access":"rw","publish":true}]');
  assert.equal(update.status,0,update.stderr);
  const doomed = JSON.parse(local("create","--role","reader","--name","doomed").stdout);
  assert.equal(local("revoke",String(doomed.id)).status,0);
  assert.equal(invokeCli(["backup","--data-dir",dir,"--output",output]).status,0);
  const server = await serve(t,output);
  const get = async (path:string,token:string) => (await fetch(server.url+"/api/"+path,{headers:{authorization:"Bearer "+token}})).json();
  assert.equal((await get("workspaces",agentToken)).workspaces[0].publish,true);
  const {events} = await get("audit",adminToken);
  assert.deepEqual(events.map((a:{event:string})=>a.event),["token_revoke","token_create","token_update","token_create"]);
  assert.equal(events[0].transport,"local");
  assert.equal(events[0].details.targetTokenId,doomed.id);
  assert.equal(events[2].transport,"local");
  assert.equal(events[2].details.grantCount,1);
  const db = openStorage(dir);
  db.exec("DROP TABLE audit_events");
  db.close();
  assert.match(JSON.parse(local("create","--role","reader","--name","new").stdout).token,/^inf8n_/);
});

test("live downgrades cannot resurrect drafts or spend deleted checkpoints twice", async t => {
  const s = await sdkServer(t,{INF8N_MAX_STAGING_BYTES:"500"});
  await s.api("workspaces","POST",{name:"keep"});
  const grants = (access:string) => s.api("tokens?id=2","PUT",{grants:[
    {workspace:"default",access},{workspace:"keep",access:"rw"},
  ]});
  const a = await s.start(s.agent), b = await s.start();
  const draft = 'sdk.write("default","a","x".repeat(100))';
  await b.run(draft);
  for (const [code,error] of [
    ["return 1",undefined],
    ['sdk.discard(); sdk.write("keep","x","x".repeat(180))',"STAGING_LIMIT"],
    [draft,"FORBIDDEN"],
  ] as const) {
    await grants("rw");
    await a.run(draft);
    const pending = a.run('while(sdk.workspaces().items[0].access==="rw"){};'+code,error);
    // Confirm the session is executing before the admin changes its grants.
    for (;;) {
      const probe = await s.api("run","POST",{session_id:a.session_id,code:"return 0"},s.agent);
      if (probe.status===409) break;
      assert.equal(probe.status,200);
    }
    await grants("ro");
    await pending;
    assert.deepEqual(await a.run("return sdk.status().items"),[]);
  }
});

test("update rejects immutable fields, invalid roles and inactive targets", async t => {
  const s = await sdkServer(t);
  const reader = await (await s.api("tokens","POST",{name:"viewer",role:"reader"})).json();
  const route = "tokens?id="+reader.id;
  const clear = {grants:[]};
  for (const path of ["tokens","tokens?id=1","tokens?id=0",route+"&extra=1"])
    assert.equal((await s.api(path,"PUT",clear)).status,400);
  for (const body of [{...clear,name:"x"},{...clear,role:"agent"},{grants:[{workspace:"default",access:"rw"}]}])
    assert.equal((await s.api(route,"PUT",body)).status,400);
  assert.equal((await s.api(route,"PUT",clear,s.agent)).status,403);
  assert.equal((await s.api(route,"PUT",{grants:[{workspace:"default",access:"ro"}]})).status,200);
  assert.equal((await s.start(reader.token)).preview.workspaces[0].access,"ro");
  await s.api(route,"DELETE");
  assert.equal((await s.api(route,"PUT",clear)).status,404);
});

test("audit worker waiting on a writer does not stall health; shutdown retains the lock until drained", async t => {
  const dir = tempDir(t);
  const {adminToken} = initWithAgent(dir);
  const server = await serve(t,dir);
  const db = openStorage(dir);
  const headers = {authorization:"Bearer "+adminToken};
  db.exec("BEGIN IMMEDIATE");
  try {
    await fetch(server.url+"/api/files?workspace=default&path=a",{headers});
    const pending = fetch(server.url+"/api/audit",{headers});
    await new Promise(resolve=>setTimeout(resolve,100));
    assert.equal((await fetch(server.url+"/health",{signal:AbortSignal.timeout(1000)})).status,200);
    db.exec("ROLLBACK");
    const {events} = await (await pending).json();
    assert.equal(events[0].event,"pull");
    db.exec("BEGIN IMMEDIATE");
    await fetch(server.url+"/api/files?workspace=default&path=b",{headers});
    const stopping = server.stop();
    await new Promise(resolve=>setTimeout(resolve,150));
    assert.ok(existsSync(join(dir,".serve.lock")));
    db.exec("ROLLBACK");
    await stopping;
    assert.ok(!existsSync(join(dir,".serve.lock")));
    assert.match(String(db.prepare("SELECT details_json FROM audit_events ORDER BY id DESC").get()?.details_json),/"path":"b"/);
  } finally { db.close(); }
});

test("audit drops only records beyond the pending cap, never flush or close", async t => {
  const dir = tempDir(t);
  initialize(dir);
  const db = openStorage(dir);
  const audit = auditService(db.location());
  try {
    const a = entry({id:1,name:"admin"},"pull","rest");
    for (let i=0;i<1100;i++) audit.record(a);
    await audit.flush();
    assert.equal(db.prepare("SELECT count(*) AS n FROM audit_events").get()?.n,1024);
    audit.record(a);
  } finally { await audit.close(); }
  assert.equal(db.prepare("SELECT count(*) AS n FROM audit_events").get()?.n,1025);
  db.close();
});

test("invalid audit configuration fails fast and leaves the server lock available", async t => {
  const dir = tempDir(t);
  initialize(dir);
  for (const [key,value] of Object.entries({INF8N_AUDIT_MAX_ROWS:"0",INF8N_AUDIT_RETENTION_DAYS:"999999999",INF8N_AUDIT_TASK:"yes"})) {
    const result = invokeCli(["serve","--data-dir",dir,"--port","0"],{[key]:value});
    assert.match(result.stderr,new RegExp(key));
    assert.ok(!existsSync(join(dir,".serve.lock")));
  }
});

test("navigation traces preserve order and only authorized canonical locations", async t => {
  const s = await sdkServer(t);
  const a = await s.start(s.agent);
  await a.run(`
    const w="default", p="dir/a.md", opts={workspace:w,prefix:"dir"};
    sdk.write(w,p,"# Hi"); sdk.commit("save");
    sdk.workspaces(); sdk.tree(w); sdk.ls(w,"dir");
    sdk.search("private",opts); sdk.find("private*",opts); sdk.grep("private",opts);
    sdk.outline(w,p); sdk.readSection(w,p,1); sdk.readLines(w,p,1,1);
    sdk.read(w,p); sdk.readBase64(w,p); sdk.readAt(w,p,1);
    sdk.history(); sdk.status(); sdk.diff({});
    sdk.write(w,p,"# Bye"); sdk.diff(w,p);
  `);
  await a.run('sdk.read("default","../private")',"INVALID_PATH");
  await a.run('sdk.read("default","🌍".repeat(50))',"NOT_FOUND");
  await a.run('sdk.status(); new ArrayBuffer(40 * 1024 * 1024)',"MEMORY_LIMIT");
  const {events:[memory,long,bad,all]} = await (await s.api("audit?event=run")).json();
  assert.equal(memory.reads[0].m,"status");
  assert.equal(long.reads[0].path,"🌍".repeat(39)+"…");
  assert.deepEqual(bad.reads,[{m:"read",ws:"default",ok:false,err:"INVALID_PATH"}]);
  assert.deepEqual(bad.rpcErrors,{INVALID_PATH:1});
  assert.doesNotMatch(JSON.stringify(all),/private/);
  const simple = (m:string)=>({m,ok:true});
  const located = (m:string,path:string)=>({...simple(m),ws:"default",path});
  assert.deepEqual(all.reads,[
    simple("workspaces"),{...simple("tree"),ws:"default"},
    ...["ls","search","find","grep"].map(m=>located(m,"dir")),
    ...["outline","readSection","readLines","read","readBase64","readAt"].map(m=>located(m,"dir/a.md")),
    simple("history"),simple("status"),simple("diff"),located("diff","dir/a.md"),
  ]);
});

test("client cancellation preserves completed read and commit traces", async t => {
  const s = await sdkServer(t);
  const a = await s.start(s.agent);
  const controller = new AbortController();
  const running = a.run(`
    sdk.status();
    sdk.write("default","ready","ok");
    sdk.commit("checkpoint");
    while (true) {}
  `,undefined,controller.signal).catch(e=>e);
  async function until<T>(probe:()=>Promise<T>) {
    const end = performance.now()+5000;
    while (performance.now()<end) {
      const result = await probe();
      if (result) return result;
      await new Promise(resolve=>setTimeout(resolve,30));
    }
    assert.fail("timed out waiting for server");
  }
  try {
    await until(async () => (await (await s.api("history")).json()).revisions.length);
  } finally {
    controller.abort();
    await running;
  }
  const log = await until(async () => (await (await s.api("audit?status=CANCELLED&sessionId="+a.session_id)).json()).events[0]);
  assert.equal(log.committedRev,1);
  assert.deepEqual(log.reads,[{m:"status",ok:true}]);
});

test("grant changes preserve other writable drafts and orphaned workspace conflicts", async t => {
  const s = await sdkServer(t);
  const a = await s.start(s.agent);
  for (const name of ["keep","deleted"]) await s.api("workspaces","POST",{name});
  const update = (names:string[],publish:boolean) => s.api("tokens?id=2","PUT",{
    grants:names.map(workspace=>({workspace,access:"rw",publish})),
  });
  await update(["default","keep","deleted"],true);
  await a.run('for(const ws of ["default","keep","deleted"]) sdk.write(ws,"a",ws)');
  await s.api("workspaces?name=deleted","DELETE");
  await update(["keep"],false);
  assert.deepEqual(await a.run("return sdk.status().items.map(e=>[e.workspace,e.conflictReason??null])"),
    [["deleted","workspace_replaced"],["keep",null]]);
  assert.equal(await a.run('sdk.unstage("deleted","a"); return sdk.commit("save").changed'),1);
});

test("server errors after body read audit as INTERNAL_ERROR; deleteWorkspace clears capabilities; auth is required", async t => {
  const dir = tempDir(t);
  const {adminToken} = initWithAgent(dir);
  const server = await serve(t,dir);
  assert.equal((await fetch(server.url+"/api/audit")).status,401);
  assert.equal((await fetch(server.url+"/api/tokens?id=2",{method:"PUT",body:'{"grants":[]}'})).status,401);
  const api = (route:string,method="GET",body?:unknown) => fetch(server.url+"/api/"+route,{
    method,headers:{authorization:"Bearer "+adminToken,"content-type":"application/json"},
    body:body===undefined?undefined:JSON.stringify(body),
  });
  assert.equal((await api("workspaces","POST",{name:"ephemeral"})).status,201);
  assert.equal((await api("tokens?id=2","PUT",{grants:[{workspace:"ephemeral",access:"rw",publish:true}]})).status,200);
  assert.equal((await api("workspaces?name=ephemeral","DELETE")).status,200);
  const db = new DatabaseSync(join(dir,"inf8n.sqlite"));
  try {
    assert.equal(db.prepare("SELECT count(*) AS n FROM token_capabilities WHERE token_id=2").get()?.n,0);
    db.exec("CREATE TRIGGER fail_start BEFORE INSERT ON sessions BEGIN SELECT RAISE(ABORT,'boom'); END;");
    const failed = await api("start","POST",{task:"after-body"});
    assert.equal(failed.status,500);
    assert.deepEqual(await failed.json(),{error:"INTERNAL_ERROR"});
    db.exec("DROP TRIGGER fail_start;");
  } finally { db.close(); }
  const {events:[row]} = await (await api("audit?event=start")).json();
  assert.equal(row.status,"INTERNAL_ERROR");
});
