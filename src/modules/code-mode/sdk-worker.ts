// Trusted server-side RPC handler, not the process executing guest code.
// One connection per active run, opened lazily.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { blobsFor } from "../../infrastructure/cas.ts";
import { probeWorkspaces } from "./probes.ts";
import { helperLimit } from "./helpers.ts";
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import {
  readFile, history, isRevision, readAt, revisionDetails, rollback, headRevision,
  diff, status, commit, rebase, unstage, editFile, editStaged, needsOverlay, resetOverlay, tree, navigate,
} from "../workspace/index.ts";
import { publish } from "../publications/index.ts";
import { readView } from "../../infrastructure/storage.ts";
import { scan, search } from "../search/index.ts";
import { authenticate, authorize, listWorkspaces } from "../access/index.ts";
import { clip } from "../../infrastructure/audit.ts";
import { registry, knownMethods } from "./manual.ts";
import { options } from "../../shared/pages.ts";
import { rpcLimit } from "../../shared/limits.ts";
import { ApiError, filePath, input, object } from "../../shared/validation.ts";

const db = new DatabaseSync(workerData.database, { timeout: 5000 });
db.exec("PRAGMA synchronous = FULL; PRAGMA temp_store = MEMORY");
resetOverlay(db, workerData.snapshot);

function checkpoint(rev: number) {
  db.prepare("UPDATE sessions SET base_rev=?, expires_at=? WHERE id=?")
    .run(Math.max(snapshot.baseRev, rev), Date.now() + workerData.ttl, workerData.sessionId);
  db.prepare("DELETE FROM session_staging WHERE session_id=?").run(workerData.sessionId);
  beforeCommit();
}

function beforeCommit() {
  if (performance.now() >= workerData.deadline || Atomics.compareExchange(workerData.gate, 0, 0, 1) !== 0) {
    throw new ApiError(408, "TIMEOUT");
  }
}
// Text loaded from CAS can fit as UTF-8 but overflow the RPC envelope once
// quotes, backslashes and control characters are escaped by JSON.stringify.
function checkTextSize(value: string) {
  let size = Buffer.byteLength(value) + 2;
  for (let i = 0; i < value.length && size <= rpcLimit; i++) {
    const byte = value.charCodeAt(i);
    if (byte === 34 || byte === 92) size++;
    else if (byte < 32) size += [8,9,10,12,13].includes(byte) ? 1 : 5;
  }
  if (size > rpcLimit) throw new ApiError(413,"RPC_LIMIT");
}

const reads = new Set(["workspaces","tree","ls","find","grep","search","outline","readSection",
  "readLines","read","readBase64","readAt","history","status","diff","ext"]);

function readLocation(method:string, args:unknown[]) {
  if (!reads.has(method) || ["workspaces","history","status"].includes(method) ||
      (method === "diff" && args.length < 2)) return {};
  let [ws,path] = args;
  if (["search","grep","find"].includes(method)) {
    const opts = args[1] as {workspace?:unknown;prefix?:unknown} | undefined;
    ws = opts?.workspace;
    path = opts?.prefix;
  }
  const location:{ws?:string;path?:string} = {};
  try {
    if (typeof ws === "string" && ws.isWellFormed()) {
      authorize(db,workerData.tokenId,ws,"read");
      location.ws = clip(ws,160);
      if (typeof path === "string" && path) location.path = clip(filePath(path),160);
    }
  } catch { /* Never include unverified inputs, or change dispatch behavior. */ }
  return location;
}

const port = parentPort!;
const snapshot = workerData.snapshot;
const runStart = snapshot.baseRev;
port.on("message", ({text,helper}: {text:string;helper:boolean}) => {
  let trace = {};
  try {
    const request = JSON.parse(text);
    if (helper) {
      trace = {method:"ext",read:true};
      const {workspace,path} = request;
      input(typeof workspace === "string" && typeof path === "string");
      const source = readView(db, () => {
        authenticate(db,workerData.tokenId);
        const {workspaceId} = authorize(db,workerData.tokenId,workspace,"read");
        try {
          if (!filePath(path).startsWith(".sdk/") || !path.endsWith(".js")) return null;
          trace = {...trace,ws:clip(workspace,160),path:clip(path,160)};
          const file = readFile(db,workspaceId,path,runStart);
          if (file.type === "binary" || file.size > helperLimit ||
              !db.prepare("SELECT 1 FROM sdk_trusted_versions WHERE workspace_id=? AND path=? AND version=?")
                .get(workspaceId,path,file.version)) return null;
          return readFileSync(join(blobsFor(db),file.hash),"utf8");
        } catch { return null; }
      });
      const outcome = source === null ? {ok:false,err:"LOAD_ERROR"} : {ok:true};
      port.postMessage({reply:JSON.stringify(source === null ? {helperError:true} : {source}),trace:{...trace,...outcome}});
      return;
    }
    object(request, ["method", "args", "undefinedAt"]);
    input(typeof request.method === "string" && Array.isArray(request.args));
    if (request.undefinedAt !== undefined) {
      input(Array.isArray(request.undefinedAt));
      let previous = -1;
      for (const i of request.undefinedAt) {
        input(Number.isSafeInteger(i) && i > previous && i < request.args.length && request.args[i] === null);
        request.args[i] = undefined;
        previous = i;
      }
    }
    if (knownMethods.has(request.method)) trace = {method:request.method,read:reads.has(request.method),
      ...readLocation(request.method,request.args)};
    const user = authenticate(db,workerData.tokenId);
    const { result, ...update } = dispatch(user, request.method, request.args);
    if (typeof result === "string") checkTextSize(result);
    const reply = JSON.stringify(result);
    if (Buffer.byteLength(reply) > rpcLimit) throw new ApiError(413, "RPC_LIMIT");
    const createdRev = "createdRev" in update ? update.createdRev : undefined;
    port.postMessage({ reply, ...update, trace:{...trace,ok:true,createdRev} });
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    port.postMessage({ trace:{...trace,ok:false,err:error.message}, status: error.status, error: error.message, details: error.details });
  }
});

