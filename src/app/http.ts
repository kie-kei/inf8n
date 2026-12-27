import { createReadStream } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import { auditService, entry, failed, queryAudit, tokenMutation, type AuditEntry } from "../infrastructure/audit.ts";
import { blobDirectory, stageBlob } from "../infrastructure/cas.ts";
import { changeFile, readFile, tree, history, revisionDetails, rollback } from "../modules/workspace/index.ts";
import {
  authenticate, authorize, createWorkspace, deleteWorkspace, listWorkspaces,
  listRules, replaceRules,
  createToken, updateToken, listTokens, revokeToken,
} from "../modules/access/index.ts";
import { readJson } from "./body.ts";
import { showPage } from "./reader.ts";
import { publication, publications, publish, revokePublication } from "../modules/publications/index.ts";
import { renderFile } from "./render.ts";
import { showUI } from "../web/ui.ts";
import { mcp } from "./mcp.ts";
import { sourceLimit } from "../shared/limits.ts";
import { searchService } from "./rest-search.ts";
import { codeMode } from "../modules/code-mode/index.ts";
import { ApiError, filePath } from "../shared/validation.ts";

// URLSearchParams alone silently replaces malformed UTF-8 with U+FFFD.
function parseQuery(raw: string) {
  const params = new URLSearchParams();
  if (!raw) return params;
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

function pagination(params: URLSearchParams) {
  return [integer(params, "limit", 1, 500) ?? 100, integer(params, "offset", 0) ?? 0] as const;
}

function disconnect(res: ServerResponse) {
  if (res.destroyed) throw new ApiError(499,"CANCELLED");
  const controller = new AbortController();
  res.once("close", () => controller.abort());
  return controller.signal;
}

function json(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(value));
}

