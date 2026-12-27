import assert from "node:assert/strict";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { initWithAgent, invokeCli, serve, tempDir } from "./harness.ts";

async function setup(t: TestContext, env: NodeJS.ProcessEnv = {}) {
  const dir = tempDir(t);
  const { adminToken: admin, agentToken: agent } = initWithAgent(dir);
  const server = await serve(t, dir, env);
  function post(route: string, data: unknown, token = agent, signal?: AbortSignal) {
    return fetch(server.url + "/api/" + route, {
      method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify(data), signal,
    });
  }
  async function start(token = agent) {
    const response = await post("start", {}, token);
    assert.equal(response.status, 200);
    return response.json();
  }
  function run(session_id: string, code: string, token = agent, signal?: AbortSignal) {
    return post("run", { session_id, code }, token, signal);
  }
  async function revoke(id: number) {
    const response = await fetch(server.url + "/api/tokens?id=" + id, {
      method: "DELETE", headers: { authorization: "Bearer " + admin },
    });
    assert.equal(response.status, 200);
  }
  return { dir, server, post, start, run, revoke, admin, agent };
}

test("start accepts an empty request or a bounded task",async t=>{
  const {server,post,agent} = await setup(t);
  assert.equal((await fetch(server.url+"/api/start",{method:"POST",headers:{authorization:"Bearer "+agent}})).status,200);
  assert.equal((await post("start",undefined)).status,200);
  assert.equal((await post("start",{task:"  "+"😀".repeat(512)})).status,200);
  for(const task of [""," ","bad\nline","x".repeat(513),true,null]) {
    const response = await post("start",{task});
    assert.equal(response.status,400);
    assert.equal((await response.json()).error,"INVALID_PARAMETER");
  }
});

test("start fixes HEAD, returns a bounded private preview and unique sessions", async t => {
  const { server, start, post, admin } = await setup(t);
  const empty = await start();
  assert.equal(empty.base_rev, 0);
  assert.match(empty.session_id, /.+/);
  assert.match(empty.manual, /sdk\.workspaces/);
  assert.deepEqual(empty.workspaces, [{ name: "default", access: "rw", publish: false }]);
  assert.equal(empty.truncated, false);
  assert.equal((await post("workspaces", { name: "secret" }, admin)).status, 201);
  await fetch(server.url + "/api/files?workspace=default&path=a.md", {
    method: "PUT", headers: { authorization: "Bearer " + admin }, body: "note",
  });
  const session = await start();
  assert.equal(session.base_rev, 1);
  assert.notEqual(empty.session_id, session.session_id);
  assert.equal(session.tree[0].path, "a.md");
  assert.doesNotMatch(JSON.stringify(session), /secret/);
  await post("workspaces", { name: "a".repeat(16384) }, admin);
  const preview = await start(admin);
  assert.ok(Buffer.byteLength(JSON.stringify(preview)) <= 16384);
  assert.equal(preview.truncated, true);
  assert.notEqual(preview.manual, session.manual);
});

test("run executes async guest JS with fresh globals and captures console and JSON return", async t => {
  const { start, run } = await setup(t);
  const { session_id } = await start();
  const response = await run(session_id, `
    globalThis.marker = 1;
    console.log("hello", 42);
    console.warn("warning");
    console.error("error");
    return { answer: await Promise.resolve(6 * 7), text: "😺" };
  `);
  assert.deepEqual(await response.json(), {
    result: { answer: 42, text: "😺" }, stdout: "hello 42\nwarning\nerror\n",
  });
  assert.deepEqual(await (await run(session_id, "return typeof marker")).json(), { result: "undefined", stdout: "" });
  assert.deepEqual(await (await run(session_id, "")).json(), { result: null, stdout: "" });
});

