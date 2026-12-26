import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { test } from "node:test";
import { sdkServer } from "../sdk-harness.ts";
import { browserPage, login } from "./browser.ts";

test("admin can delete an empty workspace from the tree menu", async t => {
  const {api,url,admin} = await sdkServer(t);
  await api("workspaces","POST",{name:"work"});
  const page = await browserPage(t);
  await login(page,url,admin);
  const spaces = page.getByRole("combobox",{name:"Пространство"});
  await spaces.selectOption("work");
  await page.getByRole("button",{name:"Меню дерева"}).click();
  page.once("dialog", dialog=>dialog.accept());
  await page.getByRole("button",{name:"Удалить пространство"}).click();
  await spaces.locator('option[value="work"]').waitFor({state:"detached"});
  assert.equal(await spaces.inputValue(),"default");
});

test("token login, workspace switch, nested files, scope and logout", async t => {
  const {start,api,url,admin,agent} = await sdkServer(t);
  await api("workspaces","POST",{name:"work"});
  await (await start()).run(`
    sdk.write("default","a.txt","home text");
    sdk.write("work","notes/doc.txt","private text"); sdk.commit("files");
  `);
  const page = await browserPage(t);
  const response = await page.goto(url);
  assert.equal(response?.status(),200);
  assert.match(response!.headers()["content-security-policy"]!,/frame-ancestors 'none'/);
  await page.getByLabel("Токен доступа").fill("invalid");
  await page.getByRole("button",{name:"Войти"}).click();
  await page.getByRole("alert").waitFor();
  await login(page,url,admin);
  await page.getByRole("button",{name:"a.txt",exact:true}).click();
  await page.getByText("home text",{exact:true}).waitFor();
  const sections = page.getByRole("navigation",{name:"Разделы"});
  await sections.getByRole("button",{name:"История"}).click();
  await sections.getByRole("button",{name:"История"}).and(page.locator('[aria-current="page"]')).waitFor();
  await sections.getByRole("button",{name:"Файлы"}).click();
  await sections.getByRole("button",{name:"Файлы"}).and(page.locator('[aria-current="page"]')).waitFor();
  await page.getByText("Выберите файл в дереве.").waitFor();
  await page.getByRole("combobox",{name:"Пространство"}).selectOption("work");
  await page.getByText("notes",{exact:true}).waitFor();
  await page.getByRole("button",{name:"doc.txt",exact:true}).click();
  await page.getByText("private text",{exact:true}).waitFor();
  assert.ok(!page.url().includes(admin));
  assert.ok(!await page.evaluate(value => JSON.stringify([localStorage,sessionStorage]).includes(value),admin));
  await page.getByRole("button",{name:"Выйти"}).click();
  await page.getByLabel("Токен доступа").waitFor();
  assert.doesNotMatch(await page.locator("body").innerText(),/private text/);
  await login(page,url,agent);
  assert.deepEqual(await page.locator("option").allTextContents(),["default"]);
  await page.reload();
  await page.getByLabel("Токен доступа").waitFor();
});

test("read-only Markdown stays literal; images open separately with authorization", async t => {
  const {start,url,agent} = await sdkServer(t);
  const doc = '# Notes\n\n**bold** <img src=x onerror="window.pwned=1">\n\n![dot](../img.png)\n\n' +
    '![external](https://external.invalid/pixel) [bad](javascript:alert(1)) [good](https://example.org/)';
  await (await start()).run(`
    sdk.write("default","folder/doc.md",${JSON.stringify(doc)});
    sdk.writeBase64("default","img.png","iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=","image/png");
    sdk.write("default","<img onerror=alert(1)>","plain");
    sdk.commit("files");
  `);
  const page = await browserPage(t);
  const network: string[] = [];
  let authorized = false;
  page.on("request", r => {
    if (r.url().startsWith("http") && (!r.url().startsWith(url+"/") || /\/api\/(preview|start|run)/.test(r.url()))) network.push(r.url());
    if (r.url().includes("path=img.png")) authorized = r.headers().authorization === "Bearer "+agent;
  });
  await login(page,url,agent);
  await page.getByRole("button",{name:"doc.md",exact:true}).click();
  const source = page.getByLabel("Текст документа");
  for (const line of doc.split("\n").filter(Boolean)) await source.getByText(line,{exact:true}).waitFor();
  const before = await source.innerText();
  await source.press("x");
  assert.equal(await source.innerText(),before);
  assert.equal(await page.locator("article img,article a").count(),0);
  assert.equal(await page.getByRole("button",{name:"Сохранить"}).count(),0);
  assert.deepEqual(network,[]);
  assert.equal(await page.locator("[onerror],article script,article iframe").count(),0);
  assert.match(await page.locator("article").innerText(),/onerror/);
  assert.equal(await page.getByRole("button",{name:"Изменить"}).count(),0);
  await page.getByRole("button",{name:"img.png",exact:true}).click();
  await page.getByAltText("img.png").evaluate(img=>(img as HTMLImageElement).decode());
  assert.equal(authorized,true);
});

