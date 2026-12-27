#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { request } from "./client.ts";

const dir = join(homedir(), ".config", "inf8n");
const config = join(dir, "credentials.json");
const local = "http://127.0.0.1:8787";
const env = process.env;

async function promptToken() {
  const input = process.stdin;
  if (input.isTTY) process.stderr.write("Admin token: ");
  // Raw mode disables terminal echo. Do not attach an output to readline.
  const lines = createInterface({ input, terminal: !!input.isTTY });
  lines.on("SIGINT", () => lines.close());
  try {
    for await (const line of lines) return line.trim();
    return "";
  } finally {
    lines.close();
    if (input.isTTY) process.stderr.write("\n");
  }
}

async function login(address?: string) {
  const url = new URL(address ?? env.INF8N_URL ?? local).origin;
  const token = env.INF8N_TOKEN ?? await promptToken();
  if (!token) throw new Error("Missing admin token");
  const me = await (await request({ url, token }, "/api/me", {})).json();
  if (me.role !== "admin") throw new Error("Admin token required");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, randomUUID());
  try {
    await writeFile(tmp, JSON.stringify({ url, token }), { mode: 0o600, flag: "wx" });
    await rename(tmp, config);
  } finally {
    await rm(tmp, { force: true });
  }
  return { url, ...me };
}

async function connection() {
  const url = new URL(env.INF8N_URL ?? local).origin;
  if (env.INF8N_TOKEN) return { url, token: env.INF8N_TOKEN };
  const saved = await readFile(config, "utf8").catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (saved) {
    const credentials = JSON.parse(saved);
    // Never forward a saved token to a different server via INF8N_URL.
    if (!env.INF8N_URL || credentials.url === url) return credentials;
  }
  throw new Error("Run inf8n login or set INF8N_TOKEN for this server");
}

const page = "[--limit N] [--offset N]";
const commands = new Map([
  ["login", "[URL]  Verify and save an admin token (hidden prompt or stdin)"],
  ["logout", "  Remove saved credentials without revoking the token"],
  ["whoami", "  Show current token ID and role"],
  ["workspace list", page],
  ["workspace create", "NAME"],
  ["workspace delete", "NAME"],
  ["token list", "  Show active tokens and grants"],
  ["token create", "NAME --role admin|agent|reader [--rw WS] [--ro WS] [--publish WS] [--sdk WS]\n    Repeat grant flags for multiple workspaces. --publish and --sdk require matching --rw."],
  ["token update", "ID (--clear | [--rw WS] [--ro WS] [--publish WS] [--sdk WS])  Replace all grants"],
  ["audit", "[--event EVENT] [--token ID] [--session ID] [--status STATUS] [--since MS] [--limit N] [--offset N]"],
  ["token revoke", "ID  Revoke by numeric ID (irreversible)"],
  ["tree", `WORKSPACE ${page}`],
  ["history", page],
]);

function help(topic: string) {
  const lines = [...commands].filter(([name]) => !topic || name === topic || name.startsWith(topic + " "));
  if (!lines.length) throw new Error(`Unknown command: ${topic}. Try inf8n --help`);
  const examples = ["login", "whoami", "workspace create research", "workspace list", "token create analyst --role agent --rw research --ro default", "token list --json", "token update 42 --rw research --publish research", "token update 42 --clear", "audit --event run --limit 10", "token revoke 42", "tree research", "history --limit 10", "logout"];
  return ["Usage (add --json for machine-readable output):", ...lines.map(([name, usage]) => `  inf8n ${name} ${usage}`),
    "", "Examples:", ...examples.filter(line => line.startsWith(topic)).map(line => "  inf8n " + line),
    "", `INF8N_URL (default ${local}), INF8N_TOKEN (instead of saved credentials)`].join("\n");
}

