import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { invokeCli, tempDir } from "./harness.ts";
import { sdkServer } from "./sdk-harness.ts";

const doc = {workspace:"default",path:"private/report.md"};
const args = JSON.stringify(doc.workspace)+","+JSON.stringify(doc.path);
const write = "sdk.write("+args+",";
const publish = 'sdk.publish('+args+',"Report")';

test("REST publishes an explicit snapshot with no Bearer or path needed to read it",async t=>{
  const {start,api,url} = await sdkServer(t);
  await (await start()).run(`
    ${write}"# First");sdk.commit("write");
    sdk.write("default","different","text");sdk.commit("next");
    ${write}"# Replaced");sdk.commit("change");
  `);
  assert.equal((await api("publish","POST",doc)).status,400);
  assert.equal((await api("publish","POST",{...doc,rev:20})).status,404);
  const response = await api("publish","POST",{...doc,rev:2,title:"Shared"});
  assert.equal(response.status,201);
  const link = await response.json();
  assert.ok(link.slug);
  assert.equal(link.url,"/p/"+link.slug);
  assert.equal(link.rev,2);
  const page = await fetch(url+link.url);
  assert.equal(page.status,200);
  assert.match(page.headers.get("cache-control")!,/no-store/);
  const html = await page.text();
  assert.match(html,/<title>Shared<\/title>/);
  assert.match(html,/<h1>First<\/h1>/);
  assert.doesNotMatch(html,/Replaced|private|report\.md/);
  assert.equal((await fetch(url+"/p/unknown")).status,404);
});

async function publisher(server: Awaited<ReturnType<typeof sdkServer>>) {
  const grant = {workspace:"default",access:"rw",publish:true};
  const creds = await (await server.api("tokens","POST",{name:"extra-agent", role:"agent",grants:[grant]})).json();
  return {...await server.start(creds.token),...creds};
}

test("publish pins base_rev, not latest or staged bytes, does not commit or reset other paths", async t=>{
  const server = await sdkServer(t);
  const admin = await server.start();
  await admin.run(`${write}"# Frozen"); sdk.commit("initial")`);
  const writer = await publisher(server);
  await admin.run(`${write}"# Changed"); sdk.commit("replace")`);
  const link = await writer.run(`sdk.write("default","other","staged");return ${publish}`);
  assert.equal(link.rev,1);
  assert.match(await writer.run('return sdk.help("publish")'),/base_rev/);
  assert.equal(await writer.run('return sdk.read("default","other")'),"staged");
  assert.equal((await server.api("files?workspace=default&path=other")).status,404);
  const page = async () => (await fetch(server.url+link.url)).text();
  const original = await page();
  assert.match(original,/<h1>Frozen<\/h1>/);
  await admin.run('sdk.delete("default","private/report.md");sdk.commit("remove")');
  assert.equal(await page(),original);
  await admin.run("sdk.rollback(2)");
  assert.equal(await page(),original);
  assert.equal((await (await server.api("history")).json()).headRev,4);
});

test("admin recovers two independent links after lost output, revocation and restart",async t=>{
  const server = await sdkServer(t);
  const {api} = server;
  await (await server.start()).run(`${write}"# Shared");sdk.commit("report")`);
  const writer = await publisher(server);
  const first = await writer.run("return "+publish);
  await writer.run(publish+';return "x".repeat(1100000)',"OUTPUT_LIMIT");
  const list = "publications";
  const revoke = (slug:string)=>"publications?slug="+slug;
  assert.equal((await api(list,"GET",undefined,writer.token)).status,403);
  assert.equal((await api(revoke(first.slug),"DELETE",undefined,writer.token)).status,403);
  assert.equal((await api("tokens?id="+writer.id,"DELETE")).status,200);
  await server.restart();
  const firstPage = await (await api(list+"?limit=1")).json();
  assert.equal(firstPage.nextOffset,1);
  const secondPage = await (await api(list+"?limit=1&offset=1")).json();
  assert.equal(secondPage.nextOffset,null);
  const links = [...firstPage.publications,...secondPage.publications];
  assert.notEqual(links[0].slug,links[1].slug);
  for (const link of links) {
    assert.equal(link.rev,1);
    assert.equal(link.tokenId,writer.id);
    assert.equal(link.title,"Report");
    assert.ok(link.createdAt);
    assert.equal(link.workspace,doc.workspace);
    assert.equal(link.path,doc.path);
    assert.equal((await fetch(server.url+"/p/"+link.slug)).status,200);
  }
  const other = links.find(l=>l.slug!==first.slug)!;
  assert.equal((await api(revoke(first.slug),"DELETE")).status,200);
  const missing = await fetch(server.url+first.url);
  assert.equal(missing.status,404);
  assert.equal(await missing.text(),await (await fetch(server.url+"/p/nope")).text());
  assert.equal((await fetch(server.url+"/p/"+other.slug)).status,200);
  assert.deepEqual((await (await api(list)).json()).publications,[other]);
  assert.equal((await api(revoke(other.slug),"DELETE")).status,200);
  assert.equal((await fetch(server.url+"/p/"+other.slug)).status,404);
  assert.deepEqual((await (await api(list)).json()).publications,[]);
});

