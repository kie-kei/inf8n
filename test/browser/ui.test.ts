import assert from "node:assert/strict";
import { test } from "node:test";
import { sdkServer } from "../sdk-harness.ts";
import { browserPage, login } from "./browser.ts";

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
  await page.getByRole("button",{name:"a.txt"}).click();
  await page.getByText("home text",{exact:true}).waitFor();
  await page.getByRole("combobox",{name:"Пространство"}).selectOption("work");
  await page.getByText("notes",{exact:true}).waitFor();
  await page.getByRole("button",{name:"doc.txt"}).click();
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

test("safe Markdown uses authorized local images and never loads external resources", async t => {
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
    if (r.url().startsWith("http") && !r.url().startsWith(url+"/")) network.push(r.url());
    if (r.url().includes("path=img.png")) authorized = r.headers().authorization === "Bearer "+agent;
  });
  await login(page,url,agent);
  await page.getByRole("button",{name:"doc.md"}).click();
  await page.getByRole("heading",{name:"Notes"}).waitFor();
  await page.getByAltText("dot").evaluate(img=>(img as HTMLImageElement).decode());
  assert.equal(authorized,true);
  assert.equal(await page.locator("article strong").innerText(),"bold");
  assert.equal(await page.locator("article a").count(),1);
  assert.equal(await page.locator("article a").getAttribute("href"),"https://example.org/");
  assert.deepEqual(network,[]);
  assert.equal(await page.locator("[onerror],article script,article iframe").count(),0);
  assert.match(await page.locator("article").innerText(),/onerror/);
  assert.equal(await page.getByRole("button",{name:"Изменить"}).count(),0);
  await page.getByRole("button",{name:"img.png"}).click();
  await page.getByAltText("img.png").evaluate(img=>(img as HTMLImageElement).decode());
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
    await page.getByRole("button",{name:"Изменить"}).click();
    assert.equal(await page.getByLabel("Текст документа").inputValue(),"# Orange");
    await page.getByLabel("Текст документа").fill(page === a ? "# Green" : "# Draft");
  }
  await a.getByRole("button",{name:"Сохранить"}).click();
  await a.getByRole("heading",{name:"Green"}).waitFor();
  await a.getByText("Ничего не найдено").waitFor();
  await b.getByRole("button",{name:"Сохранить"}).click();
  assert.match(await b.getByRole("alert").innerText(),/конфликт/i);
  assert.equal(await b.getByLabel("Текст документа").inputValue(),"# Draft");
  assert.equal(await (await api("files?workspace=default&path=a.md")).text(),"# Green");
});

test("history details, stale HEAD rejection and confirmed workspace rollback refresh search", async t => {
  const {start,url,admin,agent,api} = await sdkServer(t);
  const a = await start();
  await a.run('sdk.write("default","a.md","# Orange"); sdk.commit("First"); sdk.write("default","a.md","# Green"); sdk.commit("Second")');
  const page = await browserPage(t);
  await login(page,url,agent);
  await page.getByRole("button",{name:"a.md"}).click();
  await page.getByRole("heading",{name:"Green"}).waitFor();
  assert.equal(await page.getByRole("button",{name:/История|Изменить|Откатить/}).count(),0);
  assert.equal((await api("rollback","POST",{targetRev:1,expectedHead:2},agent)).status,403);
  await login(page,url,admin);
  await page.getByRole("searchbox").fill("Orange");
  await page.getByRole("searchbox").press("Enter");
  await page.getByText("Ничего не найдено").waitFor();
  async function history() {
    await page.getByRole("button",{name:"История"}).click();
    await page.getByRole("button",{name:/First/}).click();
    await page.getByText("default/a.md",{exact:true}).waitFor();
  }
  page.on("dialog", async dialog=>{await dialog.accept();});
  await history();
  await a.run('sdk.write("default","next","Later"); sdk.commit("Third")');
  await page.getByRole("button",{name:"Откатить default"}).click();
  assert.match(await page.getByRole("alert").innerText(),/конфликт/i);
  await history();
  await page.getByRole("button",{name:"Откатить default"}).click();
  await page.getByRole("button",{name:/a\.md.*Orange/i}).click();
  await page.getByRole("heading",{name:"Orange"}).waitFor();
  assert.equal((await api("files?workspace=default&path=next")).status,404);
  assert.equal((await (await api("history")).json()).headRev,4);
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