test("admin edits protected Markdown from search; stale tab keeps draft, rejects lost update", async t => {
  const {start,url,admin,api} = await sdkServer(t);
  await (await start()).run('sdk.write("default","a.md","# Orange"); sdk.commit("init")');
  assert.equal((await api("rules?workspace=default","PUT",{
    rules:[{path:"a.md",scope:"exact",mode:"protected"}],
  })).status,200);
  const a = await browserPage(t);
  const b = await a.context().newPage();
  for (const page of [a,b]) {
    await login(page,url,admin);
    await page.getByRole("searchbox").fill("Orange");
    await page.getByRole("searchbox").press("Enter");
    await page.getByRole("button",{name:/a\.md.*Orange/i}).click();
    const source = page.getByLabel("Текст документа");
    assert.equal(await source.innerText(),"# Orange");
    await source.press("ControlOrMeta+a");
    await page.keyboard.insertText(page === a ? "# Green" : "# Draft");
  }
  await a.getByRole("button",{name:"Сохранить"}).click();
  await a.getByText("# Green",{exact:true}).waitFor();
  await a.getByText("Ничего не найдено").waitFor();
  await b.getByRole("button",{name:"Сохранить"}).click();
  assert.match(await b.getByRole("alert").innerText(),/конфликт/i);
  assert.equal(await b.getByLabel("Текст документа").innerText(),"# Draft");
  assert.equal(await (await api("files?workspace=default&path=a.md")).text(),"# Green");
});

test("history details, stale HEAD rejection and confirmed workspace rollback refresh search", async t => {
  const {start,url,admin,agent,api} = await sdkServer(t);
  const researcher = await (await api("tokens","POST",{
    name:"researcher",role:"agent",grants:[{workspace:"default",access:"rw"}],
  })).json();
  const a = await start(researcher.token);
  await a.run('sdk.write("default","a.md","# Orange"); sdk.commit("First"); sdk.write("default","a.md","# Green"); sdk.commit("Second")');
  const page = await browserPage(t);
  await login(page,url,agent);
  await page.getByRole("button",{name:"a.md",exact:true}).click();
  await page.getByText("# Green",{exact:true}).waitFor();
  assert.equal(await page.getByRole("button",{name:/История|Изменить|Откатить/}).count(),0);
  assert.equal((await api("rollback","POST",{targetRev:1,expectedHead:2},agent)).status,403);
  await login(page,url,admin);
  await page.getByRole("searchbox").fill("Orange");
  await page.getByRole("searchbox").press("Enter");
  await page.getByText("Ничего не найдено").waitFor();
  async function history() {
    await page.getByRole("button",{name:"История"}).click();
    const first = page.getByRole("button",{name:/First/});
    const caption = /\d{4}-\d{2}-\d{2}.* · researcher · agent #3$/;
    assert.match(await first.innerText(),caption);
    await first.click();
    await page.getByText("default/a.md",{exact:true}).waitFor();
    await page.getByText(caption).waitFor();
  }
  page.on("dialog", async dialog=>{await dialog.accept();});
  await history();
  await a.run('sdk.write("default","next","Later"); sdk.commit("Third")');
  await page.getByRole("button",{name:"Откатить default"}).click();
  assert.match(await page.getByRole("alert").innerText(),/конфликт/i);
  await history();
  await page.getByRole("button",{name:"Откатить default"}).click();
  await page.getByRole("button",{name:/a\.md.*Orange/i}).click();
  await page.getByText("# Orange",{exact:true}).waitFor();
  assert.equal((await api("files?workspace=default&path=next")).status,404);
  assert.equal((await (await api("history")).json()).headRev,4);
});