test("synchronous SDK returns copies, paginates with current grants and exposes no host APIs", async t => {
  const { start, run, post, admin } = await setup(t);
  const { session_id } = await start();
  await post("workspaces", { name: "closed" }, admin);
  const response = await run(session_id, `
    const page = sdk.workspaces();
    page.items[0].name = "forged";
    let imported = false;
    try { await import("node:http"); imported = true; } catch {}
    return {
      hosts: [typeof fetch, typeof XMLHttpRequest, typeof WebSocket, typeof process,
        typeof require, typeof Deno, typeof Buffer, typeof sdk.fetch, typeof sdk.request],
      imported, names: sdk.workspaces().items.map(w => w.name), help: await sdk.help("workspaces")
    };
  `);
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.deepEqual(body.result.hosts, Array(9).fill("undefined"));
  assert.equal(body.result.imported, false);
  assert.deepEqual(body.result.names, ["default"]);
  assert.match(body.result.help, /nextOffset/);
  const owner = await start(admin);
  const page = await run(owner.session_id, "return sdk.workspaces({limit:1})", admin);
  assert.deepEqual((await page.json()).result, {
    items: [{ name: "closed", access: "rw", publish: true }], truncated: true, nextOffset: 1,
  });
  for (const code of ['sdk.help("https://example.invalid")', 'sdk.workspaces({url:"https://example.invalid"})',
                      'sdk.workspaces({limit:501})', 'sdk.workspaces({offset:-1})']) {
    assert.equal((await run(session_id, code)).status, 400);
  }
});

test("script errors report only safe guest diagnostics", async t => {
  const {start,run} = await setup(t);
  const {session_id} = await start();
  for (const [source,name] of [
    ["const x = ;","SyntaxError"], ["missing","ReferenceError"], ["null.x","TypeError"],
    ['class Custom extends TypeError {}; throw new Custom("bad")',"TypeError"],
    ['throw new Error("boom")',"Error"], ['await Promise.reject(new RangeError("bad"))',"RangeError"],
  ]) {
    const response = await run(session_id, 'console.log("private");\n'+source);
    assert.equal(response.status,422);
    const body = await response.json();
    assert.equal(body.error,"SCRIPT_ERROR");
    assert.equal(body.name,name);
    assert.equal(body.line,2);
    assert.doesNotMatch(JSON.stringify(body),/stdout|private|eval\.js|bootstrap|\/Users/);
  }
  for (const [value,message] of [
    ["undefined","undefined"], ["false","false"], ["42n","42"], ['Symbol("x")',"Symbol(x)"], ["42","42"], ['"boom"',"boom"], ["null","null"], ["Object.create(null)","[Object]"],
    ["{get name(){while(true){}},get message(){while(true){}}}","[Object]"],
    ["new Proxy({}, {getPrototypeOf(){while(true){}}})","[Object]"],
  ]) {
    assert.deepEqual(await (await run(session_id,"throw "+value)).json(),{error:"SCRIPT_ERROR",name:"Thrown",message});
  }
  const forged = await (await run(session_id,'const e=new Error(); e.stack="    at <input>:3:999"; throw e')).json();
  assert.deepEqual(forged,{error:"SCRIPT_ERROR",name:"Error",message:""});
  for (const proxy of ["new Proxy({},traps)", "Proxy.revocable({},traps).proxy"]) {
    const body = await (await run(session_id,`
      const traps = {getPrototypeOf(){while(true){}}};
      throw Object.setPrototypeOf(new Error("safe"),${proxy});
    `)).json();
    assert.equal(body.message,"safe");
  }
  const hostile = await (await run(session_id,`
    const e = new URIError();
    for (const k of ["message","name","stack"]) Object.defineProperty(e,k,{get(){while(true){}}});
    throw e;
  `)).json();
  assert.deepEqual(hostile,{error:"SCRIPT_ERROR",name:"URIError",message:""});
  const deep = await (await run(session_id,'function f(n){if(n)return f(n-1);throw new EvalError()} f(300)')).json();
  assert.equal(deep.name,"EvalError");
  assert.ok(Buffer.byteLength(deep.stack)<=4096);
  const large = await (await run(session_id,'throw new Error("я😀".repeat(2000))')).json();
  assert.ok(large.message.isWellFormed() && Buffer.byteLength(large.message)<=1024);
});

