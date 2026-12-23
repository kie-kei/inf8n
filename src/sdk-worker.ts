// Trusted server-side RPC handler, not the process executing guest code.
// One read-only SQLite connection per active SDK user, opened lazily.
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { listWorkspaces } from "./access.ts";
import { manual } from "./manual.ts";
import { outputLimit } from "./protocol.ts";
import { ApiError, input, object } from "./validation.ts";

const db = new DatabaseSync(workerData.database, { readOnly: true });
const user = db.prepare("SELECT id, role FROM active_tokens WHERE id = ?");
const port = parentPort!;
port.on("message", (text: string) => {
  try {
    const owner = user.get(workerData.tokenId);
    if (!owner) throw new ApiError(401, "UNAUTHORIZED");
    const result = dispatch({ id: Number(owner.id), role: String(owner.role) }, JSON.parse(text));
    port.postMessage({ reply: JSON.stringify(result) });
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    port.postMessage({ status: error.status, error: error.message });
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