function dispatch(user: ReturnType<typeof authenticate>, method: string, args: unknown[]) {
  const {routes,topics,manual} = registry(db,user);
  const route = routes.get(method);
  if (!route) {
    // Distinguish removed workspace access from a downgrade during a live run.
    if (typeof args[0] === "string" && ["publish","write","writeBase64","append","delete","edit","replaceSection","move"].includes(method))
      authorize(db,user.id,args[0],method === "publish" ? "publish" : "write");
    throw new ApiError(403,"FORBIDDEN");
  }
  if (route === "whoami") {
    input(!args.length);
    return { result: { name: user.name, role: user.role } };
  }
  if (route === "outline") {
    return { result: navigate(db,snapshot,user.id,method,args) };
  }
  if (method === "readAt") return { result: readAt(db,user.id,args) };
  if (route === "history") {
    input(args.length <= 1);
    const {limit,offset,data} = options(args[0],["rev"]);
    const rev = data.rev;
    if (rev !== undefined) {
      input(isRevision(rev));
      return { result: revisionDetails(db,user,rev,limit,offset) };
    }
    return { result: history(db,user,limit,offset) };
  }
  if (route === "find" || route === "grep") {
    input(args.length <= 2);
    return readView(db, () => ({ result: scan(db,user,snapshot,workerData.deadline,route,args[0],args[1]) }));
  }
  if (route === "search") {
    input(args.length <= 2);
    return readView(db, () => ({ result: search(db,user,args[0],args[1],snapshot) }));
  }
  if (route === "tree") {
    const [workspace, prefix, requestedDepth, opts] = args;
    input(typeof workspace === "string" && args.length <= 4);
    input(prefix == null || typeof prefix === "string");
    const depth = requestedDepth ?? (method === "ls" ? 1 : undefined);
    input(depth === undefined || (typeof depth === "number" && Number.isSafeInteger(depth) && depth > 0));
    const { workspaceId } = authorize(db, user.id, workspace, "read");
    return readView(db, () => {
      const overlay = needsOverlay(db,snapshot);
      const { files: items, ...rest } = tree(db, workspaceId, {
        ...options(opts), prefix: prefix ? filePath(prefix) : "", depth,
      }, overlay);
      return { result: { items, ...rest } };
    });
  }
  if (method === "discard" || method === "refresh") {
    input(!args.length);
    if (method === "refresh") {
      if (snapshot.changes.size) throw new ApiError(409, "STAGING_NOT_EMPTY");
      snapshot.baseRev = headRevision(db);
    }
    snapshot.changes.clear();
    resetOverlay(db, snapshot);
    return { result: { base_rev: snapshot.baseRev }, reset: snapshot.baseRev };
  }
  if (method === "diff" && args.length >= 2) {
    return { result: diff(db, snapshot, user.id, args, workerData.deadline) };
  }
  if (method === "status" || method === "diff") {
    input(args.length <= 1);
    return readView(db, () => ({ result: status(db,snapshot,user.id,args[0]) }));
  }
  if (method === "rebase") {
    input(!args.length);
    return readView(db, () => rebase(db,snapshot,user.id), "overlay");
  }
  if (method === "unstage") return readView(db, () => unstage(db,snapshot,user.id,args), "overlay");
  if (route === "publish") {
    input(args.length >= 2 && args.length <= 4);
    const [workspace,path,title,opts = {}] = args;
    object(opts, ["idempotencyKey"]);
    const data = {workspace,path,title,rev:snapshot.baseRev,idempotencyKey:opts.idempotencyKey};
    return {result:publish(db,user.id,data,{snapshot,beforeCommit})};
  }
  if (route === "commit" || route === "rollback") {
    let result, createdRev;
    if (method === "commit") {
      input(args.length === 1 || args.length === 2);
      const opts = args[1] === undefined ? {} : args[1];
      object(opts, ["idempotencyKey"]);
      ({result,createdRev} = commit(db, snapshot, user.id, args[0], checkpoint, opts.idempotencyKey));
    } else {
      if (user.role !== "admin") throw new ApiError(403,"FORBIDDEN");
      if (snapshot.changes.size) throw new ApiError(409,"STAGING_NOT_EMPTY");
      input(args.length === 1 || args.length === 2);
      const opts = args[1] === undefined ? {} : args[1];
      object(opts, ["workspace"]);
      result = rollback(db, user.id, {
        targetRev: args[0], expectedHead: snapshot.baseRev, workspace: opts.workspace,
      }, checkpoint);
      createdRev = result.rev;
    }
    snapshot.baseRev = Math.max(snapshot.baseRev, result.rev);
    snapshot.changes.clear();
    resetOverlay(db, snapshot);
    return { result, createdRev, committed: snapshot.baseRev,
      probeWorkspaces: createdRev === undefined ? [] : probeWorkspaces(db,createdRev) };
  }
  if (route === "edit") {
    return editStaged(db, snapshot, user.id, method, args, workerData.maxBytes);
  }
  if (route === "files") {
    return editFile(db, snapshot, user.id, method, args, workerData.maxBytes);
  }
  input(args.length <= 1);
  if (route === "help") {
    if (args[0] === undefined) return { result: manual };
    input(typeof args[0] === "string" && topics.has(args[0]));
    return { result: topics.get(args[0]) };
  }
  input(route === "workspaces");
  const { limit, offset } = options(args[0]);
  return { result: listWorkspaces(db, user, limit, offset) };
}
