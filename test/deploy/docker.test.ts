import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { setDefaultCACertificates } from "node:tls";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { chromium } from "playwright";
import { login } from "../browser/browser.ts";
import { invokeCli, tempDir } from "../harness.ts";

async function waitFor(fn:()=>Promise<unknown>) {
  for (let i=0;;i++) {
    try { await fn(); return; }
    catch (error) { if (i===30) throw error; }
    await sleep(200);
  }
}

async function freePort() {
  const listener = createServer().listen(0,"127.0.0.1");
  await once(listener,"listening");
  const address = listener.address();
  listener.close();
  assert.ok(address && typeof address !== "string");
  return address.port;
}

test("production image: Compose, TLS, isolation and clean restore",async t=>{
  const project = "inf8n-test-"+randomBytes(6).toString("hex");
  const port = await freePort();
  const origin = "https://localhost:"+port;
  const env = {...process.env,COMPOSE_DISABLE_ENV_FILE:"1",COMPOSE_PROJECT_NAME:project,
    COMPOSE_FILE:resolve("compose.yaml"), INF8N_PORT:"0", INF8N_ORIGIN:origin};
  function composeWithEnv(env:NodeJS.ProcessEnv,...args:string[]) {
    return execFileSync("docker",["compose",...args],{
      env,
      encoding:"utf8",stdio:["ignore","pipe","pipe"],timeout:120_000,
    }).trim();
  }
  const compose = (...args:string[])=>composeWithEnv(env,...args);
  compose("build");
  t.after(()=>{
    try {execFileSync("docker",["rm","-f",project+"-caddy"],{stdio:"ignore"});} catch {}
    compose("down","-v","--rmi","local");
  });
  const data = "/data/inf8n";
  const initialized = JSON.parse(compose("run","--rm","-T","inf8n","init","--data-dir",data));
  assert.equal("agentToken" in initialized,false);
  const {adminToken} = initialized;
  const {token:agentToken} = JSON.parse(composeWithEnv({...env,INF8N_TOKEN:adminToken},
    "run","--rm","-T","-e","INF8N_TOKEN","inf8n",
    "token","create","--name","researcher","--role","agent","--data-dir",data,
    "--grants",'[{"workspace":"default","access":"rw"}]'));
  assert.ok(agentToken && adminToken && agentToken !== adminToken);
  compose("up","-d","--wait","--wait-timeout","30");
  const host = compose("port","inf8n","8787");
  assert.match(host,/^127\.0\.0\.1:\d+$/);
  assert.equal((await fetch("http://"+host+"/health")).status,200);

  const dir = tempDir(t);
  const caddy = project+"-caddy";
  const docker = (...args:string[])=>execFileSync("docker",args,{encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trim();
  docker("run","--rm","-d","--name",caddy,"--network",project+"_default",
    "-p","127.0.0.1:"+port+":9443","-e","INF8N_SITE=https://localhost:9443","-e","INF8N_UPSTREAM=inf8n:8787",
    "-v",resolve("Caddyfile")+":/etc/caddy/Caddyfile:ro","caddy:2-alpine");
  const root = join(dir,"root.crt");
  await waitFor(async ()=>docker("cp",caddy+":/data/caddy/pki/authorities/local/root.crt",root));
  setDefaultCACertificates([readFileSync(root,"utf8")]);
  const waitForHealth = ()=>waitFor(async ()=>assert.equal((await fetch(origin+"/health")).status,200));
  await waitForHealth();
  const client = new Client({name:"inf8n-acceptance",version:"1"});
  await client.connect(new StreamableHTTPClientTransport(new URL(origin+"/mcp"),{
    requestInit:{headers:{Authorization:"Bearer "+agentToken,Origin:origin}},
  }));
  assert.deepEqual((await client.listTools()).tools.map(x=>x.name).sort(),["inf8n_run","inf8n_start"]);
  async function mcp(name:string,args:Record<string,unknown>) {
    const response = await client.callTool({name,arguments:args});
    assert.ok(!response.isError);
    return JSON.parse((response.content as {text:string}[])[0]!.text);
  }
  const session = await mcp("inf8n_start",{});
  const result = await mcp("inf8n_run",{session_id:session.session_id,code:
    'sdk.write("default","a.md","# Quartz"); return sdk.commit("TLS")'});
  assert.equal(result.result.rev,1);
  await client.close();
  function cli(...args:string[]) {
    const command = invokeCli(args,{INF8N_URL:origin,INF8N_TOKEN:adminToken,NODE_EXTRA_CA_CERTS:root});
    assert.equal(command.status,0,command.stderr);
    return JSON.parse(command.stdout);
  }
  const bytes = randomBytes(4096);
  writeFileSync(join(dir,"source"),bytes);
  assert.equal(cli("push","default",join(dir,"source"),"b.bin").version,2);
  const start = cli("start");
  const link = cli("run",start.session_id,'return sdk.publish("default","a.md")').result;
  assert.equal(link.rev,2);
  async function checkLink() {
    const response = await fetch(origin+link.url);
    assert.equal(response.status,200);
    assert.match(await response.text(),/<h1>Quartz<\/h1>/);
  }
  await checkLink();
  const browser = await chromium.launch();
  try {
    // Ephemeral local CA, already independently verified by the Node clients.
    const page = await browser.newPage({ignoreHTTPSErrors:true});
    page.setDefaultTimeout(5000);
    await login(page,origin,adminToken);
    await page.getByRole("button",{name:"a.md",exact:true}).click();
    await page.getByText("# Quartz",{exact:true}).waitFor();
  } finally {await browser.close();}
  t.diagnostic("HTTPS: health, official MCP tools, CLI and browser, public Markdown");

  const service = compose("ps","-q","inf8n");
  const config = JSON.parse(docker("inspect","--format","{{json .HostConfig}}",service));
  assert.equal(config.Memory,768*1024*1024);
  assert.equal(config.Privileged,false);
  assert.equal(config.RestartPolicy.Name,"unless-stopped");
  const api = (path:string,token=adminToken,method="GET",value?:unknown) => fetch(origin+"/api/"+path,{
    method,headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},
    body:value===undefined?undefined:JSON.stringify(value),
  });
  const run = async (session_id:string,code:string) => (await api("run",adminToken,"POST",{session_id,code})).json();
  const id = start.session_id;
  assert.deepEqual((await run(id,`return [typeof fetch,typeof process,typeof require,typeof WebSocket,
    typeof XMLHttpRequest,typeof sdk.fetch,typeof sdk.http]`)).result,Array(7).fill("undefined"));
  const sibling = cli("start").session_id;
  const third = cli("start").session_id;
  await run(id,'sdk.write("default","scratch","prior")');
  const held = [id,sibling].map(session=>run(session,`
    sdk.write("default","scratch","lost");
    const start=Date.now();while(Date.now()-start<3000){}
    new ArrayBuffer(40*1024*1024);sdk.commit("never")
  `));
  await sleep(500);
  assert.equal((await run(third,"return 0")).error,"SERVER_BUSY");
  assert.equal((await fetch(origin+"/health",{signal:AbortSignal.timeout(2000)})).status,200);
  const runners = JSON.parse(docker("exec","--user","65534:65534",service,"node","-e",`
    const fs = require("node:fs");
    const rows = [];
    for (const pid of fs.readdirSync("/proc").filter(p=>/^\\d+$/.test(p))) {
      const file = name=>fs.readFileSync("/proc/"+pid+"/"+name,"utf8");
      if (Number(pid) === process.pid) continue;
      const status = file("status");
      if (!/^Uid:\\s+65534\\s/m.test(status)) continue;
      rows.push({status,envBytes:file("environ").length});
    }
    for (const path of ["/data/inf8n","/data/inf8n/inf8n.sqlite"]) {
      try {fs.accessSync(path,fs.constants.R_OK);process.exit(1)} catch (e) {if(e.code!=="EACCES")throw e}
    }
    console.log(JSON.stringify(rows));
  `));
  assert.equal(runners.length,2);
  for (const runner of runners) {
    assert.equal(runner.envBytes,0);
    assert.match(runner.status,/Uid:\s+65534\s+65534/);
    assert.match(runner.status,/Gid:\s+65534\s+65534/);
    assert.match(runner.status,/^Groups:[ \t]*(?:65534[ \t]*)?$/m);
    for (const cap of ["Inh","Prm","Eff","Amb"]) {
      assert.match(runner.status,new RegExp("^Cap"+cap+":\\s+0+$","m"));
    }
    assert.match(runner.status,/Seccomp:\s+2\n/);
  }
  assert.deepEqual((await Promise.all(held)).map(r=>r.error),["MEMORY_LIMIT","MEMORY_LIMIT"]);
  assert.equal((await run(id,'return sdk.read("default","scratch")')).result,"prior");
  assert.equal((await api("files?workspace=default&path=scratch")).status,404);
  assert.equal((await run(id,'sdk.discard();return "x".repeat(1100000)')).error,"OUTPUT_LIMIT");
  assert.equal((await run(id,'sdk.discard();return 1')).result,1);
  t.diagnostic("Linux: 768 MiB; two isolated runners; SERVER_BUSY, health, guest budgets and staging recovery");

  assert.equal((await run(id,'sdk.write("default","a.md","# Newer");return sdk.commit("edit")')).result.rev,3);
  assert.equal((await run(id,'return sdk.rollback(2)')).result.rev,4);
  const rules = {rules:[{path:"a.md",scope:"exact",mode:"protected"}]};
  assert.equal((await api("rules?workspace=default",adminToken,"PUT",rules)).status,200);
  const reader = await (await api("tokens",adminToken,"POST",{
    name:"reviewer",role:"reader",grants:[{workspace:"default",access:"ro"}],
  })).json();
  assert.ok(reader.token);
  async function checkData(label:string) {
    const history = await (await api("history")).json();
    assert.equal(history.headRev,4);
    assert.deepEqual(history.revisions.map((r:{rev:number})=>r.rev),[4,3,2,1]);
    const file = "files?workspace=default&path=a.md";
    const current = await api(file,reader.token);
    assert.equal(current.headers.get("x-file-version"),"4");
    assert.equal(current.headers.get("x-file-author"),"admin");
    assert.equal(await current.text(),"# Quartz");
    const original = await api(file+"&rev=1",reader.token);
    assert.equal(original.headers.get("x-file-author"),"researcher");
    assert.equal(await original.text(),"# Quartz");
    assert.equal(await (await api(file+"&rev=3",agentToken)).text(),"# Newer");
    assert.equal((await api(file+"&ifVersion=4",agentToken,"PUT","no")).status,403);
    assert.equal((await api("files?workspace=default&path=other",reader.token,"PUT","no")).status,403);
    assert.equal((await (await api("search?q=Quartz",agentToken)).json()).results[0].path,"a.md");
    assert.equal((await (await api("search?q=Newer")).json()).results.length,0);
    const dest = join(dir,label);
    assert.equal(cli("pull","default","b.bin",dest).version,2);
    assert.deepEqual(readFileSync(dest),bytes);
    await checkLink();
    assert.equal((await (await api("publications")).json()).publications[0].slug,link.slug);
    t.diagnostic(label+": tokens, rights, revisions, versioned bytes, FTS after rollback and live public link");
  }
  await checkData("initial");
  compose("up","-d","--force-recreate","--wait","--wait-timeout","30");
  assert.notEqual(compose("ps","-q","inf8n"),service);
  await waitForHealth();
  assert.equal((await run(id,"return 0")).error,"SESSION_EXPIRED");
  await checkData("recreated");
  const archive = join(dir,"backup.tar");
  function maintenance(action:string) {
    execFileSync("sh",["deploy/"+action+".sh",archive],{
      env,
      stdio:"pipe",timeout:60_000,
    });
  }
  maintenance("backup");
  await waitForHealth();
  assert.throws(()=>maintenance("backup"));
  assert.throws(()=>maintenance("restore"));
  // Only the randomly named test project's volume is removed.
  compose("stop","inf8n");
  assert.throws(()=>maintenance("restore"));
  compose("rm","-f","inf8n");
  docker("volume","rm",project+"_data");
  maintenance("restore");
  compose("up","-d","--wait","--wait-timeout","30");
  await waitForHealth();
  await checkData("restored");
  assert.equal(cli("start").base_rev,4);
});
