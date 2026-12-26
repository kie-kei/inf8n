import assert from "node:assert/strict";
import { test } from "node:test";
import { sdkServer } from "./sdk-harness.ts";

test("find matches path segments and pages the visible snapshot plus staging",async t=>{
  const {start,agent,api} = await sdkServer(t);
  await api("workspaces","POST",{name:"hidden"});
  const {run} = await start(agent);
  await run(`
    for(const path of ["current.md","a/b/current.md","gone.md",".dot"]) sdk.write("default",path,"x");
    sdk.commit("files");
  `);
  await (await start()).run('sdk.delete("default","current.md");sdk.write("hidden","current.md","x");sdk.commit("later")');
  const [first,rest,root,nested,none] = await run(`
    sdk.delete("default","gone.md"); sdk.write("default","a/current.md","я");
    return [sdk.find("**/current.md",{limit:1}),sdk.find("**/current.md",{offset:1}),
      sdk.find("*"),sdk.find("?/current.*",{prefix:"a",workspace:"default"}),sdk.find("**/**/**/**/**x")];
  `);
  assert.equal(first.items[0].path,"a/b/current.md");
  assert.equal(first.nextOffset,1);
  assert.equal(first.truncated,true);
  assert.equal(rest.items[1].path,"current.md");
  assert.equal(rest.items[1].author,"agent");
  assert.equal(rest.nextOffset,null);
  assert.deepEqual(root.items.map((f:{path:string})=>f.path),[".dot","current.md"]);
  assert.deepEqual(nested.items,[{workspace:"default",path:"a/current.md",version:null,author:null,size:2,type:"markdown"}]);
  assert.deepEqual(none.items,[]);
  const ordered = await (await start()).run(`
    return [sdk.find("**/current.md"),sdk.grep("x",{glob:"**/current.md"})]
      .map(page => page.items.map(f => [f.workspace,f.path]));
  `);
  const expected = [["default","a/b/current.md"],["hidden","current.md"]];
  assert.deepEqual(ordered,[expected,expected]);
  await run('sdk.find("")',"INVALID_PARAMETER");
  await run('sdk.find("*",{workspace:"hidden"})',"NOT_FOUND");
});

test("grep searches literal substrings per line with bounded context and snapshot visibility",async t=>{
  const {start,agent,api} = await sdkServer(t);
  await api("workspaces","POST",{name:"hidden"});
  const {run} = await start(agent);
  await run(`
    sdk.write("default","a/x.md","До\\r\\nЯ.* Я.*\\r\\nпосле\\nя.*");
    sdk.write("default","gone","Я.*");
    sdk.writeBase64("default","a/file","AP8=");
    sdk.commit("files");
  `);
  await (await start()).run('sdk.delete("default","a/x.md");sdk.write("hidden","x","Я.*");sdk.commit("later")');
  const [hits,exact,filtered] = await run(`
    sdk.delete("default","gone");
    sdk.write("default","b","я.*");
    return [sdk.grep("я.*"),sdk.grep("Я.*",{caseSensitive:true,context:2}),
      sdk.grep("я.*",{workspace:"default",glob:"**/*.md",prefix:"a",offset:1})];
  `);
  assert.deepEqual(hits.items,[
    {workspace:"default",path:"a/x.md",line:2,text:"Я.* Я.*",version:1,author:"agent"},
    {workspace:"default",path:"a/x.md",line:4,text:"я.*",version:1,author:"agent"},
    {workspace:"default",path:"b",line:1,text:"я.*",version:null,author:null},
  ]);
  assert.deepEqual(exact.items,[{...hits.items[0],before:["До"],after:["после","я.*"]}]);
  assert.deepEqual(filtered.items,[hits.items[1]]);
  // Trailing newline terminators do not create phantom empty context lines, while real blank lines stay visible.
  const [eofPlain,eofBlank] = await run(`
    sdk.write("default","eof.md","alpha\\nbeta\\n");
    sdk.write("default","blank.md","gamma\\n\\n");
    return [sdk.grep("beta",{workspace:"default",glob:"eof.md",context:2}).items,
      sdk.grep("gamma",{workspace:"default",glob:"blank.md",context:2}).items];
  `);
  assert.deepEqual(eofPlain[0].before,["alpha"]);
  assert.deepEqual(eofPlain[0].after,[]);
  assert.deepEqual(eofBlank[0].after,[""]);
  await run('sdk.grep("x",{workspace:"hidden"})',"NOT_FOUND");
  await run('sdk.grep("")',"INVALID_PARAMETER");
  await run('sdk.grep("x".repeat(257))',"INVALID_PARAMETER");
  await run('sdk.grep("a\\0b")',"INVALID_PARAMETER");
  await run('sdk.find("x".repeat(513))',"INVALID_PARAMETER");
  await run('sdk.find("a\\0b")',"INVALID_PARAMETER");
  await run('sdk.grep("x",{context:-1})',"INVALID_PARAMETER");
  await run('sdk.grep("x",{context:6})',"INVALID_PARAMETER");
  await run('sdk.grep("x",{context:1.5})',"INVALID_PARAMETER");
  await run('sdk.grep("x",{caseSensitive:"yes"})',"INVALID_PARAMETER");
  await run('sdk.grep("x",{regex:false})',"INVALID_PARAMETER");
});

