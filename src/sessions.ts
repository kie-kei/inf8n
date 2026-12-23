import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { authenticate, listWorkspaces } from "./access.ts";
import { execute } from "./execution.ts";
import { outputLimit, sourceLimit } from "./protocol.ts";
import { ApiError, input, object } from "./validation.ts";
import { headRevision } from "./revisions.ts";

const manual = `Pass session_id and a JavaScript async function body to run. Use return for JSON results; console.log/warn/error go to stdout. Each run has fresh globals. No imports, host APIs or network.
SDK methods are synchronous. sdk.workspaces({limit:100, offset:0}) returns {items, truncated, nextOffset}; start at offset 0, not after this preview. sdk.help() lists topics. Limits: 10 s, 32 MiB guest, 128 KiB source, 1 MiB output.`;

type Viewer = ReturnType<typeof authenticate>;

function preview(db: DatabaseSync, user: Viewer, session_id: string, base_rev: number) {
  const page = listWorkspaces(db, user);
  const workspaces: typeof page.workspaces = [];
  const tree: { workspace: string; path: string }[] = [];
  const result = { session_id, base_rev, manual, workspaces, tree, truncated: page.truncated };
  let remaining = 16384 - Buffer.byteLength(JSON.stringify(result));
  function append<T>(list: T[], item: T) {
    remaining -= Buffer.byteLength(JSON.stringify(item)) + (list.length ? 1 : 0);
    if (remaining < 0) result.truncated = true;
    else list.push(item);
    return remaining >= 0;
  }
  for (const ws of page.workspaces) {
    if (!append(workspaces, ws)) return result;
  }
  const paths = db.prepare(`
    SELECT path FROM current_files WHERE workspace_id = (SELECT id FROM workspaces WHERE name = ?)
    ORDER BY path LIMIT 101
  `);
  for (const ws of workspaces) {
    for (const row of paths.iterate(ws.name)) {
      if (tree.length === 100) {
        result.truncated = true;
        return result;
      }
      if (!append(tree, { workspace: ws.name, path: String(row.path) })) return result;
    }
  }
  return result;
}

function dispatch(db: DatabaseSync, user: Viewer, request: unknown) {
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

function budget(name: string, fallback: number) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error("Invalid " + name);
  return value;
}

export function codeMode(db: DatabaseSync, dataDir: string) {
  const maxSessions = budget("INF8N_MAX_SESSIONS", 256);
  const ttl = budget("INF8N_SESSION_TTL_MS", 24 * 60 * 60 * 1000);
  let running = 0;
  const sessions = new Map<string, { tokenId: number; baseRev: number; expires: number; busy: boolean }>();
  const active = db.prepare("SELECT 1 FROM active_tokens WHERE id = ?");
  function sweep() {
    const now = performance.now();
    for (const [id, session] of sessions) {
      if (!session.busy && (session.expires <= now || !active.get(session.tokenId))) sessions.delete(id);
    }
  }
  const timer = setInterval(sweep, Math.min(ttl, 60_000)).unref();

  function start(user: Viewer) {
    sweep();
    if (sessions.size >= maxSessions) throw new ApiError(429, "SESSION_LIMIT");
    const id = randomUUID();
    const baseRev = headRevision(db);
    const result = preview(db, user, id, baseRev);
    sessions.set(id, { tokenId: user.id, baseRev, expires: performance.now() + ttl, busy: false });
    return result;
  }

  async function run(user: Viewer, data: unknown, signal: AbortSignal) {
    object(data, ["session_id", "code"]);
    const { session_id, code } = data;
    input(typeof session_id === "string" && typeof code === "string" && code.isWellFormed());
    if (Buffer.byteLength(code) > sourceLimit) throw new ApiError(413, "SOURCE_LIMIT");
    const session = sessions.get(session_id);
    if (!session || session.tokenId !== user.id || (!session.busy && session.expires <= performance.now())) {
      throw new ApiError(410, "SESSION_EXPIRED");
    }
    if (session.busy) throw new ApiError(409, "SESSION_BUSY");
    if (running >= 2) throw new ApiError(503, "SERVER_BUSY");
    session.busy = true;
    running++;
    try {
      return await execute(dataDir, code, signal, request => {
        if (!active.get(user.id)) throw new ApiError(401, "UNAUTHORIZED");
        return dispatch(db, user, request);
      });
    } finally {
      running--;
      session.busy = false;
      session.expires = performance.now() + ttl;
      if (!db.isOpen || !active.get(user.id)) sessions.delete(session_id);
    }
  }
  return { start, run, close: () => clearInterval(timer) };
}
