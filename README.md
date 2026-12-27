<h1 align="center">inf8n</h1>

<p align="center">A personal knowledge and memory server for AI agents.</p>

<p align="center">
  <strong>English</strong> · <a href="./README.ru.md" lang="ru">Русский</a>
</p>

<p align="center"><code>TypeScript</code> · <code>Node.js 24</code> · <code>SQLite</code> · <code>QuickJS</code></p>

---

Agents share files through MCP, the CLI, or the HTTP API. Use the web interface to browse files, edit text, and roll back changes. You can limit each agent’s access to specific workspaces and paths.

[Admin commands (in Russian)](docs/admin.ru.md) · Create workspaces, grant agents access, list and revoke tokens.

## Install the agent CLI

Connect to a running server from macOS or Linux with Node.js 24, curl and tar. Install or update without sudo:

```sh
curl -fsSL https://raw.githubusercontent.com/kie-kei/inf8n/main/install.sh | sh
```

Add `~/.local/bin` to your `PATH` if prompted, then run `inf8n --help`.

Set `INF8N_URL` and supply the agent’s `INF8N_TOKEN` through a secret manager. The [agent CLI](.agents/skills/inf8n-cli/SKILL.md) supports only `start`, `run`, `push`, and `pull`.

## Quick start · Docker with automatic HTTPS

Use Linux, Git, Docker Engine 28+, and Docker Compose 2.24.4+. Point your domain at the server and make sure TCP ports 80 and 443 are free and reachable from the internet. No host Caddy installation is needed. Replace `notes.example.org` with your domain, without a path or trailing slash.

```sh
git clone https://github.com/kie-kei/inf8n.git
cd inf8n
printf '%s\n' 'COMPOSE_FILE=compose.https.yaml' 'INF8N_ORIGIN=https://notes.example.org' > .env
docker compose up -d --build --wait
docker compose exec inf8n cat /data/bootstrap.json
```

On first start inf8n creates the `default` workspace and an admin token. **Save `adminToken` in a password manager**, then delete the file:

```sh
docker compose exec inf8n rm /data/bootstrap.json
```

Caddy obtains and renews the certificate automatically. Initial issuance may take a few minutes after startup. Check `curl -fsS https://notes.example.org/health` and inspect `docker compose logs caddy` if issuance fails.

Sign in at `https://notes.example.org` with `adminToken`. [Create a separate agent token](docs/admin.ru.md) for `https://notes.example.org/mcp`. Restarts preserve the database and certificates without generating a new token. Avoid `docker compose down -v`: it deletes the data volumes.

## Alternative · Docker with Caddy on the host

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
> `init` creates the `default` workspace and only one token, for the administrator named `admin`. Save `adminToken` now. It’s shown only once. Never give it to agents.

### 2. Start and verify

```sh
docker compose up -d --wait
curl -fsS http://127.0.0.1:8787/health
```

To grant `researcher` read and write access to `default`, enter `adminToken` at the login prompt:

```sh
docker compose exec inf8n inf8n login
docker compose exec inf8n inf8n token create researcher --role agent --rw default
docker compose exec inf8n inf8n logout
```

Save the issued `token` and give it only to that agent. `login` stores the admin token inside the container until logout or container recreation.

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

Save `adminToken` for sign-in. In Bash, issue a separate agent token and start the server. Give the agent only the returned `token`.

```sh
read -rs -p 'adminToken: ' INF8N_TOKEN; echo
INF8N_TOKEN="$INF8N_TOKEN" node src/cli.ts token create --data-dir ./data \
  --name researcher --role agent --grants '[{"workspace":"default","access":"rw"}]'
unset INF8N_TOKEN
node src/cli.ts serve --data-dir ./data
```

Open [127.0.0.1:8787](http://127.0.0.1:8787/) and sign in with `adminToken`. To restart the server, run only the `serve` command. Only one server can use a data directory at a time. Code Mode sessions and private drafts survive restarts and expire after 24 hours of inactivity.

### Local backup and restore

Run this on the host with access to the data directory, with or without the server running. No token is required. Choose a new destination outside the source, under an existing directory.

```sh
node src/cli.ts backup --data-dir ./data --output ./snapshot
node src/cli.ts serve --data-dir ./snapshot --port 8788
```

The snapshot includes historical files, access grants, publications and private drafts. Protect it like the original. Starting a server on the snapshot makes it a writable, independent copy.

After a lost response, retry `sdk.commit(message, {idempotencyKey})` or `sdk.publish(ws, path, title, {idempotencyKey})` with the same inputs. Receipts last seven days per token and operation. This does **not** make a whole script safe to repeat: an append or move may already have taken effect.

</details>

## Code Mode helpers

An admin can save an ES module as `.sdk/greet.js` in a workspace, for example `export default name => "Hello, " + name`. In a new session, call `return sdk.ext.default.greet.default("Sam")` for the `default` workspace. Helpers load on first access with the caller’s permissions. They use committed sources at the start of the run, never drafts. See `start.helpers` and `sdk.help("ext")`.

Only admins or agents with the per-workspace `sdk` grant (`rw` + `--sdk WS` / `"sdk": true`) may change `.sdk/...` files. Grant `sdk` only to trusted agents, since helpers run with the caller’s permissions. On upgrade, existing helpers and dependencies remain untrusted until reviewed and saved again. Rollback restores the target version’s trust, even if the bytes match.

`INF8N_MAX_CONCURRENT_RUNS` limits simultaneous runs (1–64, default 2). Compose uses 2 for a 768 MiB container. Check memory headroom before raising it.

## Token names and authorship

Every new token, regardless of role, requires a name: use `--name` in the CLI or `name` in REST. Use 1–64 lowercase letters (a–z), digits, hyphens or underscores. Names are unique across the server. You can’t rename a token or reuse its name, even after revocation.

For example, to give a reader access to `default`, send `POST /api/tokens` with `Authorization: Bearer <adminToken>`, `Content-Type: application/json` and this body:

```json
{"name":"reviewer","role":"reader","grants":[{"workspace":"default","access":"ro"}]}
```

In Code Mode, `sdk.whoami()` returns the current token’s name and role. Compare `name` with `author` in the tree, file listings, search results or history. The author is whoever saved that version, including during a rollback. Unsaved changes have `null` for both `version` and `author`. On REST downloads, `X-File-Version` and `X-File-Author` describe the file version returned.
