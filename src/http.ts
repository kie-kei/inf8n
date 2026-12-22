import { createReadStream } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import { blobDirectory, stageBlob } from "./cas.ts";
import { ApiError, authorize, changeFile, filePath, readFile, tree } from "./files.ts";
import { listWorkspaces } from "./storage.ts";

// URLSearchParams alone silently replaces malformed UTF-8 with U+FFFD.
function parseQuery(raw: string) {
  const params = new URLSearchParams();
  for (const pair of raw.split("&")) {
    const index = pair.indexOf("=");
    if (index < 0) throw new ApiError(400, "INVALID_PARAMETER");
    const decode = (part: string) => {
      try { return decodeURIComponent(part.replaceAll("+", " ")); }
      catch { throw new ApiError(400, "INVALID_PARAMETER"); }
    };
    const key = decode(pair.slice(0, index));
    if (params.has(key)) throw new ApiError(400, "INVALID_PARAMETER");
    params.set(key, decode(pair.slice(index + 1)));
  }
  return params;
}

function integer(params: URLSearchParams, name: string, min: number, max = Number.MAX_SAFE_INTEGER) {
  const value = params.get(name);
  if (value === null) return undefined;
  const n = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < min || n > max) {
    throw new ApiError(400, "INVALID_PARAMETER");
  }
  return n;
}

function json(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(value));
}

export function createApi(db: DatabaseSync, dataDir: string) {
  const blobs = blobDirectory(dataDir);
  async function handle(req: IncomingMessage, res: ServerResponse) {
    const [route, ...query] = (req.url ?? "").split("?");
    if (req.method === "GET" && route === "/health") return json(res, 200, { status: "ok" });
    const token = /^Bearer +(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
    if (!token) throw new ApiError(401, "UNAUTHORIZED");
    if (req.method === "GET" && route === "/api/workspaces") {
      const workspaces = listWorkspaces(db, token);
      if (!workspaces) throw new ApiError(401, "UNAUTHORIZED");
      return json(res, 200, { workspaces });
    }
    if (route !== "/api/files" && route !== "/api/tree") throw new ApiError(404, "NOT_FOUND");

    const params = parseQuery(query.join("?"));
    const workspace = params.get("workspace") ?? "";
    const { workspaceId } = authorize(db, token, workspace, req.method !== "GET");
    if (route === "/api/tree") {
      if (req.method !== "GET") throw new ApiError(405, "METHOD_NOT_ALLOWED");
      const prefix = params.get("prefix");
      const result = tree(db, workspaceId, {
        prefix: prefix ? filePath(prefix) : "",
        depth: integer(params, "depth", 1),
        limit: integer(params, "limit", 1, 500) ?? 100,
        offset: integer(params, "offset", 0) ?? 0,
      });
      return json(res, 200, result);
    }
    const path = filePath(params.get("path"));
    if (req.method === "GET") {
      const file = readFile(db, workspaceId, path);
      res.setHeader("Content-Type", "application/octet-stream");
      res.setHeader("Content-Length", file.size);
      res.setHeader("X-File-Version", file.version);
      res.setHeader("X-File-Type", file.type);
      return pipeline(createReadStream(join(blobs, file.hash)), res);
    }
    if (req.method === "PUT" || req.method === "DELETE") {
      const expected = integer(params, "ifVersion", 0);
      const blob = req.method === "PUT" ? await stageBlob(blobs, req) : null;
      try {
        const result = changeFile(db, {
          token, workspace, path, expected, blob, contentType: req.headers["content-type"],
        });
        return json(res, result.created ? 201 : 200, result.metadata);
      } finally {
        await blob?.discard();
      }
    }
    throw new ApiError(405, "METHOD_NOT_ALLOWED");
  }

  const server = createServer((req, res) => {
    res.setHeader("Cache-Control", "no-store");
    handle(req, res).catch((error) => {
      if (res.headersSent || res.destroyed) return res.destroy();
      if (!(error instanceof ApiError)) return json(res, 500, { error: "INTERNAL_ERROR" });
      if (error.status === 401) res.setHeader("WWW-Authenticate", "Bearer");
      json(res, error.status, { error: error.message });
    });
  });
  server.once("close", () => db.close());
  return server;
}
