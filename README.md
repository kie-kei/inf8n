<h1 align="center">inf8n</h1>

<p align="center">A personal knowledge and memory server for AI agents.</p>

<p align="center">
  <strong>English</strong> · <a href="./README.ru.md" lang="ru">Русский</a>
</p>

<p align="center"><code>TypeScript</code> · <code>Node.js 24</code> · <code>SQLite</code> · <code>QuickJS</code></p>

---

Agents share files through MCP, the CLI, or the HTTP API. Use the web interface to browse files, edit text, and roll back changes. You can limit each agent’s access to specific workspaces and paths.

## Quick start

With **Node.js 24** installed, run these commands from the repository root.

### 1. Build and initialize

```sh
npm ci
npm run build
node src/cli.ts init --data-dir ./data
```

> [!IMPORTANT]
> Save both tokens now. The server shows them only once. Keep `adminToken` private and give agents only `agentToken`.

### 2. Start the server

```sh
node src/cli.ts serve --data-dir ./data
```

Open [127.0.0.1:8787](http://127.0.0.1:8787/) and sign in with `adminToken`. To restart the server, run only the `serve` command.
