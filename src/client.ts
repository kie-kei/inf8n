import { createWriteStream, openAsBlob } from "node:fs";
import { link, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import { sourceLimit } from "./protocol.ts";

async function download(response: Response, destination: string) {
  if (!response.body) throw new Error("Missing file body");
  // Publish only a complete download. link() refuses an existing destination.
  const temp = join(dirname(destination), ".pull-" + randomUUID());
  try {
    await pipeline(response.body, createWriteStream(temp, { flags: "wx", flush: true }));
    await link(temp, destination);
  } finally {
    await rm(temp, { force: true });
  }
}

const str = { type: "string" } as const;
const auth = { url: str, token: str };

async function request(
  connection: { url?: string; token?: string },
  route: string,
  params: Record<string, string | undefined>,
  options: RequestInit = {},
) {
  const base = connection.url ?? process.env.INF8N_URL;
  const token = connection.token ?? process.env.INF8N_TOKEN;
  if (!base || !token) throw new Error("Set INF8N_URL and INF8N_TOKEN or pass --url and --token");
  const url = new URL(route, base);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(key, value);
  }
  const headers = new Headers(options.headers);
  headers.set("Authorization", "Bearer " + token);
  const response = await fetch(url, { ...options, headers, redirect: "error" });
  if (!response.ok) {
    const details = await response.json().catch(() => null);
    throw new Error(`HTTP ${response.status} ${details?.error ?? response.statusText}`);
  }
  return response;
}

async function stdinSource() {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > sourceLimit) throw new Error("SOURCE_LIMIT");
    chunks.push(chunk);
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
}

export async function remote(command: "start" | "run" | "push" | "pull", args: string[]) {
  if (command === "start" || command === "run") {
    const { positionals, values } = parseArgs({ args, allowPositionals: true, options: auth });
    const [session_id, source] = positionals;
    if (command === "start" ? positionals.length : !session_id || positionals.length !== 2) {
      throw new Error("Usage: inf8n start | run SESSION_ID CODE (use - for stdin)");
    }
    const body = command === "start" ? {} : { session_id, code: source === "-" ? await stdinSource() : source };
    const response = await request(values, "/api/" + command, {}, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    return response.json();
  }
  if (command === "push") {
    const { positionals, values } = parseArgs({
      args, allowPositionals: true, options: { ...auth, "if-version": str, mime: str },
    });
    const [workspace, localPath, path] = positionals;
    if (!workspace || !localPath || !path || positionals.length !== 3) {
      throw new Error("Usage: inf8n push WS LOCAL PATH");
    }
    const params = { workspace, path, ifVersion: values["if-version"] };
    const response = await request(values, "/api/files", params, {
      method: "PUT",
      body: await openAsBlob(localPath),
      headers: values.mime ? { "Content-Type": values.mime } : {},
    });
    return response.json();
  }

  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: auth });
  const [workspace, path, localPath] = positionals;
  if (!workspace || !path || !localPath || positionals.length !== 3) {
    throw new Error("Usage: inf8n pull WS PATH LOCAL");
  }
  const response = await request(values, "/api/files", { workspace, path });
  await download(response, localPath);
  return {
    path, version: Number(response.headers.get("x-file-version")),
    size: Number(response.headers.get("content-length")), type: response.headers.get("x-file-type"),
  };
}
