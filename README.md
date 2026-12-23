# inf8n

Личный сервер знаний для нескольких агентов. Клиентский CLI: `start` и `run` для Code Mode, `push` и `pull` для передачи файлов. Локальные `init`, `serve` и `token` управляют сервером и доступом. Workspaces, правила путей, дерево, история и откат доступны через HTTP API.

Code Mode поддерживает чтение, редактирование и атомарные коммиты через SDK.

## Локальный запуск

Нужен Node.js 24. TypeScript выполняется самим Node без сборки. Установите зависимости из lock-файла (`npm ci`), в том числе QuickJS/WASM. Для `run` см. требования к изоляции ниже.

```sh
node src/cli.ts init --data-dir ./data
```

Команда один раз выводит JSON с именем первого workspace (`default`), `adminToken` и `agentToken`. Сохраните оба секрета в менеджере паролей. Не передавайте админский токен агенту. Не направляйте вывод в общие логи. Повторный запуск в той же базе завершается ошибкой и не перевыпускает токены.

```sh
node src/cli.ts serve --data-dir ./data --port 8787
```

Сервер слушает только `127.0.0.1`. По умолчанию порт 8787; при `--port 0` ОС выбирает свободный. Первая строка stdout — JSON с фактическим `url`. Остановить: Ctrl+C. Для повторного запуска нужен только `serve` с тем же каталогом.

Во втором терминале (Bash, введите агентский токен по запросу):

```bash
curl -fsS http://127.0.0.1:8787/health
read -rsp 'Agent token: ' INF8N_TOKEN; echo
printf 'Authorization: Bearer %s\n' "$INF8N_TOKEN" | curl -fsS -H @- http://127.0.0.1:8787/api/workspaces
unset INF8N_TOKEN
```

Без действительного Bearer список возвращает 401. Начальный агент имеет `rw` в `default`, без права публикации. Администратор имеет глобальный доступ.

## Веб-интерфейс

Откройте `http://127.0.0.1:8787/` и введите токен. Он передаётся только в заголовке Bearer, не записывается в URL, cookies или хранилища браузера. Выход или перезагрузка завершают сеанс вкладки. Интерфейс работает без сборщика, CDN и сторонних запросов.

Выберите пространство и файл в дереве. Поиск по тексту выполняется по Enter, для возврата к дереву очистите строку. Локальные PNG, JPEG, GIF и WebP подгружаются с авторизацией в том же пространстве; SVG и внешний контент не встраиваются. `GET /api/me` возвращает ID и роль, `GET /api/preview?workspace=default&path=a.md&rev=1` — JSON с безопасным полем `html` только для Markdown. Без rev используется текущая версия.

У администратора доступны «Изменить» для текста и Markdown (в том числе protected) и «История» для просмотра изменений и отката. Редактор передаёт версию открытого файла, откат — HEAD просмотренной истории. При конфликте сначала скопируйте черновик, затем заново откройте документ. Проверяйте область отката в подтверждении: текущее пространство или все сразу.

## Рабочие пространства и доступ

Локальные команды `token` работают с `--data-dir` на машине сервера, даже когда сервер остановлен. Нужен **админский** `INF8N_TOKEN`. Команды клиента используют токен с правами на конкретные workspaces.

Пример (Bash, сервер на порту 8787):

```bash
read -rsp 'Admin token: ' INF8N_TOKEN; echo
export INF8N_TOKEN
# Создать отдельный workspace через REST
printf 'Authorization: Bearer %s\n' "$INF8N_TOKEN" | curl -fsS -H @- \
  --json '{"name":"study"}' http://127.0.0.1:8787/api/workspaces

# Создать токен с записью в study и чтением default
node src/cli.ts token create --data-dir ./data --role agent \
  --grants '[{"workspace":"study","access":"rw"},{"workspace":"default","access":"ro"}]'
node src/cli.ts token list --data-dir ./data
# Подставьте ID токена, который надо отозвать:
# node src/cli.ts token revoke ID --data-dir ./data
unset INF8N_TOKEN
```

Ответ при выпуске — `{id, token}`. Секрет показывается только один раз. Для изменения полномочий выпустите новый токен и отзовите прежний. Отзыв запрещает новые запросы и фиксацию даже уже начатой загрузки, но не удаляет файлы. Нельзя отозвать последнего действующего администратора (409 LAST_ADMIN).

- `admin` имеет глобальный доступ, в том числе к новым workspaces, и не принимает индивидуальные гранты.
- `agent` получает `rw`, `ro` или `none`. Право `"publish":true` задаётся отдельно и допустимо только при `rw`.
- `reader` принимает только `ro` и `none`. Неуказанный workspace недоступен. `none` равнозначно отсутствию гранта. Закрытые workspaces не видны в списке и отвечают 404 при обращении; запись с `ro` даёт 403.

