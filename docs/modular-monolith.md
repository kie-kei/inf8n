# Карта перехода к модульному монолиту

План для [#21](https://github.com/kie-kei/inf8n/issues/21) по [ADR 0001](adr/0001-modular-monolith.md). Это целевая структура, не описание уже выполненного переноса. Снимок: `3ed61fb`. При изменении исходной ветки перед началом сверить карту и повторить исходные проверки.

## Куда переезжают 39 файлов

Пути относительно `src/`, расширение `.ts` опущено. Каждый исходный файл указан один раз. В последнем столбце — разрешённые прямые зависимости внутри проекта, кроме собственной группы. Обозначение «база» означает `infrastructure` и `shared`.

| Назначение | Исходные файлы | Может импортировать |
| --- | --- | --- |
| Корень | cli | app, access, infrastructure |
| app/ | http, mcp, client, body, rest-search, reader, render | все пять модулей, web/ui, база |
| web/ | browser, editor, preferences, transfer, tree-menu, viewer, ui | — |
| modules/access/ | access, tokens, rules | база |
| modules/workspace/ | files, revisions, history, staging, commit, status, lines, markdown | access, база |
| modules/search/ | search | workspace, access, база |
| modules/publications/ | publications | workspace, access, база |
| modules/code-mode/ | sessions, execution, runner, sdk-worker, manual, protocol | workspace, access, search, publications, база |
| infrastructure/ | storage, cas, indexing | shared |
| shared/ | validation, pages | — |

Внутри web серверный `ui.ts` отдаёт готовый файл, в браузерную сборку не входит. В app остаются HTTP-представления и их обработчики: `render.ts` обслуживает также приватный просмотр, а `rest-search.ts` запускает обработчик при импорте вне главного потока. Их нельзя загружать через интерфейсы предметных модулей в SDK worker.

## Интерфейсы модулей

Добавить пять `index.ts` с именованными экспортами только для существующих потребителей. Ориентир по текущим импортам, не новые операции:

- **Access** — authenticate, authorize, requireAdmin, adminWrite, workspaceRows, listWorkspaces, createWorkspace, createToken, listTokens, revokeToken, listRules, replaceRules, checkPathPolicy.
- **Workspace** — readFile, changeFile, tree, versionAuthor, history, revisionDetails, isRevision, readAt, rollback, headRevision, status, diff, commit, navigate, key, editFile, visibleFile, needsOverlay, resetOverlay; типы Entry и Snapshot. Не публиковать внутренние шаги записи ревизии.
- **Search** — search. Учитывает видимость и несохранённые изменения через Workspace.
- **Publications** — publish, publications, publication, revokePublication.
- **Code Mode** — codeMode. Не реэкспортировать исполняемые точки входа runner и sdk-worker.

Внутри модуля — прямые импорты своих файлов, без обязательных слоёв. Внешние потребители, включая app и cli, используют только соответствующий `index.ts`. Не открывать дополнительные экспорты только для тестов.

## Как избежать обратных зависимостей

- **Запись и поиск.** Workspace по-прежнему вызывает updateIndex внутри applyRevision, а storage — createIndex при подготовке базы. Реализация обслуживания индекса находится в infrastructure, запросы — в Search. Не вводить асинхронных событий. Общий SQL-фрагмент summarizeRevisions перенести дословно из revisions в новый `infrastructure/revision-summary.ts`: его используют и storage, и revisions. Не менять SQL, условия, порядок вызовов или транзакции.
- **Лимиты и протокол.** Перенести объявления sourceLimit, outputLimit и rpcLimit из protocol в новый `shared/limits.ts` без изменения выражений. Потребители импортируют их оттуда. Формат сообщений, timeoutMs и прочие детали протокола остаются внутри Code Mode. Не дублировать константы.
- **Запуск.** Оставить `src/cli.ts`, прежние команды и `dist/browser.js`. Обновить вход esbuild и относительный путь к сборке в ui. Сохранить расположение runner и sdk-worker относительно execution, самозапуск render и rest-search через import.meta.url и прежние условия запуска. Проверить реальные процессы, а не только разрешение импортов.

## Проверка и порядок переноса

1. До изменений сохранить результаты всех проверок из #21 и зафиксировать недостающие сценарии тестами на исходной реализации. Не изменять ожидания вслед за кодом.
2. Перенести общие объявления и инфраструктуру, затем web. Выделять модули от поставщиков к потребителям: Access → Workspace → Search и Publications → Code Mode. Затем собрать app. Держать механические переносы отдельно от изменений связей.
3. Проверять разрешённые зависимости по фактическим путям файлов, включая импорты типов, реэкспорты и строковые динамические импорты. Отдельно проверять циклы между группами. Проверка должна обнаруживать запрещённый прямой импорт и обратное ребро на искусственных примерах. Не включать исполняемые файлы в общий реэкспорт. Включить проверку в существующий запуск тестов.
4. После каждого шага — типы, сборка и затронутые сценарии. В конце повторить исходные проверки и сравнить работу на независимых копиях одного хранилища. Расхождение блокирует завершение; прежние баги не исправлять. Не менять рабочие данные.