test("enforces source, RPC, output and guest allocation budgets without partial results", async t => {
  const { start, run, server } = await setup(t);
  const { session_id } = await start();
  const ok = await run(session_id, " ".repeat(128 * 1024));
  assert.equal(ok.status, 200);
  const large = await run(session_id, 'return "a".repeat(900000)');
  assert.equal((await large.json()).result.length, 900000);
  for (const [source, error] of [
    ["//" + "я".repeat(64 * 1024), "SOURCE_LIMIT"],
    ['return "я".repeat(530000)', "OUTPUT_LIMIT"],
    ['return Array(100).fill("a".repeat(500000))', "OUTPUT_LIMIT"],
    ['console.log("x".repeat(12 * 1024 * 1024))', "OUTPUT_LIMIT"],
    ['return "x".repeat(12 * 1024 * 1024)', "OUTPUT_LIMIT"],
    ['console.log("a".repeat(600000)); return "b".repeat(500000)', "OUTPUT_LIMIT"],
    ['try { console.log("a".repeat(1100000)); } catch {} return true', "OUTPUT_LIMIT"],
    ['sdk.help("a".repeat(8 * 1024 * 1024))', "RPC_LIMIT"],
    ['new ArrayBuffer(40 * 1024 * 1024)', "MEMORY_LIMIT"],
    ['try { new ArrayBuffer(40 * 1024 * 1024); } catch {} return true', "MEMORY_LIMIT"],
    ['throw new Error("out of memory")', "SCRIPT_ERROR"],
    ['throw new Error("test")', "SCRIPT_ERROR"],
  ] as const) {
    const response = await run(session_id, source);
    const body = await response.json();
    if (error === "SCRIPT_ERROR") assert.equal(body.name, "Error");
    else assert.deepEqual(body, { error }, error);
  }
  assert.equal((await fetch(server.url + "/health")).status, 200);
  assert.deepEqual(await (await run(session_id, "return 42")).json(), { result: 42, stdout: "" });
});

test("session IDs are token-bound, revoked sessions free capacity, live sessions retain their snapshot across restart", async t => {
  const { dir, server, start, post, run, revoke, admin, agent } = await setup(t, { INF8N_MAX_SESSIONS: "2" });
  const other = await (await post("tokens", { name:"extra-agent", role: "agent", grants: [] }, admin)).json();
  const first = await start();
  const second = await start(other.token);
  for (const token of [other.token, admin]) {
    assert.deepEqual(await (await run(first.session_id, "return 1", token)).json(), { error: "SESSION_EXPIRED" });
  }
  await revoke(other.id);
  assert.equal((await run(second.session_id, "", other.token)).status, 401);
  assert.ok((await start()).session_id);
  const saved = await fetch(server.url + "/api/files?workspace=default&path=note", {
    method: "PUT", headers: { authorization: "Bearer " + agent }, body: "before restart",
  });
  assert.equal(saved.status, 201);
  await server.stop();
  const restarted = await serve(t, dir);
  const resumed = await fetch(restarted.url + "/api/run", {
    method: "POST", headers: { authorization: "Bearer " + agent },
    body: JSON.stringify({ session_id: first.session_id, code: "return sdk.status().base_rev" }),
  });
  assert.equal((await resumed.json()).result, first.base_rev);
  const fresh = await fetch(restarted.url + "/api/start", {
    method: "POST", headers: { authorization: "Bearer " + agent },
  });
  assert.equal((await fresh.json()).base_rev, 1);
});