test("grep scans past the RPC limit, keeps the match and pages whole UTF-8 snippets",async t=>{
  const {start,url,admin} = await sdkServer(t);
  const response = await fetch(url+"/api/files?workspace=default&path=big.txt",{
    method:"PUT",headers:{authorization:"Bearer "+admin},
    body:"😀".repeat(900)+"\r\n"+"я".repeat(4500000)+"needle"+"😀".repeat(600)+"\nend",
  });
  assert.ok(response.ok);
  const {run} = await start();
  const [hit] = (await run('return sdk.grep("needle",{context:1})')).items;
  assert.equal(hit.line,2);
  assert.equal(hit.lineTruncated,true);
  assert.equal(hit.contextTruncated,true);
  assert.match(hit.text,/needle/);
  assert.deepEqual(hit.after,["end"]);
  for (const text of [hit.text,hit.before[0]]) {
    assert.ok(text.isWellFormed() && Buffer.byteLength(text)<=2048);
    assert.ok(!text.includes("�"));
  }
  const page = await run(`
    sdk.write("default","many",("hit"+"я".repeat(1100)+"\\n").repeat(200));
    return sdk.grep("hit",{context:2,limit:500});
  `);
  assert.ok(page.truncated && page.nextOffset>0);
  assert.equal(page.nextOffset,page.items.length);
  assert.equal((await run('return sdk.grep("hit",{offset:'+page.nextOffset+',limit:1})')).items[0].line,page.nextOffset+1);
});

test("whoami returns only the authenticated token name and role", async t => {
  const {start,agent,admin,api} = await sdkServer(t);
  const reader = await (await api("tokens","POST",{name:"observer",role:"reader"})).json();
  for (const [token,name,role] of [[admin,"admin","admin"],[agent,"agent","agent"],[reader.token,"observer","reader"]]) {
    const session = await start(token);
    const me = await (await api("me","GET",undefined,token)).json();
    assert.deepEqual(Object.keys(me).sort(),["id","role"]);
    assert.deepEqual(await session.run("return sdk.whoami()"),{name,role});
    assert.match(await session.run('return sdk.help("whoami")'), /имя и роль/);
  }
});

