import assert from "node:assert/strict";
import { test } from "node:test";
import { sdkServer } from "../sdk-harness.ts";
import { browserPage } from "./browser.ts";

test("public page shows only escaped text, alt and explicit HTTPS destinations",async t=>{
  const {start,url,api} = await sdkServer(t);
  const title = 'Shared </title><script>window.pwned=1</script>';
  const content = [
    "# <img onerror=alert(1)> Report",
    "![diagram](../secret.png) ![remote](https://external.invalid/pixel)",
    "![[caption](../hidden.md)](picture.png)",
    "[private](../private/a.md) [relative](/api/files) [scheme](//example.com)",
    "[bad](javascript:alert(1)) [data](data:text/html,test) [http](http://example.org)",
    "[good](https://example.org/docs?hello=world&n=2)",
    '<iframe src="about:blank"></iframe>',
    "~~~html\n<script>window.pwned=1</script>\n~~~",
  ].join("\n\n");
  const link = await (await start()).run(`
    sdk.write("default","secret.png","attachment");
    sdk.write("default","files/a.md",${JSON.stringify(content)});
    sdk.commit("files");
    return sdk.publish("default","files/a.md",${JSON.stringify(title)});
  `);
  const page = await browserPage(t);
  const requests: string[] = [];
  page.on("request",r=>requests.push(r.url()));
  const response = await page.goto(url+link.url);
  assert.equal(response!.status(),200);
  assert.match(response!.headers()["content-security-policy"]!,/default-src 'none'/);
  assert.equal(await page.title(),title);
  assert.equal(await page.locator("article h1").textContent(),"<img onerror=alert(1)> Report");
  assert.match(await page.locator("article").innerText(),/diagram remote/);
  assert.doesNotMatch(await page.content(),/hidden\.md|secret\.png|private\/a\.md|external\.invalid|javascript:|data:text|\/api\/files/);
  assert.equal(await page.locator("script,img,[onerror],iframe").count(),0);
  assert.equal(await page.locator("a").count(),1);
  assert.equal(await page.locator("a").getAttribute("href"),"https://example.org/docs?hello=world&n=2");
  assert.deepEqual(requests,[url+link.url]);
  const original = await page.locator("article").innerText();
  assert.match(original,/caption/);
  const admin = await start();
  for (const change of [
    'sdk.write("default","files/a.md","Changed");sdk.commit("change")',
    'sdk.delete("default","files/a.md");sdk.commit("remove")',
    'sdk.rollback(2)',
  ]) {
    await admin.run(change);
    assert.equal((await page.reload())!.status(),200);
    assert.equal(await page.locator("article").innerText(),original);
  }
  assert.equal((await api("publications?slug="+link.slug,"DELETE")).status,200);
  assert.equal((await page.reload())!.status(),404);
  assert.equal((await fetch(url+"/api/files?workspace=default&path=secret.png")).status,401);
});
