#!/usr/bin/env node
import { once } from "node:events";
import { parseArgs } from "node:util";
import { remote } from "./client.ts";
import { createApi } from "./http.ts";
import { initialize, openStorage } from "./storage.ts";

process.umask(0o077);

async function main() {
  const action = process.argv[2];
  if (action === "push" || action === "pull") {
    console.log(JSON.stringify(await remote(action, process.argv.slice(3))));
    return;
  }
  const { positionals, values } = parseArgs({
    options: { "data-dir": { type: "string" }, port: { type: "string" } },
    allowPositionals: true,
  });
  const dir = values["data-dir"];
  const [command] = positionals;
  if (!dir || positionals.length !== 1 || (command !== "init" && command !== "serve")) {
    throw new Error("Usage: inf8n push WS LOCAL PATH | pull WS PATH LOCAL | init|serve --data-dir DIR [--port PORT]");
  }
  if (command === "init") {
    if (values.port !== undefined) throw new Error("--port is only valid for serve");
    console.log(JSON.stringify(initialize(dir)));
    return;
  }

  const port = values.port ?? "8787";
  if (!/^\d+$/.test(port) || Number(port) > 65535) throw new Error("Invalid port");
  const server = createApi(openStorage(dir), dir);
  server.listen(Number(port), "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  process.once("SIGINT", () => server.close());
  process.once("SIGTERM", () => server.close());
  console.log(JSON.stringify({ url: `http://127.0.0.1:${address.port}` }));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "Command failed");
  process.exitCode = 1;
});
