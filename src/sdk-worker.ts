// Trusted server-side RPC handler, not the process executing guest code.
// One connection per active run, opened lazily.
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { history, isRevision, readAt, revisionDetails, rollback } from "./modules/workspace/history.ts";
import { headRevision } from "./modules/workspace/revisions.ts";
import { diff, status } from "./modules/workspace/status.ts";
import { publish } from "./publications.ts";
import { commit } from "./modules/workspace/commit.ts";
import { editFile, needsOverlay, resetOverlay } from "./modules/workspace/staging.ts";
import { readView } from "./infrastructure/storage.ts";
import { search } from "./search.ts";
import { tree } from "./modules/workspace/files.ts";
import { authenticate, authorize, listWorkspaces } from "./modules/access/index.ts";
import { navigate } from "./modules/workspace/markdown.ts";
import { help, manual } from "./manual.ts";
import { options } from "./shared/pages.ts";
import { rpcLimit } from "./shared/limits.ts";
import { ApiError, filePath, input, object } from "./shared/validation.ts";

const db = new DatabaseSync(workerData.database, { timeout: 5000 });
db.exec("PRAGMA synchronous = FULL; PRAGMA temp_store = MEMORY");
resetOverlay(db, workerData.snapshot);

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

const port = parentPort!;
const snapshot = workerData.snapshot;
port.on("message", (text: string) => {
  try {
    const user = authenticate(db, workerData.tokenId);
    const request = JSON.parse(text);
    object(request, ["method", "args", "lastUndefined"]);
    input(typeof request.method === "string" && Array.isArray(request.args));
    if (request.lastUndefined !== undefined) {
      input(request.lastUndefined === true && request.args.at(-1) === null);
      request.args[request.args.length-1] = undefined;
    }
    const { result, ...update } = dispatch(user, request.method, request.args);
    if (typeof result === "string") checkTextSize(result);
    const reply = JSON.stringify(result);
    if (Buffer.byteLength(reply) > rpcLimit) throw new ApiError(413, "RPC_LIMIT");
    port.postMessage({ reply, ...update });
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    port.postMessage({ status: error.status, error: error.message, details: error.details });
  }
});

function dispatch(user: ReturnType<typeof authenticate>, method: string, args: unknown[]) {
  if (method === "whoami") {
    input(!args.length);
    return { result: { name: user.name, role: user.role } };
  }
  if (["outline","readSection","readLines"].includes(method)) {
    return { result: navigate(db,snapshot,user.id,method,args) };
  }
  if (method === "readAt") return { result: readAt(db,user.id,args) };
  if (method === "history") {
    input(args.length <= 1);
    const {limit,offset,data} = options(args[0],["rev"]);
    const rev = data.rev;
    if (rev !== undefined) {
      input(isRevision(rev));
      return { result: revisionDetails(db,user,rev,limit,offset) };
    }
    return { result: history(db,user,limit,offset) };
  }
  if (method === "search") {
    input(args.length <= 2);
    return readView(db, () => ({ result: search(db,user,args[0],args[1],snapshot) }));
  }
  if (method === "tree" || method === "ls") {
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
    return { result: diff(db, snapshot, user.id, args) };
  }
  if (method === "status" || method === "diff") {
    input(args.length <= 1);
    return readView(db, () => ({ result: status(db,snapshot,user.id,args[0]) }));
  }
  if (method === "publish") {
    input(args.length === 2 || args.length === 3);
    const [workspace,path,title] = args;
    const data = {workspace,path,title,rev:snapshot.baseRev};
    return {result:publish(db,user.id,data,{snapshot,beforeCommit})};
  }
  if (method === "commit" || method === "rollback") {
    let result;
    if (method === "commit") {
      input(args.length === 1);
      result = commit(db, snapshot, user.id, args[0], beforeCommit);
    } else {
      if (user.role !== "admin") throw new ApiError(403,"FORBIDDEN");
      if (snapshot.changes.size) throw new ApiError(409,"STAGING_NOT_EMPTY");
      input(args.length === 1 || args.length === 2);
      const opts = args[1] === undefined ? {} : args[1];
      object(opts, ["workspace"]);
      result = rollback(db, user.id, {
        targetRev: args[0], expectedHead: snapshot.baseRev, workspace: opts.workspace,
      }, beforeCommit);
    }
    snapshot.baseRev = result.rev;
    snapshot.changes.clear();
    resetOverlay(db, snapshot);
    return { result, committed: result.rev };
  }
  if (["read", "write", "readBase64", "writeBase64", "append", "delete"].includes(method)) {
    return editFile(db, snapshot, user.id, method, args, workerData.maxBytes);
  }
  input(args.length <= 1);
  if (method === "help") {
    if (args[0] === undefined) return { result: manual };
    input(typeof args[0] === "string" && Object.hasOwn(help,args[0]));
    return { result: help[args[0]] };
  }
  input(method === "workspaces");
  const { limit, offset } = options(args[0]);
  return { result: listWorkspaces(db, user, limit, offset) };
}