### REST: управление

Нужны Bearer и для записей JSON (до 64 КиБ). Все операции, кроме списка доступных workspaces, требуют admin.

| Метод | URL | Данные |
|---|---|---|
| GET | `/api/workspaces?limit=100&offset=0` | `workspaces` в порядке имени после фильтрации прав. При явной пагинации или неполной выдаче — `truncated`, `nextOffset`. Лимит 1–500 |
| POST | `/api/workspaces` | `{"name":"study"}`. Имя — один сегмент в NFC, без пробелов по краям |
| POST | `/api/tokens` | `{"role":"reader","grants":[{"workspace":"study","access":"ro"}]}` |
| GET | `/api/tokens` | Активные токены с ID, ролями и разрешениями, без секретов и хэшей |
| DELETE | `/api/tokens?id=ID` | Отозвать токен по числовому ID |
| GET, PUT | `/api/rules?workspace=study` | Получить или целиком заменить набор правил для одного workspace |

Пример тела PUT:

```json
{
  "rules": [
    { "path": "sources", "scope": "subtree", "mode": "append-only" },
    { "path": "sources/private", "scope": "subtree", "mode": "protected" },
    { "path": "rules.md", "scope": "exact", "mode": "protected" }
  ]
}
```

`exact` действует на один путь, `subtree` — на сам путь и потомков по сегментам (не на `sources-old`). Для не-admin `protected` запрещает любые изменения, `append-only` позволяет только создавать новые файлы, включая бинарные. При пересечении побеждает `protected`. Правила не дают дополнительных прав и не запрещают чтение. Неверный набор отклоняется целиком; `{"rules":[]}` снимает все правила данного workspace.

## MCP

Streamable HTTP: `POST /mcp`, ревизия `2025-11-25`, только JSON без SSE. Инструменты: `inf8n_start` (пустой объект) и `inf8n_run` (`session_id`, `code`). ID из результата start принадлежит токену, не транспорту: сессию можно продолжить через REST или CLI. Ошибка выполнения инструмента приходит как `isError: true`, недействительный токен — HTTP 401.

Укажите в клиенте URL `http://127.0.0.1:8787/mcp` и заголовок `Authorization: Bearer …` из менеджера секретов или окружения. Если клиент отправляет Origin, по умолчанию принимается только `http://127.0.0.1:PORT` сервера. Для прокси задайте на сервере `INF8N_ORIGIN` равным точному origin, например `https://notes.example.org`, без завершающего слеша.

Пример из корня проекта после npm ci (официальный SDK нужен только для тестов/примера). Сначала задайте `INF8N_URL` и `INF8N_TOKEN` через окружение, как в примере CLI ниже; не записывайте секрет в репозиторий.

```js
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
const client = new Client({ name: "local-agent", version: "1" });
await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", process.env.INF8N_URL), {
  requestInit: { headers: { Authorization: "Bearer " + process.env.INF8N_TOKEN } }
}));
console.log(await client.callTool({ name: "inf8n_start", arguments: {} }));
await client.close();
```

## Code Mode

`start` создаёт сессию в памяти сервера. Сохраните её `session_id` и передавайте с тем же токеном в `run`. Пример (Bash, сервер на порту 8787):

```bash
export INF8N_URL=http://127.0.0.1:8787
read -rsp 'Agent token: ' INF8N_TOKEN; echo
export INF8N_TOKEN
node src/cli.ts start
# Подставьте session_id из ответа:
session='...'
node src/cli.ts run "$session" 'return sdk.help("workspaces")'
node src/cli.ts run "$session" - <<'JS'
const page = sdk.workspaces({ limit: 10, offset: 0 });
console.log("more:", page.truncated);
return page.items.map(w => w.name);
JS
unset INF8N_TOKEN
```