test("pending save keeps later input and guards navigation until save, discard or cancel", async t => {
  const {start,url,admin,agent,api} = await sdkServer(t);
  await (await start(agent)).run('sdk.write("default","a.md","ab");sdk.write("default","b","other");sdk.commit("init")');
  const page = await browserPage(t);
  await login(page,url,admin);
  await page.getByText("a.md",{exact:true}).click();
  const source = page.getByLabel("Текст документа");
  await source.press("Home");
  await page.getByText("v1 · agent",{exact:true}).waitFor();
  await source.press("ArrowRight");
  await page.keyboard.insertText("1");
  const pending = Promise.withResolvers<void>(), sent = Promise.withResolvers<void>();
  await page.route("**/api/files?*",async route=>{
    if (route.request().method()==="PUT") {
      sent.resolve();
      await pending.promise;
    }
    await route.continue();
  });
  await source.press("ControlOrMeta+s");
  await sent.promise;
  await page.keyboard.insertText("2");
  pending.resolve();
  await page.getByText("v2 · admin",{exact:true}).waitFor();
  await page.keyboard.insertText("3");
  assert.equal(await source.innerText(),"a123b");
  await page.getByText("Не сохранено").waitFor();
  const other = page.getByRole("button",{name:"b",exact:true});
  const choose = (name:string)=>page.getByRole("dialog").getByRole("button",{name,exact:true}).click();
  await other.click();
  await choose("Отмена");
  assert.equal(await source.innerText(),"a123b");
  await other.click();
  await choose("Сохранить");
  await page.getByText("other").waitFor();
  assert.equal(await (await api("files?workspace=default&path=a.md")).text(),"a123b");
  await source.press("x");
  await page.getByRole("button",{name:"Выйти"}).click();
  await choose("Не сохранять");
  await page.getByLabel("Токен доступа").waitFor();
  assert.equal(await (await api("files?workspace=default&path=b")).text(),"other");
});

test("focus refreshes clean text, warns before save on conflicts and preserves deleted text",async t=>{
  const {start,url,admin,api} = await sdkServer(t);
  const a = await start();
  await a.run('sdk.write("default","a","old");sdk.commit("init")');
  const page = await browserPage(t);
  await login(page,url,admin);
  const open = ()=>page.getByRole("button",{name:"a",exact:true}).click();
  const focus = ()=>page.evaluate(()=>window.dispatchEvent(new Event("focus")));
  await open();
  const source = page.getByLabel("Текст документа");
  await source.waitFor();
  await a.run('sdk.write("default","a","fresh");sdk.commit("update")');
  await focus();
  await page.getByText("fresh",{exact:true}).waitFor();
  await source.press("End");
  await source.press("x");
  await a.run('sdk.write("default","a","changed");sdk.commit("update")');
  await focus();
  await page.getByText(/изменён другим/).waitFor();
  await page.getByRole("button",{name:"История"}).click();
  await page.getByRole("dialog").getByText("Сохранить",{exact:true}).click();
  await page.getByText(/Конфликт версий/).waitFor();
  assert.equal(await source.innerText(),"freshx");
  assert.equal(await (await api("files?workspace=default&path=a")).text(),"changed");
  await open();
  await page.getByText("Не сохранять",{exact:true}).click();
  await page.getByText("changed",{exact:true}).waitFor();
  await a.run('sdk.delete("default","a");sdk.commit("remove")');
  await focus();
  await page.getByText(/Файл удалён/).waitFor();
  await source.press("x");
  assert.equal(await source.innerText(),"changed");
});