test("permission, staged create/change/delete and version-specific MIME checks leave no links",async t=>{
  const server = await sdkServer(t);
  const {start,api,agent} = server;
  const admin = await start();
  await admin.run(`${write}"# Title");sdk.commit("report")`);
  const writer = await publisher(server);
  const reader = await (await api("tokens","POST",{name:"extra-reader", role:"reader",grants:[{workspace:"default",access:"ro"}]})).json();
  for (const token of [agent,reader.token]) {
    assert.equal((await api("publish","POST",{...doc,rev:1},token)).status,403);
    await (await start(token)).run(publish,"SCRIPT_ERROR");
  }
  for (const edit of [write+'"new")','sdk.delete("default","private/report.md")']) {
    await writer.run(edit+';'+publish,"PATH_STAGED");
  }
  await writer.run('sdk.write("default","fresh.md","# Next");sdk.publish("default","fresh.md")',"PATH_STAGED");
  for (const [rev,mime] of [[2,"text/plain"],[3,"application/octet-stream"]] as const) {
    await admin.run(`sdk.writeBase64("default","private/report.md","IyBUaXRsZQ==","${mime}");sdk.commit("type")`);
    await (await start()).run(publish,"NOT_MARKDOWN");
    assert.equal((await api("publish","POST",{...doc,rev})).status,415);
  }
  assert.deepEqual((await (await api("publications")).json()).publications,[]);
  await admin.run("sdk.rollback(1)");
  assert.equal((await admin.run("return "+publish)).rev,4);
  assert.equal((await api("publish","POST",{...doc,rev:1},writer.token)).status,201);
});

test("revoked publisher cannot share from an active run",async t=>{
  const server = await sdkServer(t);
  await (await server.start()).run(`${write}"# Secret");sdk.commit("report")`);
  const writer = await publisher(server);
  const pending = writer.run(`const now=Date.now();while(Date.now()-now<1200){};${publish}`,"UNAUTHORIZED");
  await new Promise(resolve=>setTimeout(resolve,200));
  await writer.run("return 1","SESSION_BUSY");
  assert.equal((await server.api("tokens?id="+writer.id,"DELETE")).status,200);
  await pending;
  assert.deepEqual((await (await server.api("publications")).json()).publications,[]);
});

test("CLI push MIME and invalid UTF-8 determine publish, FTS, append and preview through rollback",async t=>{
  const {start,url,admin,api} = await sdkServer(t);
  const local = join(tempDir(t),"report.md");
  const push = (mime:string,version:number)=>invokeCli([
    "push",doc.workspace,local,doc.path,"--mime",mime,"--if-version",String(version),
  ],{INF8N_URL:url,INF8N_TOKEN:admin});
  const preview = "preview?"+new URLSearchParams(doc);
  writeFileSync(local,"# Quartz");
  assert.equal(push("text/markdown",0).status,0);
  assert.equal(push("application/octet-stream",1).status,0);
  assert.equal(push("text/plain",2).status,0);
  writeFileSync(local,new Uint8Array([0xff,0xff]));
  assert.match(push("text/markdown",3).stderr,/INVALID_TEXT/);
  const session = await start();
  assert.equal(session.base_rev,3);
  assert.equal((await api(preview)).status,415);
  await session.run(publish,"NOT_MARKDOWN");
  await session.run('sdk.append("default","private/report.md","abc");sdk.discard();sdk.rollback(2)');
  assert.equal((await session.run('return sdk.search("Quartz").items')).length,0);
  await session.run(publish,"NOT_MARKDOWN");
  await session.run('sdk.append("default","private/report.md","abc")',"NOT_TEXT");
  await session.run("sdk.rollback(1)");
  assert.equal((await session.run('return sdk.search("Quartz").items')).length,1);
  assert.equal((await api(preview)).status,200);
  assert.equal((await session.run("return "+publish)).rev,5);
});
