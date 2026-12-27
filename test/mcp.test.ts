import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { sdkServer } from "./sdk-harness.ts";

const version = "2025-11-25";
const initialize = { jsonrpc:"2.0",id:1,method:"initialize",params:{
  protocolVersion:"2024-11-05", capabilities:{}, clientInfo:{name:"test",version:"1"}
}};
const headers = { "content-type":"application/json", accept:"application/json, text/event-stream" };

test("MCP negotiates JSON, validates origin, bearer and version, accepts notifications without SSE", async t => {
  const {url,agent} = await sdkServer(t);
  const target = url + "/mcp";
  const auth = { ...headers, authorization:"Bearer "+agent };
  function post(body: unknown, extra: Record<string,string> = {}) {
    return fetch(target,{method:"POST",headers:{...auth,...extra},body:JSON.stringify(body)});
  }
  assert.equal((await fetch(target,{method:"POST",headers,body:JSON.stringify(initialize)})).status,401);
  assert.equal((await post(initialize,{authorization:"Bearer unknown"})).status,401);
  assert.equal((await post(initialize,{origin:"https://invalid.example"})).status,403);
  assert.equal((await post(initialize,{origin:"null"})).status,403);
  assert.equal((await fetch(target,{headers:auth})).status,405);
  const response = await post(initialize,{origin:url});
  assert.equal(response.status,200);
  assert.equal(response.headers.get("mcp-session-id"),null);
  const body = await response.json();
  assert.equal(body.result.protocolVersion,version);
  assert.deepEqual(body.result.capabilities,{tools:{}});
  assert.equal(body.id,1);
  const note = {jsonrpc:"2.0",method:"notifications/initialized"};
  assert.equal((await post(note,{accept:"Application/JSON, Text/Event-Stream"})).status,202);
  assert.equal((await post(note,{accept:"application/json;q=0, text/event-stream"})).status,406);
  assert.equal((await post({...note,params:42})).status,400);
  const accepted = await post(note,{"mcp-protocol-version":version});
  assert.equal(accepted.status,202);
  assert.equal(await accepted.text(),"");
  assert.equal((await post(note,{"mcp-protocol-version":"bad"})).status,400);
  const unknown = await post({jsonrpc:"2.0",id:"x",method:"unknown"},{"mcp-protocol-version":version});
  assert.equal((await unknown.json()).error.code,-32601);
});

test("official MCP client discovers exactly two tools and commits and reads through shared sessions", async t => {
  const {url,agent,admin,start,api} = await sdkServer(t);
  const connect = async (token: string) => {
    const client = new Client({name:"inf8n-test",version:"1"});
    t.after(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(url+"/mcp"), {
      requestInit:{headers:{Authorization:"Bearer "+token}},
    }));
    return client;
  };
  const client = await connect(agent);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(),["inf8n_run","inf8n_start"]);
  async function call(name: string,args: Record<string,unknown>,isError = false) {
    const response = await client.callTool({name,arguments:args});
    assert.equal(!!response.isError,isError,JSON.stringify(response));
    const [item] = response.content as {type:string;text:string}[];
    assert.equal(item?.type,"text");
    return JSON.parse(item!.text);
  }
  assert.deepEqual(tools.find(t=>t.name==="inf8n_start")!.inputSchema.required,[]);
  assert.ok(!(await client.callTool({name:"inf8n_start"})).isError);
  assert.equal((await call("inf8n_start",{task:" "},true)).error,"INVALID_PARAMETER");
  const first = await call("inf8n_start",{task:"review"});
  const run = (session_id:string,code:string,error=false) => call("inf8n_run",{session_id,code},error);
  assert.match((await run(first.session_id,"return sdk.help()")).result,/workspaces/);
  for (const [source,name] of [
    ["const x = ;","SyntaxError"], ["null.x","TypeError"], ["missing","ReferenceError"],
    ['throw new Error("oops")',"Error"], ['await Promise.reject(new RangeError("bad"))',"RangeError"],
  ]) {
    const diagnostic = await run(first.session_id,'console.log("hidden");\n'+source,true);
    assert.equal(diagnostic.error,"SCRIPT_ERROR");
    assert.equal(diagnostic.name,name);
    assert.ok(diagnostic.message);
    assert.equal(diagnostic.line,2);
    assert.doesNotMatch(JSON.stringify(diagnostic),/stdout|hidden|eval\.js|bootstrap|\/Users/);
  }
  const saved = await run(first.session_id,'sdk.write("default","a.md","shared");return sdk.commit("MCP")');
  assert.equal(saved.result.rev,1);
  const {events} = await (await api("audit?sessionId="+first.session_id)).json();
  assert.equal(events[0].committedRev,1);
  assert.equal(events[1].errorName,"RangeError");
  assert.equal(events.at(-1).event,"start");
  assert.ok(events.every((e:{transport:string})=>e.transport==="mcp"));
  assert.doesNotMatch(JSON.stringify(events),/hidden|"review"|oops/);
  const next = await call("inf8n_start",{});
  assert.equal(next.base_rev,1);
  assert.equal((await run(next.session_id,'return sdk.read("default","a.md")')).result,"shared");
  const owner = await start(admin);
  assert.equal((await run(owner.session_id,"return 1",true)).error,"SESSION_EXPIRED");
  const rest = await start(agent);
  assert.equal((await run(rest.session_id,'return sdk.read("default","a.md")')).result,"shared");
  await assert.rejects(client.callTool({name:"other",arguments:{}}),{code:-32602});
});