- `POST /api/start` — `session_id`, `base_rev` (HEAD при старте), `manual`, превью `workspaces` и `tree`, `truncated`. Превью до 16 КиБ, не считайте его первой страницей. Для обхода вызовите `sdk.workspaces()` с offset 0 и переходите по `nextOffset` до null.
- `POST /api/run` — JSON `{"session_id":"…","code":"return await sdk.help()"}`. Код — тело async-функции, методы SDK синхронные. Ответ: `{result, stdout}`, без return результат null. Каждый вызов получает новые глобальные переменные. `console.log/warn/error` пишут в stdout. Ошибки не возвращают частичный вывод.
- Сессия привязана к ID токена. По умолчанию до 256 сессий (`INF8N_MAX_SESSIONS`), срок бездействия 24 часа. При переполнении — `SESSION_LIMIT`, после рестарта или истечения срока — `SESSION_EXPIRED`. Одновременно один запуск на сессию (`SESSION_BUSY`), два на сервер (`SERVER_BUSY`).
- Бюджеты: 10 с с запуском процесса, RPC и Promise; 128 КиБ UTF-8 исходника; 8 МиБ на сообщение RPC; 1 МиБ JSON результата вместе с stdout. Ошибки: `TIMEOUT`, `SOURCE_LIMIT`, `RPC_LIMIT`, `OUTPUT_LIMIT`, `MEMORY_LIMIT`, `SCRIPT_ERROR`.

### Транзакционный SDK

```js
const note = sdk.read("default", "note.md");
sdk.write("default", "copy.md", note);
sdk.append("default", "copy.md", "\nДополнение");
return sdk.commit("Создать копию");
```

- `read(ws,path)` возвращает текст. Для произвольных байтов — `readBase64(ws,path)` и `writeBase64(ws,path,base64,mime?)`. `delete(ws,path)` удаляет файл. `append` требует существующий текст, сохраняет его тип и не работает в append-only.
- Сессия видит снимок при старте и свои правки. Успешный run сохраняет их в памяти, не публикуя другим сессиям. Общий бюджет `INF8N_MAX_STAGING_BYTES` — 32 МиБ по умолчанию, включая имена и резерв 128 байт на путь. Превышение — STAGING_LIMIT, без вытеснения.
- `status(opts?)`, `diff(opts?)` — сводка; `diff(ws,path,opts?)` — изменённые строки по номеру (before/after) или только метаданные для бинарных файлов. Списки поддерживают limit/offset. `discard()` очищает staging, `refresh()` обновляет снимок при пустом staging.
- `commit(message)` атомарно фиксирует изменения во всех затронутых пространствах. Чужие изменения других путей сохраняются. Ошибка run отменяет его правки до последнего успешного commit либо начала запуска. Исключение — OCC_CONFLICT на commit: сохраняется весь diff. Проверьте `status({conflictsOnly:true})`, заберите diff, затем discard, refresh и повторно внесите нужные изменения. После потери ответа проверьте историю, не повторяйте commit автоматически.

### Навигация и поиск

- `sdk.tree(ws,prefix?,depth?,opts?)` и `sdk.ls(...)` показывают файлы по пути. Префикс — каталог без завершающего слеша. Глубина от него: 1 — только непосредственные файлы. По умолчанию tree без ограничения, ls — глубина 1. Чтобы пропустить аргумент, передайте null.
- `sdk.search("проект* план", {workspace:"default",prefix:"docs",limit:20,offset:0})` ищет текст и Markdown в снимке с собственными правками. Слова объединяются через AND, `*` на конце слова включает совпадения по началу. Результат содержит workspace, path, snippet и score. Выше — больше совпадений; при равенстве — по workspace и пути. Статистика чужих документов не участвует в рейтинге.
- `GET /api/search?q=plan*&workspace=default&prefix=docs&limit=20&offset=0` — такой же поиск по текущей версии; кроме q всё необязательно. REST возвращает `results`, SDK — `items`, оба с `truncated` и `nextOffset`. FTS5 обновляется в транзакции ревизии. Для старого снимка и staging поиск подменяет только изменённые пути.
- `sdk.readLines(ws,path,start,end)` читает строки текста с 1 включительно, до конца файла, если end больше. `sdk.outline(ws,path)` возвращает Markdown-заголовки с решётками или однострочные с подчёркиванием Setext (вне блоков кода), уровень, строку, ID и размер секции в байтах. `sdk.readSection(ws,path,id)` возвращает заголовок и текст с вложенными секциями. ID — номер строки, после правки обновите outline.
- Справка: `sdk.help()`, `sdk.help("outline")`, `sdk.help("search")` и другие темы из мануала.

### Изоляция

Каждый скрипт выполняется в QuickJS/WASM в новом процессе Node. Линейная память WASM ограничена 32 МиБ вместе с движком и стеком. Это не предел RSS процесса. Скрипту недоступны импорты, сеть, файловая система, окружение и API Node; SDK принимает только разрешённые вызовы. Сервер обрабатывает запросы SDK в отдельном доверенном потоке с проверкой токена, не блокируя HTTP. Он принудительно завершает процесс по таймауту или при отключении клиента.

