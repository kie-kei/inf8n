#!/usr/bin/env node
import { backupDirectory } from "./infrastructure/backup.ts";
import { acquireServerLock } from "./infrastructure/lock.ts";
import { once } from "node:events";
import { parseArgs } from "node:util";
import { recordAudit, tokenMutation, type AuditEntry } from "./infrastructure/audit.ts";
import { authenticate, requireAdmin, createToken, updateToken, listTokens, revokeToken } from "./modules/access/index.ts";
import { remote } from "./app/client.ts";
import { createApi } from "./app/http.ts";
import { initialize, openStorage } from "./infrastructure/storage.ts";

process.umask(0o077);

function tokenCommand(args: string[]) {
  const { positionals, values } = parseArgs({
    args, allowPositionals: true,
    options: { "data-dir": { type: "string" }, role: { type: "string" }, name: { type: "string" }, grants: { type: "string" } },
  });
  const dir = values["data-dir"];
  const admin = process.env.INF8N_TOKEN;
  if (!dir || !admin) throw new Error("Specify --data-dir and set INF8N_TOKEN to an admin token");
  const [action, id] = positionals;
  const db = openStorage(dir, connection => requireAdmin(connection, admin));
  try {
    const actor = authenticate(db,admin);
    const record = (a:AuditEntry) => recordAudit(db,a);
    const create = action === "create" && positionals.length === 1 && values.role && values.name;
    const update = action === "update" && positionals.length === 2 && id && /^\d+$/.test(id) &&
      Number.isSafeInteger(Number(id)) && Number(id)>0 && values.grants !== undefined &&
      values.role === undefined && values.name === undefined;
    if (create || update) {
      let grants: unknown;
      try { grants = JSON.parse(values.grants ?? "[]"); }
      catch { throw new Error("--grants must be a JSON array"); }
      if (!Array.isArray(grants)) throw new Error("--grants must be a JSON array");
      if (update) return tokenMutation(actor,"local","token_update",record,()=>updateToken(db,admin,Number(id),{grants}));
      const data = {role:values.role,name:values.name,grants};
      return tokenMutation(actor,"local","token_create",record,()=>createToken(db,admin,data),data);
    }
    if (values.grants === undefined && values.role === undefined && values.name === undefined) {
      if (action === "list" && positionals.length === 1) return listTokens(db, admin);
      if (action === "revoke" && positionals.length === 2 && id && /^\d+$/.test(id)) {
        return tokenMutation(actor,"local","token_revoke",record,()=>revokeToken(db,admin,Number(id)));
      }
    }
    throw new Error("Usage: inf8n token create --name NAME --role ROLE [--grants JSON] | list | update ID --grants JSON | revoke ID --data-dir DIR");
  } finally {
    db.close();
  }
}

async function main() {
  const action = process.argv[2];
  if (action === "backup") {
    const {values} = parseArgs({
      args: process.argv.slice(3),
      options: {"data-dir": {type:"string"}, output: {type:"string"}},
    });
    if (!values["data-dir"] || !values.output) throw new Error("Usage: inf8n backup --data-dir DIR --output DEST");
    console.log(JSON.stringify(await backupDirectory(values["data-dir"],values.output)));
    return;
  }
  if (action === "token") {
    console.log(JSON.stringify(tokenCommand(process.argv.slice(3))));
    return;
  }
  if (action === "start" || action === "run" || action === "push" || action === "pull") {
    console.log(JSON.stringify(await remote(action, process.argv.slice(3))));
    return;
  }
  const { positionals, values } = parseArgs({
    options: { "data-dir": { type: "string" }, port: { type: "string" }, host: { type: "string" } },
    allowPositionals: true,
  });
  const dir = values["data-dir"];
  const [command] = positionals;
  if (!dir || positionals.length !== 1 || (command !== "init" && command !== "serve")) {
    throw new Error("Usage: inf8n start | run SESSION_ID CODE | push WS LOCAL PATH | pull WS PATH LOCAL | token create|list|update|revoke | init|serve --data-dir DIR [--port PORT] [--host 127.0.0.1|0.0.0.0]");
  }
  if (command === "init") {
    if (values.host !== undefined) throw new Error("--host is only valid for serve");
    if (values.port !== undefined) throw new Error("--port is only valid for serve");
    console.log(JSON.stringify(initialize(dir)));
    return;
  }

  const host = values.host ?? "127.0.0.1";
  if (host !== "127.0.0.1" && host !== "0.0.0.0") throw new Error("Invalid host");
  const port = values.port ?? "8787";
  if (!/^\d+$/.test(port) || Number(port) > 65535) throw new Error("Invalid port");
  const releaseLock = acquireServerLock(dir);
  let db;
  let server: ReturnType<typeof createApi> | undefined;
  try {
    db = openStorage(dir);
    server = createApi(db, dir);
    void server.closed.then(releaseLock);
    server.listen(Number(port), host);
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP address");
    const stop = () => server?.close();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    console.log(JSON.stringify({ url: `http://127.0.0.1:${address.port}` }));
  } catch (error) {
    if (server) {
      server.close();
      await server.closed;
    } else {
      db?.close();
      releaseLock();
    }
    throw error;
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "Command failed");
  process.exitCode = 1;
});
