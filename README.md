# inf8n

Личный сервер знаний для нескольких агентов. Сейчас CLI передаёт файлы через `push` и `pull`, а локальные `init`, `serve` и `token` управляют сервером и доступом. Workspaces, правила путей, дерево, история и откат доступны через HTTP API.

В планах — Code Mode (`start` и `run`) для работы с данными на сервере. Навигация, поиск, история, откат и публикация будут доступны через SDK внутри `run`, без отдельных CLI-команд. Code Mode, MCP и удалённый деплой пока не реализованы.

## Локальный запуск

Нужен Node.js 24 (проверено на 24.21.0). TypeScript выполняется самим Node, без сборки и внешних зависимостей времени исполнения.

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

## Рабочие пространства и доступ

Локальные команды `token` работают с `--data-dir` на машине сервера, даже когда сервер остановлен. Нужен **админский** `INF8N_TOKEN`. Команды клиента `push` и `pull` используют токен с правами на конкретный workspace.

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
- `agent` получает `rw`, `ro` или `none`. Право `"publish":true` задаётся отдельно и допустимо только при `rw`. Сами публикации пока не реализованы.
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

- `GET /api/history?limit=100&offset=0` — `revisions` от новых к старым (`rev`, `createdAt` в UTC). Администратор также получает глобальный `headRev` (0 для пустой базы), а в каждой записи — `parentRev`, `tokenId`, `authorRole`, `message` и `summary` (число созданных, изменённых и удалённых файлов). Секреты токенов не возвращаются.
- `GET /api/revisions/12?limit=100&offset=0` — запись ревизии и список `changes` по workspace и пути. Для каждого изменения: `workspace`, `path`, `kind` (created, modified или deleted), `type`, `size` (последние два — null при удалении).
- Оба списка сначала учитывают текущие права, затем пагинацию (`limit` от 1 до 500, `truncated`, `nextOffset`). Ревизии без доступных изменений скрыты, их детали возвращают 404.
- `GET /api/files?workspace=default&path=a.md&rev=12` — состояние файла на ревизию 12, даже если его меняли раньше. Заголовок `X-File-Version` — версия самого пути. Несуществующий или удалённый на тот момент файл — 404. Параметр `rev` допустим только при чтении.

**Откат (только admin).** Посмотрите историю и передайте полученный `headRev` как `expectedHead` в JSON-теле `POST /api/rollback`, без параметров в URL. Например, чтобы при HEAD 17 восстановить `default` на ревизию 12:

```json
{"targetRev":12,"expectedHead":17,"workspace":"default"}
```

Без поля `workspace` восстанавливаются **все** пространства. Ревизия 0 — пустой снимок. Сервер одной транзакцией создаёт новую ревизию только для изменившихся путей и отвечает 201 с `{rev, changed}`. История, права и правила сохраняются. Неизвестная ревизия или workspace — 404. Если HEAD успел измениться даже в другом workspace, сервер вернёт 409 OCC_CONFLICT: снова посмотрите историю перед повтором. При совпадении состояний — 409 NO_CHANGES без новой ревизии.

## Проверки

```sh
npm ci
npm run typecheck
npm test
```

Тесты запускают CLI и реальный HTTP-сервер в отдельных процессах с временными каталогами. [Спецификация](.scratch/personal-os-server/spec.md) · [Тикеты](.scratch/personal-os-server/issues/)
