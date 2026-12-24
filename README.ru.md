<h1 align="center">inf8n</h1>

<p align="center">Персональный сервер знаний и памяти для ИИ-агентов.</p>

<p align="center">
  <a href="./README.md" lang="en">English</a> · <strong>Русский</strong>
</p>

<p align="center"><code>TypeScript</code> · <code>Node.js 24</code> · <code>SQLite</code> · <code>QuickJS</code></p>

---

Агенты работают с общими файлами через MCP, CLI или HTTP API. В веб-интерфейсе можно просматривать файлы, редактировать текст и откатывать изменения. Для каждого агента можно ограничить доступ к рабочим пространствам и отдельным путям.

## Быстрый старт · Docker на сервере

Нужны Linux, Git, Docker Engine 28+, Docker Compose 2.24+ и Caddy 2 на хосте. Направьте домен на сервер и откройте порты 80 и 443. В примерах замените `notes.example.org` на свой домен.

### 1. Сборка и инициализация

Выполните на сервере при первом запуске:

```sh
git clone https://github.com/kie-kei/inf8n.git
cd inf8n
printf '%s\n' 'INF8N_ORIGIN=https://notes.example.org' > .env
docker compose build
docker compose run --rm -T inf8n init --data-dir /data/inf8n
```

> [!IMPORTANT]
> Сохраните оба токена сразу. Сервер покажет их только один раз. Храните `adminToken` в секрете, а агентам передавайте только `agentToken`.

### 2. Запуск и проверка

```sh
docker compose up -d --wait
curl -fsS http://127.0.0.1:8787/health
```

Данные хранятся в томе Docker `data`. При повторном запуске пропустите `init`. Команда `docker compose down -v` удалит данные.

### 3. Доступ по HTTPS

Порт 8787 доступен только на самом сервере. Добавьте блок в конфигурацию Caddy на хосте и перезагрузите конфигурацию:

```caddyfile
notes.example.org {
    reverse_proxy 127.0.0.1:8787
}
```

Откройте `https://notes.example.org` и войдите с помощью `adminToken`. Адрес для MCP — `https://notes.example.org/mcp`.

<details>
<summary>Локальный запуск без Docker</summary>

Установите **Node.js 24** и выполните команды из корня репозитория.

```sh
npm ci
npm run build
node src/cli.ts init --data-dir ./data
```

Сохраните оба токена. Используйте `adminToken` для входа, а `agentToken` — для агентов.

```sh
node src/cli.ts serve --data-dir ./data
```

Откройте [127.0.0.1:8787](http://127.0.0.1:8787/) и войдите с помощью `adminToken`. Для повторного запуска достаточно команды `serve`.

</details>