На Linux текущий вариант рассчитан на стандартный Docker: сервер стартует как root **внутри контейнера**, runner — UID/GID 65534 с пустым окружением и без дополнительных групп. Используйте отдельный каталог данных, принадлежащий root, с правами 0700 (например, подкаталог тома, созданный через init). Код и node_modules должны быть доступны на чтение runner, секреты там не храните. Не запускайте сервер через sudo на хосте. Если изоляция недоступна, `run` возвращает `RUNNER_UNAVAILABLE`, без запасного запуска в Node. На macOS для локальной разработки используется системный sandbox-exec с запретом доступа к dataDir.

В v1 сетевой запрет относится к гостю и SDK, не к системным вызовам процесса при компрометации движка. Отдельной cgroup для каждого запуска нет; при исчерпании общей памяти контейнера возможна остановка сервера и потеря сессий. Пока не публикуйте сервер в интернете.

## Файлы

CLI использует `INF8N_URL` и `INF8N_TOKEN` (или `--url` и `--token`). Пример для Bash, сервер уже запущен:

```bash
export INF8N_URL=http://127.0.0.1:8787
read -rsp 'Agent token: ' INF8N_TOKEN; echo
export INF8N_TOKEN
node src/cli.ts push default README.md docs/start.md
node src/cli.ts pull default docs/start.md ./download.md
# Если текущая версия пути 1:
node src/cli.ts push default download.md docs/start.md --if-version 1 --mime text/markdown
unset INF8N_TOKEN
```

- `push WS LOCAL PATH` без версии создаёт только новый путь. Для замены используйте версию из ответа `push`, `pull` или HTTP API. Если она устарела, сервер вернёт 409 без изменений. Для условного создания укажите 0, если путь никогда не существовал, или номер последнего удаления для повторного создания. `pull WS PATH LOCAL` не перезаписывает существующий локальный файл.
- Пути в workspace относительные, с разделителем `/`, в Unicode NFC. Регистр значим. Пустые сегменты, `.`, `..`, управляющие символы, обратный слеш и пересечение файла с каталогом запрещены.
- Без явного MIME корректный UTF-8 без NUL — текст, расширения .md/.markdown означают Markdown. Остальное — бинарные данные. Явный `text/markdown`, другой `text/*` или `application/json` требуют текста; прочие типы сохраняются как бинарные.
- Сервер хранит SQLite и содержимое по SHA-256 в одном каталоге данных. При первом запуске serve обновляет схему существующей базы. Для резервной копии остановите сервер и скопируйте весь каталог, не только SQLite.

### HTTP API

Передавайте `Authorization: Bearer …`, кодируйте параметры запроса как UTF-8. Для файлов тело запроса и ответа GET — исходные байты, не Base64.

| Метод | URL | Результат |
|---|---|---|
| PUT | `/api/files?workspace=WS&path=PATH[&ifVersion=N]` | 201 создание или 200 замена; JSON с path, version, type, size. Опциональный Content-Type задаёт MIME |
| GET | `/api/files?workspace=WS&path=PATH[&rev=N]` | Байты, Content-Length, X-File-Version, X-File-Type. По умолчанию текущее состояние |
| DELETE | `/api/files?workspace=WS&path=PATH&ifVersion=N` | JSON с path, version и deleted: true |
| GET | `/api/tree?workspace=WS` | files, truncated, nextOffset; параметры prefix, depth, limit (1–500, по умолчанию 100), offset (с 0) |

Дерево возвращает файлы по пути. Для продолжения подставьте nextOffset в offset до null; при изменении дерева начните обход заново. Глубина считается от каталога prefix (без завершающего слеша). Каждая успешная запись или удаление получает одну глобальную ревизию. Версия пути — номер последней изменившей его ревизии.

## История и откат

### В Code Mode

- `sdk.history({limit,offset})` возвращает заголовки видимых ревизий от новых к старым, `sdk.history({rev,limit,offset})` — изменения в выбранной ревизии. Записи в `items`, пагинация через `nextOffset`. Доступ определяется текущим токеном.
- `sdk.readAt(ws,path,rev)` читает сохранённое состояние пути: строка для текста, `{type:"binary",base64,version,size}` для бинарных файлов. Явное чтение прошлого и история не учитывают staging и могут видеть ревизии новее base_rev.
- Администратор может вызвать `sdk.rollback(12,{workspace:"default"})` при пустом staging. Без второго аргумента откат затронет **все** пространства. Вместо ручной передачи expectedHead проверяется base_rev. Если HEAD изменился, сначала просмотрите историю, затем при необходимости обновите снимок. Успех создаёт новую ревизию и обновляет base_rev даже при последующей ошибке скрипта.
- После перезапуска откройте новую сессию через start. Данные подтверждённых commit и rollback сохраняются; незакоммиченные правки старой сессии потеряны. Сверьте историю перед повтором записи.