test("session cap never evicts another session, expired IDs release their slots", async t => {
  // Advance wall time in the CLI subprocess without changing the product TTL.
  const clock = join(tempDir(t), "clock");
  writeFileSync(clock, "0");
  const preload = `import { readFileSync } from "node:fs";
    const now = Date.now;
    Date.now = () => now() + Number(readFileSync(${JSON.stringify(clock)}, "utf8"));`;
  const { post, start, run } = await setup(t, {
    INF8N_MAX_SESSIONS: "1", NODE_OPTIONS: "--import=data:text/javascript," + encodeURIComponent(preload),
  });
  const first = await start();
  assert.deepEqual(await (await post("start", {})).json(), { error: "SESSION_LIMIT" });
  assert.equal((await run(first.session_id, "return 1")).status, 200);
  writeFileSync(clock, String(24 * 60 * 60 * 1000));
  assert.deepEqual(await (await run(first.session_id, "")).json(), { error: "SESSION_EXPIRED" });
  assert.notEqual((await start()).session_id, first.session_id);
});

test("two simultaneous runs stay responsive, reject overlap, cancel and release slots", async t => {
  const { server, start, run } = await setup(t);
  const a = await start(), b = await start(), c = await start();
  const controller = new AbortController();
  const running = [a, b].map(({ session_id }) =>
    run(session_id, "for (;;) { await 1; }", undefined, controller.signal).catch(e => e));
  try {
    await new Promise(resolve => setTimeout(resolve, 300));
    const health = await fetch(server.url + "/health", { signal: AbortSignal.timeout(2000) });
    assert.equal(health.status, 200);
    assert.deepEqual(await (await run(a.session_id, "")).json(), { error: "SESSION_BUSY" });
    assert.deepEqual(await (await run(c.session_id, "")).json(), { error: "SERVER_BUSY" });
  } finally {
    controller.abort();
    await Promise.all(running);
  }
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal((await run(a.session_id, "return 1")).status, 200);
});

test("external deadline stops a CPU loop and a continuous RPC loop, next run succeeds", async t => {
  const { start, run, server } = await setup(t);
  const a = await start(), b = await start();
  const began = performance.now();
  const jobs = [run(a.session_id, "while (true) {}"), run(b.session_id, `
    sdk.write("default","slow","a\\n".repeat(2000));sdk.commit("base");
    sdk.write("default","slow","b\\n".repeat(2000));
    while (true) sdk.diff("default","slow",{offset:1})
  `)];
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal((await fetch(server.url + "/health", { signal: AbortSignal.timeout(2000) })).status, 200);
  for (const response of await Promise.all(jobs)) {
    assert.equal(response.status,408);
    assert.deepEqual(await response.json(), { error: "TIMEOUT" });
  }
  const elapsed = performance.now() - began;
  assert.ok(elapsed >= 9500 && elapsed < 14000, "deadline: " + elapsed);
  assert.equal((await run(a.session_id, "return sdk.help()")).status, 200);
});

test("CLI start and run use the same token-bound sessions as REST", async t => {
  const { server, agent, run } = await setup(t);
  const env = { INF8N_URL: server.url, INF8N_TOKEN: agent };
  const local = tempDir(t);
  const input = join(local, "note.md");
  writeFileSync(input, "# Example");
  const pushed = invokeCli(["push", "default", input, "note.md"], env);
  assert.equal(pushed.status, 0, pushed.stderr);
  assert.equal(invokeCli(["start","--task","review"], env).status,0);
  const started = invokeCli(["start"], env);
  assert.equal(started.status, 0, started.stderr);
  const { session_id, base_rev } = JSON.parse(started.stdout);
  assert.equal(base_rev, JSON.parse(pushed.stdout).version);
  const ran = invokeCli(["run", session_id, 'console.log("hi"); return sdk.workspaces().items[0].name'], env);
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(JSON.parse(ran.stdout), { stdout: "hi\n", result: "default" });
  const output = join(local, "copy.md");
  const pulled = invokeCli(["pull", JSON.parse(ran.stdout).result, "note.md", output], env);
  assert.equal(pulled.status, 0, pulled.stderr);
  assert.equal(readFileSync(output, "utf8"), "# Example");
  assert.equal((await run(session_id, "return 1")).status, 200);
  const piped = invokeCli(["run", session_id, "-"], env, "return await 42");
  assert.equal(piped.status, 0, piped.stderr);
  assert.equal(JSON.parse(piped.stdout).result, 42);
  const failed = invokeCli(["run", session_id, 'throw new Error("oops")'], env);
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /SCRIPT_ERROR.*Error.*oops.*line/);
  assert.ok(!failed.stderr.includes(agent));
});

