// Trusted server-side RPC handler, not the process executing guest code.
// One connection per active run, opened lazily.
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { headRevision } from "./revisions.ts";
import { diff, status } from "./status.ts";
import { commit } from "./commit.ts";
import { editFile, resetOverlay } from "./staging.ts";
import { search } from "./search.ts";
import { tree } from "./files.ts";
import { authenticate, authorize, listWorkspaces } from "./access.ts";
import { navigate } from "./markdown.ts";
import { help, manual } from "./manual.ts";
import { options } from "./pages.ts";
import { outputLimit, rpcLimit } from "./protocol.ts";
import { ApiError, filePath, input, object } from "./validation.ts";

const db = new DatabaseSync(workerData.database, { timeout: 5000 });
db.exec("PRAGMA synchronous = FULL; PRAGMA temp_store = MEMORY");
resetOverlay(db, workerData.snapshot);

function beforeCommit() {
  if (performance.now() >= workerData.deadline || Atomics.compareExchange(workerData.gate, 0, 0, 1) !== 0) {
    throw new ApiError(408, "TIMEOUT");
  }
}
const port = parentPort!;
const snapshot = workerData.snapshot;
port.on("message", (text: string) => {
  try {
    const user = authenticate(db, workerData.tokenId);
    const request = JSON.parse(text);
    object(request, ["method", "args"]);
    input(typeof request.method === "string" && Array.isArray(request.args));
    const { result, ...update } = dispatch(user, request.method, request.args);
    const reply = JSON.stringify(result);
    if (Buffer.byteLength(reply) > rpcLimit) throw new ApiError(413, "RPC_LIMIT");
    port.postMessage({ reply, ...update });
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    port.postMessage({ status: error.status, error: error.message, details: error.details });
  }
});

function dispatch(user: ReturnType<typeof authenticate>, method: string, args: unknown[]) {
  if (["outline","readSection","readLines"].includes(method)) {
    return { result: navigate(db,snapshot,user.id,method,args) };
  }
  if (method === "search") {
    input(args.length <= 2);
    db.exec("BEGIN");
    try {
      return { result: search(db, user, args[0], args[1], snapshot) };
    } finally { db.exec("ROLLBACK"); }
  }
  if (method === "tree" || method === "ls") {
    const [workspace, prefix, requestedDepth, opts] = args;
    input(typeof workspace === "string" && args.length <= 4);
    input(prefix == null || typeof prefix === "string");
    const depth = requestedDepth ?? (method === "ls" ? 1 : undefined);
    input(depth === undefined || (typeof depth === "number" && Number.isSafeInteger(depth) && depth > 0));
    const { workspaceId } = authorize(db, user.id, workspace, "read");
    db.exec("BEGIN");
    try {
      const overlay = snapshot.changes.size > 0 || snapshot.baseRev !== headRevision(db);
      const { files: items, ...rest } = tree(db, workspaceId, {
        ...options(opts), prefix: prefix ? filePath(prefix) : "", depth,
      }, overlay);
      return { result: { items, ...rest } };
    } finally { db.exec("ROLLBACK"); }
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
    db.exec("BEGIN");
    try {
      return { result: status(db, snapshot, user.id, args[0]) };
    } finally { db.exec("ROLLBACK"); }
  }
  if (method === "commit") {
    input(args.length === 1);
    const result = commit(db, snapshot, user.id, args[0], beforeCommit);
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
    if (!args.length) return { result: manual };
    input(typeof args[0] === "string" && Object.hasOwn(help,args[0]));
    return { result: help[args[0]] };
  }
  input(method === "workspaces");
  const { limit, offset } = options(args[0]);
  const { workspaces: items, ...page } = listWorkspaces(db, user, limit, offset, outputLimit - 128);
  return { result: { items, ...page } };
}
