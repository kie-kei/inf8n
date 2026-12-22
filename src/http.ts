import { createServer } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { listWorkspaces } from "./storage.ts";

export function createApi(db: DatabaseSync) {
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    if (req.method === "GET" && req.url === "/health") {
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }
    if (req.method === "GET" && req.url === "/api/workspaces") {
      const token = /^Bearer +([^\s]+)$/i.exec(req.headers.authorization ?? "")?.[1];
      try {
        const workspaces = token && listWorkspaces(db, token);
        if (!workspaces) {
          res.writeHead(401, { "WWW-Authenticate": "Bearer" })
            .end(JSON.stringify({ error: "UNAUTHORIZED" }));
          return;
        }
        res.end(JSON.stringify({ workspaces }));
      } catch {
        res.writeHead(500).end(JSON.stringify({ error: "INTERNAL_ERROR" }));
      }
      return;
    }
    res.writeHead(404).end(JSON.stringify({ error: "NOT_FOUND" }));
  });
  server.once("close", () => db.close());
  return server;
}