test("PDF download preserves bytes, switching revokes URL and fake PDF stays inert",async t=>{
  const {url,admin} = await sdkServer(t);
  const page = await browserPage(t);
  await page.setContent("<h1>inf8n PDF</h1><p>Document 18</p>");
  const pdf = await page.pdf();
  for (const [path,body] of [["real.bin",pdf],["fake.pdf",Buffer.from("<svg onload='alert(1)'/>")]] as const) {
    const response = await page.request.put(url+"/api/files?workspace=default&path="+path,{
      headers:{authorization:"Bearer "+admin,"Content-Type":"application/octet-stream"},data:body,
    });
    assert.equal(response.status(),201);
  }
  await login(page,url,admin);
  await page.getByText("real.bin",{exact:true}).click();
  const frame = page.locator("article iframe");
  const src = await frame.getAttribute("src");
  assert.match(src!,/^blob:/);
  const download = page.waitForEvent("download");
  await page.getByRole("link",{name:"Скачать"}).click();
  const file = await download;
  assert.equal(file.suggestedFilename(),"real.bin");
  assert.deepEqual(await readFile(await file.path()),pdf);
  await page.getByText("fake.pdf",{exact:true}).click();
  await page.getByText(/байт · v2 · admin$/).waitFor();
  assert.equal(await page.locator("article iframe,article img,article svg").count(),0);
  assert.equal(await page.evaluate(async url=>fetch(url).then(()=>true,()=>false),src!),false);
});

test("only tree width, visibility, font size and wrapping persist across logins", async t=>{
  const {start,url,admin} = await sdkServer(t);
  await (await start()).run('sdk.write("default","secret","private");sdk.commit("init")');
  const page = await browserPage(t);
  await login(page,url,admin);
  await page.getByText("secret",{exact:true}).click();
  const resize = page.getByRole("separator",{name:"Ширина дерева"});
  const width = async ()=> (await page.locator("aside").boundingBox())!.width;
  const before = await width();
  await resize.press("ArrowRight");
  const after = await width();
  assert.ok(after>before);
  await page.getByRole("button",{name:"Увеличить шрифт"}).click();
  await page.getByLabel("Перенос строк").uncheck();
  await page.getByRole("button",{name:"Скрыть дерево"}).click();
  await login(page,url,admin);
  await page.getByRole("button",{name:"Показать дерево"}).click();
  assert.equal(await width(),after);
  await page.getByText("secret",{exact:true}).click();
  assert.equal(await page.getByLabel("Перенос строк").isChecked(),false);
  assert.equal(await page.getByLabel("Текст документа").evaluate(el=>getComputedStyle(el).fontSize),"16px");
  assert.doesNotMatch(await page.evaluate(()=>JSON.stringify(localStorage)),/secret|private|default|inf8n_/);
});

test("empty tree menu creates Markdown, upload replaces with classified bytes after confirmation",async t=>{
  const {url,admin,api} = await sdkServer(t);
  const page = await browserPage(t);
  await login(page,url,admin);
  const menu = page.getByRole("menu");
  const list = page.getByRole("navigation",{name:"Файлы"});
  await list.getByText("Пока нет файлов").click({button:"right"});
  page.once("dialog",d=>d.accept("docs/new.md"));
  await menu.getByText("Создать файл").click();
  const file = list.getByText("new.md",{exact:true});
  await file.waitFor();
  const read = ()=>api("files?workspace=default&path=docs/new.md");
  assert.equal((await read()).headers.get("x-file-type"),"markdown");
  const folder = list.getByText("docs",{exact:true});
  for (const [mime,bytes,type] of [["application/octet-stream","a\0b","binary"],["","# hello","markdown"]] as const) {
    await folder.click({button:"right"});
    const picker = page.waitForEvent("filechooser");
    await menu.getByText("Загрузить").click();
    page.once("dialog",async d=>{
      page.once("dialog",confirm=>confirm.accept());
      await d.accept(d.defaultValue());
    });
    const written = page.waitForResponse(r=>r.request().method()==="PUT");
    await (await picker).setFiles({name:"new.md",mimeType:mime,buffer:Buffer.from(bytes)});
    assert.equal((await written).status(),200);
    const response = await read();
    assert.equal(response.headers.get("x-file-type"),type);
    assert.equal(await response.text(),bytes);
    await file.click();
    if (type==="binary") await page.getByText(/байт/).waitFor();
    else await page.getByText("# hello",{exact:true}).waitFor();
  }
});

