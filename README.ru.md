<h1 align="center">inf8n</h1>

<p align="center">Персональный сервер знаний и памяти для ИИ-агентов.</p>

<p align="center">
  <a href="./README.md" lang="en">English</a> · <strong>Русский</strong>
</p>

<p align="center"><code>TypeScript</code> · <code>Node.js 24</code> · <code>SQLite</code> · <code>QuickJS</code></p>

---

Агенты работают с общими файлами через MCP, CLI или HTTP API. В веб-интерфейсе можно просматривать файлы, редактировать текст и откатывать изменения. Для каждого агента можно ограничить доступ к рабочим пространствам и отдельным путям.

## Быстрый старт

Установите **Node.js 24** и выполните команды из корня репозитория.

### 1. Сборка и инициализация

```sh
npm ci
npm run build
node src/cli.ts init --data-dir ./data
```

> [!IMPORTANT]
> Сохраните оба токена сразу. Сервер покажет их только один раз. Храните `adminToken` в секрете, а агентам передавайте только `agentToken`.

### 2. Запуск сервера

```sh
node src/cli.ts serve --data-dir ./data
```

Откройте [127.0.0.1:8787](http://127.0.0.1:8787/) и войдите с помощью `adminToken`. Для повторного запуска достаточно команды `serve`.