test("Linux refuses run when dataDir is not private", { skip: process.platform !== "linux" }, async t => {
  const { dir, start, run } = await setup(t);
  const { session_id } = await start();
  chmodSync(dir, 0o755);
  try {
    assert.deepEqual(await (await run(session_id, "return true")).json(), { error: "RUNNER_UNAVAILABLE" });
  } finally {
    chmodSync(dir, 0o700);
  }
  assert.equal((await run(session_id, "return true")).status, 200);
});

test("revoking a token during a run denies later SDK requests", async t => {
  const { post, revoke, start, admin, run } = await setup(t);
  const grant = { workspace: "default", access: "ro" };
  const reader = await (await post("tokens", { name:"extra-reader", role: "reader", grants: [grant] }, admin)).json();
  const { session_id } = await start(reader.token);
  const pending = run(session_id, `
    const started = Date.now();
    while (Date.now() - started < 650) {}
    return sdk.workspaces();
  `, reader.token);
  await new Promise(resolve => setTimeout(resolve, 250));
  await revoke(reader.id);
  assert.deepEqual(await (await pending).json(), { error: "UNAUTHORIZED" });
});

test("workspace RPC paginates large responses on record boundaries before hitting IPC limit", async t => {
  const { post, start, admin, run } = await setup(t);
  const { session_id } = await start(admin);
  for (let i = 0; i < 140; i++) {
    const name = "w" + String(i).padStart(3, "0") + "z".repeat(61000);
    assert.equal((await post("workspaces", { name }, admin)).status, 201);
  }
  const response = await run(session_id, `
    const page = sdk.workspaces({ limit: 500 });
    return [page.truncated, page.items.length, page.nextOffset];
  `, admin);
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  const [more, count, offset] = body.result;
  assert.ok(more && count > 0 && count === offset);
  const tail = await run(session_id, `
    let offset = ${offset};
    let count = 0;
    while (offset !== null) {
      const page = sdk.workspaces({limit:500, offset});
      count += page.items.length;
      offset = page.nextOffset;
    }
    return count;
  `, admin);
  assert.equal((await tail.json()).result + count, 141);
});

test("two guest allocation failures leave the server and subsequent runs alive", async t => {
  const { start, run, server } = await setup(t);
  const a = await start(), b = await start();
  const script = "const held = new ArrayBuffer(20 * 1024 * 1024); new ArrayBuffer(20 * 1024 * 1024); return held.byteLength";
  const responses = await Promise.all([run(a.session_id, script), run(b.session_id, script)]);
  for (const response of responses) assert.deepEqual(await response.json(), { error: "MEMORY_LIMIT" });
  assert.equal((await fetch(server.url + "/health")).status, 200);
  assert.equal((await run(a.session_id, "return true")).status, 200);
});

test("deadline also cancels a single delayed SDK request without blocking health", async t => {
  // Inject slow startup into background Node threads, not the HTTP thread
  // or guest. No changes to the database or the SDK methods under test.
  const slow = `import { isMainThread } from 'node:worker_threads';
    if (!isMainThread) await new Promise(resolve => setTimeout(resolve, 15000));`;
  const { server, start, run } = await setup(t, {
    NODE_OPTIONS: "--import=data:text/javascript," + encodeURIComponent(slow),
  });
  const session = await start();
  const began = performance.now();
  const pending = run(session.session_id, 'return sdk.grep("example")');
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal((await fetch(server.url + "/health", { signal: AbortSignal.timeout(2000) })).status, 200);
  assert.deepEqual(await (await pending).json(), { error: "TIMEOUT" });
  assert.ok(performance.now() - began < 14000);
  assert.equal((await run(session.session_id, "return 42")).status, 200);
});
