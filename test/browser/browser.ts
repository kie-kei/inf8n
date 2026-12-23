import type { TestContext } from "node:test";
import { chromium, type Page } from "playwright";

export async function browserPage(t: TestContext) {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await (await browser.newContext()).newPage();
  page.context().setDefaultTimeout(4500);
  return page;
}

export async function login(page: Page, url: string, token: string) {
  await page.goto(url);
  await page.getByLabel("Токен доступа").fill(token);
  await page.getByRole("button",{name:"Войти"}).click();
  await page.getByRole("combobox",{name:"Пространство"}).waitFor();
}
