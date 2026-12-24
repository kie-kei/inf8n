<h1 align="center">inf8n</h1>

<p align="center">A personal knowledge and memory server for AI agents.</p>

<p align="center">
  <strong>English</strong> · <a href="./README.ru.md" lang="ru">Русский</a>
</p>

<p align="center"><code>TypeScript</code> · <code>Node.js 24</code> · <code>SQLite</code> · <code>QuickJS</code></p>

---

Agents share files through MCP, the CLI, or the HTTP API. Use the web interface to browse files, edit text, and roll back changes. You can limit each agent’s access to specific workspaces and paths.

## Quick start · Docker on a server

Use a Linux server with Git, Docker Engine 28+, Docker Compose 2.24+, and Caddy 2 installed on the host. Point your domain at the server and open ports 80 and 443. Replace `notes.example.org` with your domain throughout.

### 1. Build and initialize

Run these commands on the server for the first deployment only:

```sh
git clone https://github.com/kie-kei/inf8n.git
cd inf8n
printf '%s\n' 'INF8N_ORIGIN=https://notes.example.org' > .env
docker compose build
docker compose run --rm -T inf8n init --data-dir /data/inf8n
```

> [!IMPORTANT]
> Save both tokens now. The server shows them only once. Keep `adminToken` private and give agents only `agentToken`.

### 2. Start and verify

```sh
docker compose up -d --wait
curl -fsS http://127.0.0.1:8787/health
```

Docker stores your data in the `data` volume. Skip `init` on subsequent starts. Running `docker compose down -v` deletes your data.

### 3. Enable HTTPS

Port 8787 is only accessible from the server itself. Add this block to the host’s Caddyfile, then reload Caddy:

```caddyfile
notes.example.org {
    reverse_proxy 127.0.0.1:8787
}
```

Open `https://notes.example.org` and sign in with `adminToken`. The MCP endpoint is `https://notes.example.org/mcp`.

<details>
<summary>Run locally without Docker</summary>

With **Node.js 24** installed, run these commands from the repository root.

```sh
npm ci
npm run build
node src/cli.ts init --data-dir ./data
```

Save both tokens. Use `adminToken` to sign in and `agentToken` for agents.

```sh
node src/cli.ts serve --data-dir ./data
```

Open [127.0.0.1:8787](http://127.0.0.1:8787/) and sign in with `adminToken`. To restart the server, run only the `serve` command.

</details>
