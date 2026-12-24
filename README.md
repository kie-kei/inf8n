# inf8n

Персональный сервер знаний и памяти для ИИ-агентов. Доступ к файлам — через веб-интерфейс, CLI, HTTP API и MCP.

TypeScript · Node.js 24 · SQLite · QuickJS

## Локальный запуск

В корне репозитория выполните:

```sh
npm ci
npm run build
node src/cli.ts init --data-dir ./data
```

Сохраните `adminToken` и `agentToken` — они выводятся только при инициализации. Агенту передавайте только `agentToken`.

Запустите сервер:

```sh
node src/cli.ts serve --data-dir ./data
```

Откройте [веб-интерфейс](http://127.0.0.1:8787/) и введите `adminToken`. Для повторного запуска достаточно команды `serve`.