test("tree and ls paginate a snapshot plus staging, scoped by directory and depth", async t => {
  const {start,agent,api} = await sdkServer(t);
  await api("workspaces","POST",{ name:"hidden" });
  const a = await start(agent);
  await a.run(`
    for (const p of ["x/c","x/b","xy/a","x/a","x/d/e","x0","y"]) sdk.write("default",p,"1");
    sdk.commit("files");
  `);
  const b = await start();
  await b.run('sdk.delete("default","x/a");sdk.write("default","x/new","2");sdk.commit("other")');
  const pages = await a.run(`
    sdk.delete("default","x/b");
    sdk.write("default","x/added","3");
    return [sdk.tree("default","x",null,{limit:2}),sdk.tree("default","x",null,{limit:2,offset:2}),
            sdk.ls("default","x"),sdk.ls("default","x",2),sdk.tree("default","x",1)];
  `);
  const names = (p:{items:{path:string}[]}) => p.items.map(i=>i.path);
  assert.deepEqual(names(pages[0]),["x/a","x/added"]);
  assert.equal(pages[0].nextOffset,2);
  assert.deepEqual(names(pages[1]),["x/c","x/d/e"]);
  assert.equal(pages[1].nextOffset,null);
  assert.deepEqual(names(pages[2]),["x/a","x/added","x/c"]);
  assert.deepEqual(names(pages[4]),["x/a","x/added","x/c"]);
  assert.deepEqual(names(pages[3]),["x/a","x/added","x/c","x/d/e"]);
  await a.run('sdk.tree("hidden")',"NOT_FOUND");
  await a.run('sdk.tree("default","../x")',"INVALID_PATH");
  assert.deepEqual(names(await a.run('sdk.discard();sdk.refresh();return sdk.ls("default","x")')),["x/b","x/c","x/new"]);
});

test("tree and paged search credit only committed versions, including after discard", async t => {
  const {start,agent} = await sdkServer(t);
  await (await start()).run('sdk.write("default","a","apple"); sdk.commit("initial")');
  const writer = await start(agent);
  const stage = 'sdk.write("default","a","apple pie"); sdk.write("default","b","apple");';
  const inspect = `
    const meta = f => [f.path,f.version,f.author];
    const hits = [];
    let offset = 0;
    do {
      const page = sdk.search("apple",{limit:1,offset});
      hits.push(...page.items);
      offset = page.nextOffset;
    } while (offset !== null);
    return [sdk.tree("default").items.map(meta),sdk.ls("default").items.map(meta),
      hits.map(meta),hits.filter(f => f.author === sdk.whoami().name).map(f => f.path)];
  `;
  const staged = [["a",null,null],["b",null,null]];
  assert.deepEqual(await writer.run(stage+inspect),[staged,staged,staged,[]]);
  const original = [["a",1,"admin"]];
  assert.deepEqual(await writer.run("sdk.discard();"+inspect),[original,original,original,[]]);
  const saved = [["a",2,"agent"],["b",2,"agent"]];
  assert.deepEqual(await writer.run(stage+'sdk.commit("save");'+inspect),[saved,saved,saved,["a","b"]]);
});

test("REST FTS persists, scopes paths and grants before ranking and paging, follows rollback", async t => {
  const app = await sdkServer(t);
  const {start,agent,api} = app;
  await api("workspaces","POST",{name:"closed"});
  const a = await start();
  await a.run(`
    sdk.write("closed","secret","apple apple apple apple");
    sdk.write("default","a/1","apple");
    sdk.write("default","a/2","apple apple");
    sdk.write("default","a/3","apple");
    sdk.write("default","abc/4","apple apple apple");
    sdk.write("default","a/5","pineapple");
    sdk.commit("files");
  `);
  const route = "search?q=app*&prefix=a&limit=1";
  async function search(offset:number) {
    const response = await api(route+"&offset="+offset,"GET",undefined,agent);
    assert.equal(response.status,200);
    return response.json();
  }
  const first = await search(0);
  assert.equal(first.results[0].path,"a/2");
  assert.match(first.results[0].snippet,/apple/);
  assert.equal(first.nextOffset,1);
  assert.equal((await search(1)).results[0].path,"a/1");
  assert.equal((await search(2)).results[0].path,"a/3");
  assert.equal((await search(2)).nextOffset,null);
  assert.equal((await api("search?q=apple&workspace=closed","GET",undefined,agent)).status,404);
  assert.equal((await api("search?q=apple&limit=501")).status,400);
  const page = await (await api("search?q=apple&limit=1","GET",undefined,agent)).json();
  assert.equal(page.results[0].path,"abc/4");
  assert.doesNotMatch(JSON.stringify(page),/closed|secret/);
  await api("files?workspace=default&path=a/2&ifVersion=1","DELETE");
  assert.equal((await search(0)).results[0].path,"a/1");
  await api("rollback","POST",{targetRev:1,expectedHead:2});
  await app.restart();
  assert.equal((await search(0)).results[0].path,"a/2");
});