### REST

- `GET /api/history?limit=100&offset=0` — `revisions` от новых к старым (`rev`, `createdAt` в UTC). Администратор также получает глобальный `headRev` (0 для пустой базы), а в каждой записи — `parentRev`, `tokenId`, `authorRole`, `message` и `summary` (число созданных, изменённых и удалённых файлов). Секреты токенов не возвращаются.
- `GET /api/revisions/12?limit=100&offset=0` — запись ревизии и список `changes` по workspace и пути. Для каждого изменения: `workspace`, `path`, `kind` (created, modified или deleted), `type`, `size` (последние два — null при удалении).
- Оба списка сначала учитывают текущие права, затем пагинацию (`limit` от 1 до 500, `truncated`, `nextOffset`). Ревизии без доступных изменений скрыты, их детали возвращают 404.
- `GET /api/files?workspace=default&path=a.md&rev=12` — состояние файла на ревизию 12, даже если его меняли раньше. Заголовок `X-File-Version` — версия самого пути. Несуществующий или удалённый на тот момент файл — 404. Параметр `rev` допустим только при чтении.

**Откат (только admin).** Посмотрите историю и передайте полученный `headRev` как `expectedHead` в JSON-теле `POST /api/rollback`, без параметров в URL. Например, чтобы при HEAD 17 восстановить `default` на ревизию 12:

```json
{"targetRev":12,"expectedHead":17,"workspace":"default"}
```

Без поля `workspace` восстанавливаются **все** пространства. Ревизия 0 — пустой снимок. Сервер одной транзакцией создаёт новую ревизию только для изменившихся путей и отвечает 201 с `{rev, changed}`. История, права и правила сохраняются. Неизвестная ревизия или workspace — 404. Если HEAD успел измениться даже в другом workspace, сервер вернёт 409 OCC_CONFLICT: снова посмотрите историю перед повтором. При совпадении состояний — 409 NO_CHANGES без новой ревизии.

## Публичные ссылки

```js
return sdk.publish("default", "notes/report.md", "Отчёт")
```

Возвращает `{slug, url, rev}`, где `url` — относительный путь `/p/…` на том же сервере. Заголовок необязателен (по умолчанию inf8n, до 512 символов UTF-16). Ссылка даёт доступ **любому, у кого она есть**, поэтому не публикуйте секреты и не записывайте URL в общие логи. Не требуется токен. HTML в документе экранируется, активны только ссылки HTTPS, вложения заменяются alt-текстом. Ответы — no-store.

Только admin или agent с `rw` и отдельным `publish: true` в этом пространстве. SDK выбирает сохранённый Markdown в снимке `base_rev` и отклоняет изменения этого пути в staging (`PATH_STAGED`). Публикация немедленная, не создаёт ревизию, не фиксирует другие правки. Ошибка после неё, отзыв токена, правка, удаление оригинала и rollback не отменяют ссылку. Повторный вызов создаст другую ссылку: если ответ потерян, сначала проверьте список у администратора.

- `POST /api/publish` с JSON `{"workspace":"default","path":"notes/report.md","rev":12,"title":"Отчёт"}` — явная ревизия обязательна, ответ 201 как в SDK. Тип определяется по выбранному снимку, не по расширению (`415 NOT_MARKDOWN`).
- `GET /api/publications?limit=100&offset=0` — admin: `publications` с полями `slug, workspace, path, rev, title, createdAt, tokenId`, новые первыми; продолжение по `nextOffset`.
- `DELETE /api/publications?slug=…` — admin: отозвать ровно одну ссылку; она исчезнет из списка и будет возвращать 404, как неизвестная.

## Проверки

```sh
npm ci
npm run typecheck
npm test
npx playwright install --only-shell chromium
npm run test:browser
```

На Linux набор API и CLI (без браузера) запускайте в стандартном контейнере с Node 24 (после npm ci, для этих зависимостей не нужна нативная сборка):

```sh
docker run --rm --memory=768m -w /app \
  -v "$PWD/src:/app/src:ro" -v "$PWD/test:/app/test:ro" \
  -v "$PWD/node_modules:/app/node_modules:ro" -v "$PWD/package.json:/app/package.json:ro" \
  node:24-bookworm-slim npm test
```

Тесты запускают CLI и реальный HTTP-сервер в отдельных процессах с временными каталогами. [Спецификация](.scratch/personal-os-server/spec.md) · [Тикеты](.scratch/personal-os-server/issues/)
