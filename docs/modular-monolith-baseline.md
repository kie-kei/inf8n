# Исходное поведение перед переносом (#22)

Снимок `3ed61fb2e6d791d5e0da55b600f16c2dd90c02eb`, без изменений отслеживаемых файлов. Darwin arm64, Node 24.21.0, npm 11.19.0, TypeScript 5.9.3, esbuild 0.28.2, Playwright 1.66.1, Docker 28.4.0 (сервер 29.5.2), Compose 5.1.4. Зависимости установлены, Chromium доступен. Выполнять из корня последовательно.

| Команда | Первый запуск |
| --- | --- |
| `npm run typecheck` | код 0 |
| `npm run build` | код 0, dist/browser.js 310.4 kb |
| `npm test` | 99 прошли, 1 пропущен, 0 сбоев |
| `npm run test:manual` | 1 прошёл, 447 из 500 токенов |
| `npm run test:browser` | 17 прошли, 1 сбой, код 1 |
| `npm run test:deploy` | 1 прошёл, включая пересоздание и восстановление |

**Не считать первый прогон полностью успешным.** В `test/browser/ui.test.ts:433` тест «scroll and caret survive save; deleted draft stays copyable without recreating the file» ожидал координату Y 683 после сохранения, получил 678. Повтор всего `npm run test:browser` без правок: 18/18. Причина не установлена. При повторении сверять место и характер сбоя, не ослаблять проверку и не списывать новые расхождения на нестабильность.

В `test/runtime.test.ts:243` проверка «Linux refuses run when dataDir is not private» пропущена по условию платформы. Для неё нужен запуск основного набора на Linux; успешный deploy её не заменяет.

## Что уже проверяется

Проверка по сценариям, не процент покрытия строк. В каталоге test/:

- runtime, mcp, conformance — запуск процессов через CLI, сессии, лимиты, отмена, ошибки и работа после них, MCP-клиент, параллельные запросы.
- access, files, history, recovery — права и отзыв токенов, конфликты версий, точные байты, снимки, откат, повторное открытие и восстановление.
- sdk, navigation, conformance — несохранённые изменения, поиск, права, порядок выдачи, пагинация и работа HTTP во время поиска.
- publishing, browser/public, browser/ui — привязка публикации к версии, отзыв, рендеринг, работа редактора. deploy/docker — Compose, TLS, изоляция и восстановление из архива.

## Сравнение независимых копий для #31

Обычные тесты не сравнивают две версии приложения на одном исходном наборе данных. Ниже дополнительная проверка через CLI, REST, Code Mode и публичную ссылку. На исходном коммите пройдена контрольная сверка исходной версии с самой собой. После переноса запустить из корня новой версии с теми же установленными зависимостями и доступным исходным коммитом. Нужны bash, git и tar. Используется только временное тестовое хранилище, без пользовательских данных. Сначала исходная версия записывает документ и публикацию, затем сервер останавливается и каталог целиком копируется дважды.

Сравниваем HTML, результат SDK, историю, поиск и ошибку публикации несуществующей ревизии. Адрес сервера и ID новой сессии не сравниваем. Это выборочная проверка совместимости чтения, не замена набора тестов записи, прав и восстановления. При расхождении остановить этап.

```bash
set -eu
base=$(mktemp -d)
trap 'rm -rf "$base"' EXIT
git archive 3ed61fb2e6d791d5e0da55b600f16c2dd90c02eb src test/harness.ts package.json | tar -xf - -C "$base"
ln -s "$PWD/node_modules" "$base/node_modules"
BASE="$base" node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { cpSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import * as candidate from './test/harness.ts';
const base = process.env.BASE;
const original = await import(pathToFileURL(base + '/test/harness.ts'));
const seed = base + '/seed';
const {adminToken} = original.initWithAgent(seed);
async function withServer(harness, dir, fn) {
  const server = await harness.serve({after(){}}, dir);
  try {
    async function request(route, data, status = 200) {
      const response = await fetch(server.url + '/api/' + route, {
        method: data ? 'POST' : 'GET',
        headers: {authorization: 'Bearer ' + adminToken, 'content-type': 'application/json'},
        body: JSON.stringify(data)
      });
      assert.equal(response.status, status, route);
      return response.json();
    }
    return await fn(request, server.url);
  } finally { await server.stop(); }
}
const doc = {workspace:'default', path:'note.md'};
const link = await withServer(original, seed, async api => {
  const {session_id} = await api('start', {});
  await api('run', {session_id, code:'sdk.write("default","note.md","# Baseline");sdk.commit("seed")'});
  return api('publish', {...doc, rev:1, title:'Reference'}, 201);
});
async function observe(harness, dir) {
  cpSync(seed, dir, {recursive:true});
  return withServer(harness, dir, async (api, url) => {
    const page = await fetch(url + link.url);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /<h1>Baseline<\/h1>/);
    const {session_id, base_rev} = await api('start', {});
    assert.equal(base_rev, 1);
    const read = await api('run', {session_id, code:'return sdk.read("default","note.md")'});
    const history = await api('history');
    assert.equal(read.result, '# Baseline');
    assert.equal(history.headRev, 1);
    const hits = await api('search?q=Baseline');
    assert.match(JSON.stringify(hits), /note\.md/);
    const error = await api('publish', {...doc, rev:20}, 404);
    return {html, read:read.result, history, hits, error};
  });
}
assert.deepEqual(await observe(candidate, base+'/b'), await observe(original, base+'/a'));
console.log('OK: independent storage copies');
JS
```