export function createApi(db: DatabaseSync, dataDir: string) {
  const blobs = blobDirectory(dataDir);
  const audit = auditService(db.location());
  const sessions = codeMode(db, dataDir, audit.previewTask);
  async function observe<T>(req:IncomingMessage, res:ServerResponse, log:AuditEntry, fn:()=>Promise<T>) {
    const started = performance.now();
    let recorded = false;
    function finish() {
      if (recorded) return;
      recorded = true;
      log.durationMs = Math.round(performance.now()-started);
      audit.record(log);
    }
    // A client may query the audit log before pipeline() or temporary file cleanup settles.
    res.once("finish", finish);
    try { return await fn(); }
    catch (error) {
      if (!recorded) failed(log,error,(req.destroyed && !req.complete) || res.destroyed);
      throw error;
    } finally {
      res.off("finish", finish);
      finish();
    }
  }
  const searches = searchService(db.location());
  async function handle(req: IncomingMessage, res: ServerResponse) {
    const [route, ...query] = (req.url ?? "").split("?");
    if (req.method === "GET" && route === "/") return showUI(res);
    if (req.method === "GET" && route === "/health") return json(res, 200, { status: "ok" });
    if (req.method === "GET" && route?.startsWith("/p/")) {
      const {title,hash} = publication(db,route.slice(3));
      return showPage(res,join(blobs,hash),title);
    }
    const token = /^Bearer +(\S+)$/i.exec(req.headers.authorization ?? "")?.[1] ?? "";
    if (!token) throw new ApiError(401, "UNAUTHORIZED");
    const user = authenticate(db, token);
    if (req.method === "GET" && route === "/api/me") return json(res,200,{id:user.id,role:user.role});
    if (route === "/mcp") {
      const result = await mcp(req, res, async (method, args) => {
        const owner = authenticate(db, token);
        const log = entry(owner,method === "inf8n_start" ? "start" : "run","mcp");
        return observe(req,res,log,async () => log.event === "start"
          ? sessions.start(owner,args,log) : sessions.run(owner,args,disconnect(res),log));
      }, method => {
        const log = entry(user,method === "inf8n_start" ? "start" : "run","mcp");
        log.status = "INVALID_PARAMETER";
        audit.record(log);
      });
      if (result === undefined) {
        res.writeHead(202);
        return res.end();
      }
      return json(res, 200, result);
    }
    const event = route === "/api/files" ? (req.method === "GET" ? "pull" : req.method === "PUT" ? "push" : null)
      : req.method !== "POST" ? null : route === "/api/start" ? "start" : route === "/api/run" ? "run" : null;
    const log = event ? entry(user,event,"rest") : undefined;
    const rest = () => handleRest(req, res, route, query.join("?"), user, token, log);
    return log ? observe(req,res,log,rest) : rest();
  }

  async function handleRest(req: IncomingMessage, res: ServerResponse, route: string | undefined, query: string,
                            user: ReturnType<typeof authenticate>, token: string, log?: AuditEntry) {
    const params = parseQuery(query);
    if ((route === "/api/audit" || route === "/api/publications" || route === "/api/tokens" || route === "/api/rules" || route === "/api/rollback" ||
        (route === "/api/workspaces" && (req.method === "POST" || req.method === "DELETE"))) && user.role !== "admin") {
      throw new ApiError(403, "FORBIDDEN");
    }
    if (route === "/api/audit") {
      if (req.method !== "GET") throw new ApiError(405,"METHOD_NOT_ALLOWED");
      await audit.flush();
      if (authenticate(db,token).role !== "admin") throw new ApiError(403,"FORBIDDEN");
      return json(res,200,queryAudit(db,params,...pagination(params),integer(params,"tokenId",1),integer(params,"since",0)));
    }
    if (route === "/api/publications") {
      if (req.method === "GET") return json(res,200,publications(db,...pagination(params)));
      if (req.method === "DELETE") return json(res,200,revokePublication(db,token,params.get("slug")));
      throw new ApiError(405,"METHOD_NOT_ALLOWED");
    }
    if (req.method === "POST" && route === "/api/publish") {
      return json(res,201,publish(db,token,await readJson(req)));
    }
    if (req.method === "POST" && route === "/api/run") {
      // A single ASCII byte can use six bytes when escaped as a JSON Unicode literal.
      const envelopeBytes = 1024;
      const body = await readJson(req, 6 * sourceLimit + envelopeBytes);
      return json(res, 200, await sessions.run(authenticate(db, token), body, disconnect(res), log!));
    }
    if (req.method === "POST" && route === "/api/start") {
      const body = await readJson(req, undefined, true);
      return json(res, 200, sessions.start(authenticate(db, token), body, log!));
    }
    if (req.method === "POST" && route === "/api/rollback") {
      // Never silently widen a workspace rollback to all workspaces.
      if (params.size) throw new ApiError(400, "INVALID_PARAMETER");
      const result = rollback(db, token, await readJson(req));
      await sessions.probeRevision(result.rev);
      return json(res, 201, result);
    }
    const revision = /^\/api\/revisions\/(\d+)$/.exec(route ?? "");
    if (req.method === "GET" && revision) {
      const rev = Number(revision[1]);
      if (!Number.isSafeInteger(rev)) throw new ApiError(400, "INVALID_PARAMETER");
      const {items: changes, ...details} = revisionDetails(db, user, rev, ...pagination(params));
      return json(res, 200, {changes, ...details});
    }
    if (req.method === "GET" && route === "/api/search") {
      const [limit,offset] = pagination(params);
      const {items:results,...rest} = await searches.lookup({
        tokenId: user.id, query: params.get("q"),
        options: { limit,offset,workspace:params.get("workspace") ?? undefined,prefix:params.get("prefix") ?? undefined },
      });
      return json(res,200,{results,...rest});
    }
    if (req.method === "GET" && route === "/api/history") {
      const {items: revisions, ...page} = history(db, user, ...pagination(params));
      return json(res, 200, {revisions, ...page});
    }
    if (req.method === "GET" && route === "/api/workspaces") {
      const {items:workspaces,...page} = listWorkspaces(db, user, ...pagination(params));
      return json(res, 200, {workspaces,...page});
    }
    if (req.method === "PUT" && route === "/api/tokens") {
      const id = integer(params, "id", 1);
      if (!id || params.size !== 1) throw new ApiError(400,"INVALID_PARAMETER");
      const body = await readJson(req);
      return json(res, 200, tokenMutation(user,"rest","token_update",audit.record,()=>updateToken(db,token,id,body)));
    }
    if (req.method === "DELETE" && route === "/api/tokens") {
      const id = integer(params, "id", 1);
      if (id === undefined) throw new ApiError(400, "INVALID_PARAMETER");
      return json(res, 200, tokenMutation(user,"rest","token_revoke",audit.record,()=>revokeToken(db,token,id)));
    }
    if (req.method === "GET" && route === "/api/tokens") {
      return json(res, 200, listTokens(db, token));
    }
    if (req.method === "POST" && route === "/api/tokens") {
      const body = await readJson(req);
      return json(res, 201, tokenMutation(user,"rest","token_create",audit.record,()=>createToken(db,token,body),body));
    }
    if (req.method === "POST" && route === "/api/workspaces") {
      return json(res, 201, createWorkspace(db, token, await readJson(req)));
    }
    if (req.method === "DELETE" && route === "/api/workspaces") {
      return json(res, 200, deleteWorkspace(db, token, params.get("name")));
    }
    const workspace = params.get("workspace") ?? "";
    if (route === "/api/rules") {
      if (req.method === "GET") return json(res, 200, listRules(db, token, workspace));
      if (req.method === "PUT") {
        return json(res, 200, replaceRules(db, token, workspace, await readJson(req)));
      }
      throw new ApiError(405, "METHOD_NOT_ALLOWED");
    }
    if (route !== "/api/files" && route !== "/api/tree" && route !== "/api/preview") throw new ApiError(404, "NOT_FOUND");

    const { workspaceId } = authorize(db, token, workspace, req.method === "GET" ? "read" : "write");
    if (route === "/api/tree") {
      if (req.method !== "GET") throw new ApiError(405, "METHOD_NOT_ALLOWED");
      const prefix = params.get("prefix");
      const [limit, offset] = pagination(params);
      const result = tree(db, workspaceId, {
        prefix: prefix ? filePath(prefix) : "",
        depth: integer(params, "depth", 1),
        limit, offset,
      });
      return json(res, 200, result);
    }
    const path = filePath(params.get("path"));
    if (log) log.details = {workspace,path,size:null,...(log.event === "pull" ? {rev:null} : {})};
    if (route === "/api/preview" && req.method !== "GET") throw new ApiError(405,"METHOD_NOT_ALLOWED");
    if (req.method === "GET") {
      const rev = integer(params,"rev",0);
      if (log) log.details = {workspace,path,size:null,rev:rev ?? null};
      const file = readFile(db,workspaceId,path,rev);
      if (route === "/api/preview") {
        if (file.type !== "markdown") throw new ApiError(415,"NOT_MARKDOWN");
        return json(res,200,{html:await renderFile(join(blobs,file.hash),true)});
      }
      res.setHeader("Content-Type", "application/octet-stream");
      res.setHeader("Content-Length", file.size);
      res.setHeader("X-File-Version", file.version);
      res.setHeader("X-File-Author", file.author);
      res.setHeader("X-File-Type", file.type);
      if (log) log.details = {workspace,path,size:file.size,rev:file.version};
      try {
        await pipeline(createReadStream(join(blobs, file.hash)), res);
      } catch (error) {
        if (log) log.details = {workspace,path,size:null,rev:rev ?? null};
        throw error;
      }
      return;
    }
    if (req.method === "PUT" || req.method === "DELETE") {
      if (params.has("rev")) throw new ApiError(400, "INVALID_PARAMETER");
      const expected = integer(params, "ifVersion", 0);
      const blob = req.method === "PUT" ? await stageBlob(blobs, req) : null;
      try {
        const result = changeFile(db, {
          token, workspace, path, expected, blob, contentType: req.headers["content-type"],
        });
        if (path.startsWith(".sdk/")) await sessions.probe([result.workspaceId],result.metadata.version,1500);
        if (log && blob) {
          log.details = {workspace,path,size:blob.size};
          log.committedRev = result.metadata.version;
        }
        return json(res, result.created ? 201 : 200, { ...result.metadata, author: user.name });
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
      json(res, error.status, { error: error.message, ...error.details });
    });
  });
  const closed = new Promise<void>(resolve => server.once("close", async () => {
    searches.close();
    await sessions.close();
    await audit.close();
    db.close();
    resolve();
  }));
  return Object.assign(server,{closed});
}
