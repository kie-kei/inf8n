import { createWriteStream, openAsBlob } from "node:fs";
import { link, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";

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

export async function remote(command: "push" | "pull" | "tree", args: string[]) {
  const str = { type: "string" } as const;
  const { positionals, values } = parseArgs({
    args, allowPositionals: true,
    options: {
      url: str, token: str,
      ...(command === "push" ? {
        "if-version": str, mime: str,
      } : {}),
      ...(command === "tree" ? {
        prefix: str, depth: str,
        limit: str, offset: str,
      } : {}),
    },
  });
  const [workspace, first, second] = positionals;
  if (!workspace || positionals.length !== (command === "tree" ? 1 : 3)) {
    throw new Error("Usage: inf8n push WS LOCAL PATH | pull WS PATH LOCAL | tree WS");
  }
  const base = values.url ?? process.env.INF8N_URL;
  const token = values.token ?? process.env.INF8N_TOKEN;
  if (!base || !token) throw new Error("Set INF8N_URL and INF8N_TOKEN or pass --url and --token");
  const url = new URL(command === "tree" ? "/api/tree" : "/api/files", base);
  url.searchParams.set("workspace", workspace);
  const headers = new Headers({ Authorization: "Bearer " + token });
  const options: RequestInit = { headers, redirect: "error" };
  if (command === "tree") {
    for (const key of ["prefix", "depth", "limit", "offset"] as const) {
      const value = values[key];
      if (typeof value === "string") url.searchParams.set(key, value);
    }
  } else {
    url.searchParams.set("path", command === "push" ? second! : first!);
    if (command === "push") {
      const expected = values["if-version"];
      if (typeof expected === "string") url.searchParams.set("ifVersion", expected);
      if (typeof values.mime === "string") headers.set("Content-Type", values.mime);
      options.method = "PUT";
      options.body = await openAsBlob(first!);
    }
  }

  const response = await fetch(url, options);
  if (!response.ok) {
    const details = await response.json().catch(() => null);
    throw new Error(`HTTP ${response.status} ${details?.error ?? response.statusText}`);
  }
  if (command !== "pull") return response.json();
  await download(response, second!);
  return {
    path: first, version: Number(response.headers.get("x-file-version")),
    size: Number(response.headers.get("content-length")), type: response.headers.get("x-file-type"),
  };
}
