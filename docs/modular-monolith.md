# Модульный монолит: карта зависимостей

Структура после [#21](https://github.com/kie-kei/inf8n/issues/21) по [ADR 0001](adr/0001-modular-monolith.md). [Исходное поведение и сценарий сравнения](modular-monolith-baseline.md) зафиксированы на `3ed61fb`.

## Расположение 63 исходных файлов

Пути относительно `src/`, расширение `.ts` опущено. Каждый исходный файл указан один раз. В последнем столбце — разрешённые прямые зависимости внутри проекта, кроме собственной группы. Обозначение «база» означает `infrastructure` и `shared`.

| Назначение | Исходные файлы | Может импортировать |
| --- | --- | --- |
| Корень | cli | app, access, infrastructure |
| app/ | admin, agent, http, mcp, client, body, rest-search, reader, render | все пять модулей, web/ui, база |
| web/ | browser, editor, preferences, transfer, tree-menu, viewer, ui | — |
| modules/access/ | index, access, tokens, rules | база |
| modules/workspace/ | index, rebase, files, revisions, history, staging, editing, commit, status, hunks, lines, markdown | access, база |
| modules/search/ | index, search, glob, grep | workspace, access, база |
| modules/publications/ | index, publications | workspace, access, база |
| modules/code-mode/ | index, sessions, execution, runner, sdk-worker, manual, protocol, helpers, modules, sandbox, probes, probe | workspace, access, search, publications, база |
| infrastructure/ | storage, cas, indexing, revision-summary, backup, lock, idempotency, audit, audit-worker | shared |
| shared/ | validation, pages, limits | — |

Внутри web серверный `ui.ts` отдаёт готовый файл, в браузерную сборку не входит. В app остаются HTTP-представления и их обработчики: `render.ts` обслуживает также приватный просмотр, а `rest-search.ts` запускает обработчик при импорте вне главного потока. Их нельзя загружать через интерфейсы предметных модулей в SDK worker.

## Интерфейсы модулей

Пять `index.ts` явно перечисляют именованные экспорты для внешних потребителей:

- **Access** — authenticate, authorize, requireAdmin, adminWrite, workspaceRows, listWorkspaces, createWorkspace, deleteWorkspace, createToken, updateToken, listTokens, revokeToken, listRules, replaceRules, checkPathPolicy.
- **Workspace** — readFile, changeFile, tree, versionAuthor, history, revisionDetails, isRevision, readAt, rollback, headRevision, status, diff, commit, rebase, unstage, navigate, key, charge, editFile, editStaged, visibleFile, fileLines, needsOverlay, resetOverlay; типы Entry и Snapshot. Не публиковать внутренние шаги записи ревизии.
- **Search** — search, scan. Учитывает видимость и несохранённые изменения через Workspace.
- **Publications** — publish, publications, publication, revokePublication.
- **Code Mode** — codeMode. Не реэкспортировать исполняемые точки входа runner, sdk-worker и probe.

Внутри модуля — прямые импорты своих файлов, без обязательных слоёв. Внешние потребители, включая app и cli, используют только соответствующий `index.ts`. Не открывать дополнительные экспорты только для тестов.

## Как избежать обратных зависимостей

- **Запись и поиск.** Workspace по-прежнему вызывает updateIndex внутри applyRevision, а storage — createIndex при подготовке базы. Реализация обслуживания индекса находится в infrastructure, запросы — в Search. Не вводить асинхронных событий. Общий SQL-фрагмент summarizeRevisions находится в `infrastructure/revision-summary.ts`: его используют и storage, и revisions. Не менять SQL, условия, порядок вызовов или транзакции.
- **Лимиты и протокол.** Объявления sourceLimit, outputLimit и rpcLimit находятся в `shared/limits.ts`. Потребители импортируют их оттуда. Формат сообщений, timeoutMs и прочие детали протокола остаются внутри Code Mode. Не дублировать константы.
- **Запуск.** Точка входа — `src/cli.ts`. esbuild собирает `src/web/browser.ts` в `dist/browser.js`, который читает `src/web/ui.ts`. `audit-worker` — отдельная точка входа для записи и очистки журнала, её запускает только `auditService`. Runner и probe запускаются через общий sandbox. Только runner использует RPC с sdk-worker. Для [#38](https://github.com/kie-kei/inf8n/issues/38) сделано исключение из ограничения ADR 0001 на новые процессы и очереди: внутренняя очередь probes запускает не более одной изолированной пробы после записи и завершается до закрытия БД. Это не канал связи между модулями и не часть транзакции. Все три точки входа лежат рядом с execution; render и rest-search запускают собственный файл через import.meta.url. Проверить реальные процессы, а не только разрешение импортов.

## Проверка изменений

`npm test` включает [архитектурные проверки](../test/architecture.test.ts). Для быстрой проверки: `node --test test/architecture.test.ts`. При согласованном изменении направлений зависимостей обновить таблицу и тест вместе.

Проверка группирует файлы `src/**/*.ts` по расположению. Для относительных импортов, включая типы, реэкспорты и строковые динамические импорты, она нормализует путь, проверяет доступ через интерфейс модуля и разрешённые направления. Циклы проверяются между группами, даже если обратный импорт идёт из другого файла. Отрицательные примеры проверяют сами ограничения.

Вычисляемые пути и запуск процессов через URL не являются статическими импортами. При переносе файлов проверять реальные сценарии запуска через `npm test`, `npm run test:browser` и `npm run test:deploy`, а не только типы и сборку.