test("search merges old snapshot and staging before ranking, with deletes and MIME changes", async t => {
  const {start,agent,api} = await sdkServer(t);
  const a = await start(agent);
  await a.run(`
    sdk.write("default","a.md","alpha");
    sdk.write("default","gone","alpha");
    sdk.write("default","stay","alpha");
    sdk.writeBase64("default","binary","YWxwaGE=","application/octet-stream");
    sdk.commit("A");
  `);
  const b = await start();
  await b.run(`
    sdk.write("default","a.md","beta");
    sdk.delete("default","gone");
    sdk.write("default","new","alpha");
    sdk.write("default","binary","alpha");
    sdk.commit("B");
  `);
  assert.deepEqual(await a.run(`
    const pair = ({version,author}) => [version,author];
    const latest = sdk.history().items[0];
    return [sdk.read("default","a.md"), pair(sdk.tree("default").items[0]),
      pair(sdk.ls("default").items[0]), pair(sdk.search("alpha").items[0]),
      latest.author, sdk.history({rev:latest.rev}).author, sdk.readAt("default","a.md",latest.rev)];
  `),["alpha",[1,"agent"],[1,"agent"],[1,"agent"],"admin","admin","beta"]);
  const view = 'return [sdk.read("default","a.md"),sdk.tree("default").items.map(x=>x.path),sdk.search("alpha").items.map(x=>x.path)]';
  assert.deepEqual(await a.run(view),["alpha",["a.md","binary","gone","stay"],["a.md","gone","stay"]]);
  const paths = 'const find = (q="alpha", opts) => sdk.search(q,opts ?? {}).items.map(x=>x.path);';
  assert.deepEqual(await a.run(paths+'return [find(),find("beta"),sdk.read("default","a.md")]'),
    [["a.md","gone","stay"],[],"alpha"]);
  assert.deepEqual(await a.run(paths+`
    sdk.writeBase64("default","a.md","YWxwaGE=","application/octet-stream");
    sdk.delete("default","stay");
    sdk.write("default","binary","alpha alpha");
    sdk.write("default","own","alpha");
    return [find(),find("al*",{limit:1,offset:1}),sdk.readBase64("default","a.md")];
  `),[["binary","gone","own"],["gone"],"YWxwaGE="]);
  assert.deepEqual(await a.run(paths+'sdk.discard();sdk.refresh();return [find(),find("beta")]'),
    [["binary","new","stay"],["a.md"]]);
  assert.deepEqual(await a.run(view),["beta",["a.md","binary","new","stay"],["binary","new","stay"]]);
  await a.run('sdk.writeBase64("default","binary","YWxwaGE=","application/octet-stream");sdk.commit("mime")');
  const head = await (await api("search?q=alpha")).json();
  assert.deepEqual(head.results.map((r:{path:string}) => r.path),["new","stay"]);
  assert.deepEqual(await b.run(paths+'return find()'),["binary","new","stay"]);
  assert.deepEqual(await a.run(paths+'return find()'),["new","stay"]);
});

