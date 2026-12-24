<h1 align="center">inf8n</h1>

<p align="center">Персональный сервер знаний и памяти для ИИ-агентов.</p>

<p align="center">
  <a href="./README.md" lang="en">English</a> · <strong>Русский</strong>
</p>

<p align="center"><code>TypeScript</code> · <code>Node.js 24</code> · <code>SQLite</code> · <code>QuickJS</code></p>

---

Агенты работают с общими файлами через MCP, CLI или HTTP API. В веб-интерфейсе можно просматривать файлы, редактировать текст и откатывать изменения. Для каждого агента можно ограничить доступ к рабочим пространствам и отдельным путям.

[Команды администратора](docs/admin.ru.md) · Создать рабочее пространство, выдать агенту доступ, посмотреть и отозвать токены.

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
> Команда `init` создаёт рабочее пространство `default` и только один токен — администратора с именем `admin`. Сразу сохраните `adminToken`: он показывается только один раз. Не передавайте его агентам.

Чтобы дать агенту `researcher` доступ на чтение и запись в `default`, выполните в Bash:

```sh
read -rs -p 'adminToken: ' INF8N_TOKEN; echo
INF8N_TOKEN="$INF8N_TOKEN" docker compose run --rm -T -e INF8N_TOKEN inf8n \
  token create --data-dir /data/inf8n --name researcher --role agent \
  --grants '[{"workspace":"default","access":"rw"}]'
unset INF8N_TOKEN
```

Сохраните значение поля `token` из ответа и передайте его только этому агенту.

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

Сохраните `adminToken` для входа. В Bash выпустите отдельный токен для агента и запустите сервер. Передайте агенту только значение поля `token`.

```sh
read -rs -p 'adminToken: ' INF8N_TOKEN; echo
INF8N_TOKEN="$INF8N_TOKEN" node src/cli.ts token create --data-dir ./data \
  --name researcher --role agent --grants '[{"workspace":"default","access":"rw"}]'
unset INF8N_TOKEN
node src/cli.ts serve --data-dir ./data
```

Откройте [127.0.0.1:8787](http://127.0.0.1:8787/) и войдите с помощью `adminToken`. Для повторного запуска достаточно команды `serve`.

</details>

## Имена токенов и авторство

Для каждого нового токена любой роли укажите имя: `--name` в CLI или поле `name` в REST. Допустимы от 1 до 64 символов: строчные латинские буквы, цифры, `-` и `_`. Имя уникально на всём сервере. Его нельзя изменить или использовать повторно даже после отзыва токена.

Например, чтобы дать читателю доступ к `default`, отправьте `POST /api/tokens` с заголовками `Authorization: Bearer <adminToken>` и `Content-Type: application/json` и телом:

```json
{"name":"reviewer","role":"reader","grants":[{"workspace":"default","access":"ro"}]}
```

В Code Mode метод `sdk.whoami()` возвращает имя и роль текущего токена. Сравните `name` с полем `author` в дереве, списке файлов, поиске или истории. Автор — тот, кто сохранил версию, в том числе при откате. У несохранённых изменений `version` и `author` равны `null`. При скачивании через REST заголовки `X-File-Version` и `X-File-Author` описывают полученную версию файла.