async function execute(command: string, args: string[]) {
  const usage = () => { throw new Error(help(command)); };
  const str = { type: "string" } as const;
  const many = { ...str, multiple: true } as const;
  async function api(route: string, params: Record<string, string | undefined> = {}, method = "GET", body?: object) {
    const response = await request(await connection(), "/api/" + route, params, {
      method, headers: body ? { "Content-Type": "application/json" } : {},
      body: JSON.stringify(body),
    });
    return response.json();
  }
  if (command === "audit") {
    const {positionals,values} = parseArgs({args,allowPositionals:true,options:{
      event:str,token:str,session:str,status:str,since:str,limit:str,offset:str,
    }});
    if (positionals.length) return usage();
    const {token,session,...params} = values;
    return api("audit",{...params,tokenId:token,sessionId:session});
  }
  if (command === "token create" || command === "token update") {
    const { positionals, values } = parseArgs({ args, allowPositionals: true, options: {
      role: str, clear: {type:"boolean"}, rw: many, ro: many, publish: many, sdk: many,
    } });
    const [name] = positionals;
    const { role, rw = [], ro = [], publish = [], sdk = [] } = values;
    if (!name || positionals.length !== 1 || publish.some(ws => !rw.includes(ws)) || sdk.some(ws => !rw.includes(ws))) return usage();
    const grants = [
      ...rw.map(workspace => ({ workspace, access: "rw", publish: publish.includes(workspace), sdk: sdk.includes(workspace) })),
      ...ro.map(workspace => ({ workspace, access: "ro" })),
    ];
    if (command === "token update") {
      if (!/^\d+$/.test(name) || !Number.isSafeInteger(Number(name)) || Number(name)<1 ||
          role !== undefined || !!values.clear === !!grants.length) return usage();
      return api("tokens", {id:name}, "PUT", {grants});
    }
    if (!role || values.clear) return usage();
    return api("tokens", {}, "POST", { name, role, grants });
  }
  if (command === "workspace list" || command === "history" || command === "tree") {
    const { positionals, values } = parseArgs({ args, allowPositionals: true, options: { limit: str, offset: str } });
    if (command === "tree") {
      if (positionals.length !== 1) return usage();
      return api("tree", { workspace: positionals[0], ...values });
    }
    if (positionals.length) return usage();
    return api(command === "history" ? "history" : "workspaces", values);
  }
  const { positionals } = parseArgs({ args, allowPositionals: true });
  const [name] = positionals;
  if (positionals.length > 1) return usage();
  if (command === "login") return login(name);
  if (name && command === "workspace create") return api("workspaces", {}, "POST", { name });
  if (name && command === "workspace delete") return api("workspaces", { name }, "DELETE");
  if (name && command === "token revoke") return api("tokens", { id: name }, "DELETE");
  if (positionals.length) return usage();
  if (command === "whoami") return api("me");
  if (command === "token list") return api("tokens");
  if (command === "logout") {
    await rm(config, { force: true });
    return { loggedOut: true };
  }
  return usage();
}

function format(data: Record<string, unknown>): string {
  function value(item: unknown): string {
    if (Array.isArray(item)) return item.map(value).join(", ") || "—";
    if (item && typeof item === "object") {
      if ("workspace" in item && "access" in item) return `${value(item.workspace)}:${value(item.access)}${"publish" in item && item.publish ? "+publish" : ""}${"sdk" in item && item.sdk ? "+sdk" : ""}`;
      return Object.entries(item).map(([k, v]) => `${k}: ${["methods","rpcErrors","reads","details"].includes(k) ? JSON.stringify(v) : value(v)}`).join("  ");
    }
    return String(item).replace(/\p{Cc}/gu, "?");
  }
  const rows = ["workspaces","tokens","files","revisions","changes","events","publications"]
    .map(key=>data[key]).find(Array.isArray);
  if (!rows) return Object.entries(data).map(([k, v]) => `${k}: ${value(v)}`).join("\n");
  const more = data.nextOffset == null ? "" : `\nMore: --offset ${data.nextOffset}`;
  return (rows.map(value).join("\n") || "(empty)") + more;
}

async function main() {
  const args = process.argv.slice(2);
  const json = args.includes("--json");
  const rest = args.filter(arg => arg !== "--json");
  let command = rest.shift() ?? "";
  if (command === "--help" || command === "-h") command = "";
  const group = command === "workspace" || command === "token";
  if (group && rest[0] && !rest[0].startsWith("-")) command += " " + rest.shift();
  if (!command || rest.includes("--help") || rest.includes("-h") || (group && !command.includes(" ") && !rest.length)) {
    console.log(help(command));
    return;
  }
  const result = await execute(command, rest);
  console.log(json ? JSON.stringify(result) : format(result));
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