test("Markdown outline and sections use line IDs, byte sizes, nesting and fences; readLines clips at EOF", async t => {
  const {start} = await sdkServer(t);
  const a = await start();
  const part = "## Repeat\nёж\n### Child\ninside\n";
  const doc = "# Start\n## Repeat\none\n~~~js\n# skip\n~~~\n" + part + "## Last\nend";
  const code = 'sdk.write("default","a.md",'+JSON.stringify(doc)+');';
  const [outline,section,lines] = await a.run(code+`
    return [sdk.outline("default","a.md"),sdk.readSection("default","a.md",7),sdk.readLines("default","a.md",11,99)]
  `);
  assert.deepEqual(outline.map((h:{line:number})=>h.line),[1,2,7,9,11]);
  assert.deepEqual(outline[2],{id:7,line:7,level:2,title:"Repeat",size:Buffer.byteLength(part)});
  assert.equal(outline[0].size,Buffer.byteLength(doc));
  assert.equal(section,part);
  assert.equal(lines,"## Last\nend");
  await a.run('sdk.write("default","a.md","new");sdk.readSection("default","a.md",7)',"NOT_FOUND");
  await a.run('sdk.write("default","t","abc");sdk.outline("default","t")',"NOT_MARKDOWN");
  await a.run('sdk.writeBase64("default","a.md","AA==");sdk.readLines("default","a.md",1,2)',"NOT_TEXT");
  await a.run('sdk.readLines("default","a.md",0,2)',"INVALID_PARAMETER");
  const help = await a.run('return sdk.help("outline")');
  assert.match(help,/readSection/);
});

test("10,000 files fit a bounded start and page without omissions in tree and equal-score FTS", async t => {
  const {start,api} = await sdkServer(t);
  const a = await start();
  for (let i=0;i<10000;i+=1000) {
    await a.run(`
      for (let n=${i}; n<${i+1000}; n++) sdk.write("default","folder/"+String(n).padStart(4,"0"),"shared");
      sdk.commit("batch");
    `);
  }
  const preview = await (await api("start","POST",{})).json();
  assert.ok(Buffer.byteLength(JSON.stringify(preview)) <= 16384);
  assert.equal(preview.truncated,true);
  assert.equal(preview.base_rev,10);
  assert.match(preview.manual,/readSection/);
  const b = await start();
  for (const expression of ['sdk.tree("default","folder",null,opts)','sdk.search("shared",opts)']) {
    const result = await b.run(`
      const names = [], sizes = [];
      let offset = 0;
      do {
        const opts = {limit:491,offset};
        const page = ${expression};
        if (page.truncated !== (page.nextOffset !== null)) throw new Error("pagination");
        sizes.push(page.items.length);
        for (const item of page.items) names.push(item.path);
        offset = page.nextOffset;
      } while(offset !== null);
      return { names,sizes };
    `);
    assert.equal(result.sizes.at(-1),180);
    assert.deepEqual(result.names, Array.from({length:10000},(_,i)=>"folder/"+String(i).padStart(4,"0")));
  }
});

test("Setext headings bound sections and fenced and indented code do not create headings", async t => {
  const {start} = await sdkServer(t);
  const a = await start();
  const intro = "Title\r\n=====\r\n\r\n    # skip\r\n\r\n";
  const first = "First\r\n-----\r\n\r\n```\r\n# skip\r\n```\r\n";
  const doc = intro + first + "## Next\r\nx";
  const headings = await a.run('sdk.write("default","a.md",'+JSON.stringify(doc)+');return sdk.outline("default","a.md")');
  assert.deepEqual(headings.map((h:{title:string})=>h.title), ["Title","First","Next"]);
  assert.equal(headings[1].size,Buffer.byteLength(first));
  assert.equal(await a.run('return sdk.readSection("default","a.md",6)'),first);
});

test("REST search does not occupy the HTTP thread during a delayed lookup", async t => {
  const slow = `import {isMainThread} from 'node:worker_threads';
    if (!isMainThread) await new Promise(resolve=>setTimeout(resolve,750));`;
  const {url,api} = await sdkServer(t,{NODE_OPTIONS:"--import=data:text/javascript,"+encodeURIComponent(slow)});
  const pending = api("search?q=note");
  await new Promise(resolve=>setTimeout(resolve,100));
  const ready = await fetch(url+"/health",{signal:AbortSignal.timeout(600)});
  assert.equal(ready.status,200);
  assert.equal((await pending).status,200);
});
