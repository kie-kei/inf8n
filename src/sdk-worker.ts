// Trusted server-side RPC handler, not the process executing guest code.
// One connection per active run, opened lazily.
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { headRevision } from "./revisions.ts";
import { diff, status } from "./status.ts";
import { commit } from "./commit.ts";
import { editFile, resetOverlay } from "./staging.ts";
import { listWorkspaces } from "./access.ts";
import { manual } from "./manual.ts";
import { outputLimit } from "./protocol.ts";
import { ApiError, input, object } from "./validation.ts";

const db = new DatabaseSync(workerData.database, { timeout: 5000 });
db.exec("PRAGMA synchronous = FULL; PRAGMA temp_store = MEMORY");
resetOverlay(db, workerData.snapshot);

function beforeCommit() {
  if (performance.now() >= workerData.deadline || Atomics.compareExchange(workerData.gate, 0, 0, 1) !== 0) {
    throw new ApiError(408, "TIMEOUT");
  }
}
const active = db.prepare("SELECT id, role FROM active_tokens WHERE id = ?");
const port = parentPort!;
port.on("message", (text: string) => {
  try {
    const owner = active.get(workerData.tokenId);
    if (!owner) throw new ApiError(401, "UNAUTHORIZED");
    const request = JSON.parse(text);
    object(request, ["method", "args"]);
    const { method, args } = request;
    input(Array.isArray(args));
    const user = { id: Number(owner.id), role: String(owner.role) };
    if (method === "discard" || method === "refresh") {
      input(!args.length);
      const snapshot = workerData.snapshot;
      if (method === "refresh") {
        if (snapshot.changes.size) throw new ApiError(409, "STAGING_NOT_EMPTY");
        snapshot.baseRev = headRevision(db);
      }
      snapshot.changes.clear();
      resetOverlay(db, snapshot);
      port.postMessage({ reply: JSON.stringify({ base_rev: snapshot.baseRev }), reset: snapshot.baseRev });
      return;
    }
    if (method === "diff" && args.length >= 2) {
      port.postMessage({ reply: JSON.stringify(diff(db, workerData.snapshot, user.id, args)) });
      return;
    }
    if (method === "status" || method === "diff") {
      input(args.length <= 1);
      db.exec("BEGIN");
      try {
        const result = status(db, workerData.snapshot, user.id, args[0]);
        port.postMessage({ reply: JSON.stringify(result) });
      } finally { db.exec("ROLLBACK"); }
      return;
    }
    if (method === "commit") {
      input(args.length === 1);
      const result = commit(db, workerData.snapshot, user.id, args[0], beforeCommit);
      workerData.snapshot.baseRev = result.rev;
      workerData.snapshot.changes.clear();
      resetOverlay(db, workerData.snapshot);
      port.postMessage({ reply: JSON.stringify(result), committed: result.rev });
      return;
    }
    if (typeof method === "string" && ["read", "write", "readBase64", "writeBase64", "append", "delete"].includes(method)) {
      const { result, entry, removed } = editFile(db, workerData.snapshot, user.id, method, args);
      port.postMessage({ reply: JSON.stringify(result), entry, removed });
      return;
    }
    port.postMessage({ reply: JSON.stringify(dispatch(user, request)) });
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    port.postMessage({ status: error.status, error: error.message, details: error.details });
  }
});

function dispatch(user: { id: number; role: string }, request: unknown) {
  object(request, ["method", "args"]);
  const { method, args } = request;
  input(Array.isArray(args) && args.length <= 1);
  if (method === "help") {
    if (!args.length) return manual;
    input(args[0] === "workspaces");
    return "sdk.workspaces({limit, offset}): visible workspaces ordered by name. Limit 1–500 (default 100). Start at offset 0. Read items and repeat with nextOffset until it is null.";
  }
  input(method === "workspaces");
  const opts = args.length ? args[0] : {};
  object(opts, ["limit", "offset"]);
  const { limit = 100, offset = 0 } = opts;
  input(typeof limit === "number" && Number.isInteger(limit) && limit >= 1 && limit <= 500);
  input(typeof offset === "number" && Number.isSafeInteger(offset) && offset >= 0);
  // Leave room for the result envelope so a whole page can be returned directly.
  const { workspaces: items, ...page } = listWorkspaces(db, user, limit, offset, outputLimit - 128);
  return { items, ...page };
}