test("folder move scans every page before mutation; failed copy never deletes the source",async t=>{
  const {start,url,admin,api} = await sdkServer(t);
  const a = await start();
  await a.run('sdk.write("default","a/first","one");sdk.write("default","a/second","two");sdk.commit("init")');
  await a.run('for(let i=0;i<99;i++) sdk.write("default","m"+i,"x");sdk.write("default","z/other","other");sdk.commit("many")');
  const page = await browserPage(t);
  await login(page,url,admin);
  await page.getByText("first",{exact:true}).click();
  await page.getByText("one",{exact:true}).waitFor();
  const rename = async (target:string)=>{
    await page.getByText("a",{exact:true}).click({button:"right"});
    page.once("dialog",d=>d.accept(target));
    await page.getByRole("menu").getByText("Переименовать").click();
  };
  const writes:string[] = [];
  page.on("request",r=>{
    if (r.method()!=="GET") writes.push(r.method()+" "+new URL(r.url()).searchParams.get("path"));
  });
  await rename("z");
  await page.getByText(/занят/).waitFor();
  assert.deepEqual(writes,[]);
  await page.route("**/api/files?*",async route=>{
    const req = route.request();
    if (req.method()==="PUT" && req.url().includes("second")) {
      await route.fetch();
      await page.evaluate(()=>window.dispatchEvent(new Event("focus")));
      await route.abort();
    } else await route.continue();
  });
  const refreshed = page.waitForResponse(r=>r.status()===404 && r.url().includes("first"));
  await rename("b");
  await refreshed;
  await page.getByText(/a\/second.*b\/second/).waitFor();
  assert.deepEqual(writes,["PUT b/first","DELETE a/first","PUT b/second"]);
  for (const path of ["a/second","b/second"]) {
    assert.equal(await (await api("files?workspace=default&path="+path)).text(),"two");
  }
  assert.equal((await api("files?workspace=default&path=a/first")).status,404);
});

test("drop upload and move; concurrent edit prevents deletion after copy with new extension",async t=>{
  const {start,url,admin,api} = await sdkServer(t);
  const a = await start();
  await a.run('sdk.write("default","folder/doc","x");sdk.commit("init")');
  const page = await browserPage(t);
  await login(page,url,admin);
  const tree = page.getByRole("navigation",{name:"Файлы"});
  const folder = tree.getByText("folder",{exact:true});
  await folder.waitFor();
  const dataTransfer = await page.evaluateHandle(()=>{
    const dt = new DataTransfer();
    dt.items.add(new File(["# Test"],"raw.md",{type:"application/octet-stream"}));
    dt.items.add(new File(["plain"],"text.txt"));
    return dt;
  });
  await tree.dispatchEvent("drop",{dataTransfer});
  const raw = tree.getByText("raw.md",{exact:true});
  await tree.getByText("text.txt").waitFor();
  assert.equal((await api("files?workspace=default&path=text.txt")).headers.get("x-file-type"),"text");
  await raw.dragTo(folder);
  await page.getByLabel("Меню folder/raw.md",{exact:true}).waitFor();
  await page.route("**/api/files?*",async route=>{
    if (route.request().method()==="DELETE") {
      await (await start()).run('sdk.write("default","folder/raw.md","later");sdk.commit("race")');
    }
    await route.continue();
  });
  await raw.hover();
  await page.getByLabel("Меню folder/raw.md",{exact:true}).click();
  page.once("dialog",d=>d.accept("raw.txt"));
  await page.getByRole("menu").getByText("Переименовать").click();
  await page.getByText(/folder\/raw.md.*folder\/raw.txt/).waitFor();
  const copy = await api("files?workspace=default&path=folder/raw.txt");
  assert.equal(copy.headers.get("x-file-type"),"markdown");
  assert.equal(await copy.text(),"# Test");
  assert.equal(await (await api("files?workspace=default&path=folder/raw.md")).text(),"later");
});

test("editor shortcuts stay local; no-op save does not create a revision",async t=>{
  const {start,url,admin,api} = await sdkServer(t);
  await (await start()).run('sdk.write("default","a","one");sdk.commit("init")');
  const page = await browserPage(t);
  await login(page,url,admin);
  await page.getByText("a",{exact:true}).click();
  const source = page.getByLabel("Текст документа");
  await source.press("End");
  await source.press("x");
  await source.press("ControlOrMeta+z");
  assert.equal(await source.innerText(),"one");
  const slash = page.waitForEvent("console",msg=>msg.text()==="free shortcut");
  await page.evaluate(()=>{
    window.addEventListener("keydown",event=>{
      if (event.key==="/" && !event.defaultPrevented) console.log("free shortcut");
    });
  });
  await source.press("ControlOrMeta+/");
  await slash;
  await source.press("ControlOrMeta+s");
  await source.press("ControlOrMeta+Shift+z");
  assert.equal(await source.innerText(),"onex");
  await source.press("ControlOrMeta+s");
  await page.getByText("v2 · admin",{exact:true}).waitFor();
  assert.equal((await (await api("history")).json()).headRev,2);
  await source.press("ControlOrMeta+f");
  await page.keyboard.type("ne");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");
  await page.keyboard.insertText("ff");
  assert.equal(await source.innerText(),"offx");
});

test("scroll and caret survive save; deleted draft stays copyable without recreating the file",async t=>{
  const {start,url,admin,api} = await sdkServer(t);
  await (await start()).run('sdk.write("default","a","row\\n".repeat(300)+"last");sdk.commit("init")');
  const page = await browserPage(t);
  await login(page,url,admin);
  await page.getByText("a",{exact:true}).click();
  const source = page.getByLabel("Текст документа");
  await source.press("ControlOrMeta+End");
  await source.press("x");
  const line = source.getByText("lastx",{exact:true});
  await line.waitFor();
  const before = (await line.boundingBox())!.y;
  await source.press("ControlOrMeta+s");
  await page.getByText("v2 · admin",{exact:true}).waitFor();
  assert.equal((await line.boundingBox())!.y,before);
  await page.keyboard.insertText("y");
  await (await start()).run('sdk.delete("default","a");sdk.commit("remove")');
  await page.evaluate(()=>window.dispatchEvent(new Event("focus")));
  await page.getByText(/Файл удалён/).waitFor();
  await source.getByText("lastxy",{exact:true}).waitFor();
  await page.getByRole("button",{name:"Сохранить"}).click();
  await page.getByText(/Конфликт версий/).waitFor();
  assert.equal((await api("files?workspace=default&path=a")).status,404);
});

test("upload respects confirmed version; rename preserves category, delete can be followed by recreation",async t=>{
  const {start,url,admin,api} = await sdkServer(t);
  const page = await browserPage(t);
  await login(page,url,admin);
  const tree = page.getByRole("navigation",{name:"Файлы"});
  const menu = page.getByRole("menu");
  async function upload(value:string) {
    await page.getByRole("button",{name:"Меню дерева"}).click();
    const picker = page.waitForEvent("filechooser");
    await menu.getByText("Загрузить").click();
    page.once("dialog",d=>d.accept(d.defaultValue()));
    await (await picker).setFiles({name:"a.txt",mimeType:"",buffer:Buffer.from(value)});
  }
  await upload("first");
  const file = tree.getByText("a.txt",{exact:true});
  await file.waitFor();
  await page.route("**/api/files?*",async route=>{
    if (route.request().method()==="PUT") {
      await (await start()).run('sdk.write("default","a.txt","latest");sdk.commit("race")');
    }
    await route.continue();
  });
  page.on("dialog",async d=>{ if (d.type()==="confirm") await d.accept(); });
  await upload("overwrite");
  await page.getByText(/Конфликт версий/).waitFor();
  await page.unrouteAll();
  await file.click({button:"right"});
  page.once("dialog",d=>d.accept("b.md"));
  await menu.getByText("Переименовать").click();
  const next = tree.getByText("b.md",{exact:true});
  await next.waitFor();
  const saved = await api("files?workspace=default&path=b.md");
  assert.equal(saved.headers.get("x-file-type"),"text");
  assert.equal(await saved.text(),"latest");
  await next.click({button:"right"});
  await menu.getByText("Удалить").click();
  await tree.getByText("Пока нет файлов").waitFor();
  await upload("again");
  await file.waitFor();
  assert.equal(await (await api("files?workspace=default&path=a.txt")).text(),"again");
});

test("undo during PUT keeps unload protection, then undoing a deleted draft locks the text",async t=>{
  const {start,url,admin} = await sdkServer(t);
  await (await start()).run('sdk.write("default","a","base");sdk.commit("init")');
  const page = await browserPage(t);
  await login(page,url,admin);
  await page.getByText("a",{exact:true}).click();
  const source = page.getByLabel("Текст документа");
  await source.press("End");
  await source.press("x");
  const pending = Promise.withResolvers<void>();
  await page.route("**/api/files?*",async route=>{
    if (route.request().method()==="PUT") await pending.promise;
    await route.continue();
  });
  const put = page.waitForRequest(r=>r.method()==="PUT");
  await source.press("ControlOrMeta+s");
  await put;
  try {
    await source.press("ControlOrMeta+z");
    assert.equal(await source.innerText(),"base");
    const unloading = page.waitForEvent("dialog");
    await page.close({runBeforeUnload:true});
    const warning = await unloading;
    assert.equal(warning.type(),"beforeunload");
    await warning.dismiss();
  } finally { pending.resolve(); }
  await page.getByText("v2 · admin",{exact:true}).waitFor();
  await (await start()).run('sdk.delete("default","a");sdk.commit("remove")');
  await page.evaluate(()=>window.dispatchEvent(new Event("focus")));
  await page.getByText(/Файл удалён/).waitFor();
  await source.press("ControlOrMeta+Shift+z");
  await source.press("y");
  assert.equal(await source.innerText(),"basex");
});

test("multi-file drop continues after replacing the open file", async t=>{
  const {start,url,admin,api} = await sdkServer(t);
  await (await start()).run('sdk.write("default","a","old");sdk.commit("init")');
  const page = await browserPage(t);
  await login(page,url,admin);
  const tree = page.getByRole("navigation",{name:"Файлы"});
  await tree.getByText("a",{exact:true}).click();
  await page.getByText("old").waitFor();
  const dataTransfer = await page.evaluateHandle(()=>{
    const dt = new DataTransfer();
    dt.items.add(new File(["new"],"a"));
    dt.items.add(new File(["second"],"b"));
    return dt;
  });
  page.once("dialog",d=>d.accept());
  await tree.dispatchEvent("drop",{dataTransfer});
  await page.getByText("new",{exact:true}).waitFor();
  await tree.getByText("b",{exact:true}).waitFor();
  assert.equal(await (await api("files?workspace=default&path=b")).text(),"second");
});

test("same bytes as plain text then Markdown, historical preview and rollback to empty", async t => {
  const {start,api,url,admin} = await sdkServer(t);
  await (await start()).run(`
    sdk.write("default","a.md","# Title"); sdk.commit("Initial");
    sdk.writeBase64("default","a.md","IyBUaXRsZQ==","text/plain"); sdk.commit("Plain")
  `);
  const preview = "preview?workspace=default&path=a.md";
  assert.equal((await api(preview)).status,415);
  assert.match((await (await api(preview+"&rev=1")).json()).html,/<h1>Title<\/h1>/);
  await api("rollback","POST",{targetRev:1,expectedHead:2});
  assert.equal((await api(preview)).status,200);
  assert.equal((await api(preview+"&rev=2")).status,415);
  const page = await browserPage(t);
  await login(page,url,admin);
  await page.getByRole("button",{name:"История"}).click();
  await page.getByRole("button",{name:/Пустой снимок/}).click();
  page.once("dialog", dialog=>dialog.accept());
  await page.getByRole("button",{name:"Откатить всё"}).click();
  await page.getByText("Пока нет файлов").waitFor();
  assert.equal((await api(preview)).status,404);
});
