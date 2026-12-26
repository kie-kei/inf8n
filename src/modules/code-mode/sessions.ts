import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { authenticate, workspaceRows } from "../access/index.ts";
import { execute } from "./execution.ts";
import { sourceLimit } from "../../shared/limits.ts";
import { ApiError, input, object } from "../../shared/validation.ts";
import { headRevision, key, type Entry, type Snapshot } from "../workspace/index.ts";
import { readView } from "../../infrastructure/storage.ts";
import { registry } from "./manual.ts";

type Viewer = ReturnType<typeof authenticate>;

function preview(db: DatabaseSync, user: Viewer, session_id: string, base_rev: number) {
  const workspaces: {name:string;access:string;publish:boolean}[] = [];
  const tree: { workspace: string; path: string }[] = [];
  const result = { session_id, base_rev, manual: registry(db,user).manual, workspaces, tree, truncated: false };
  let remaining = 16384 - Buffer.byteLength(JSON.stringify(result));
  function append<T>(list: T[], item: T) {
    remaining -= Buffer.byteLength(JSON.stringify(item)) + (list.length ? 1 : 0);
    if (remaining < 0) result.truncated = true;
    else list.push(item);
    return remaining >= 0;
  }
  for (const ws of workspaceRows(db,user)) {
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

function budget(name: string, fallback: number) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error("Invalid " + name);
  return value;
}

function charge(entry?: Entry) {
  return entry ? 128 + Buffer.byteLength(entry.workspace) + Buffer.byteLength(entry.path) + (entry.bytes?.length ?? 0) : 0;
}

export function codeMode(db: DatabaseSync, dataDir: string) {
  const maxBytes = budget("INF8N_MAX_STAGING_BYTES", 32 * 1024 * 1024);
  const maxSessions = budget("INF8N_MAX_SESSIONS", 256);
  const ttl = 24 * 60 * 60 * 1000;
  let running = 0;
  const sessions = new Map<string, { task?: string; tokenId: number; snapshot: Snapshot; reserved: number; expires: number; busy: boolean }>();
  const active = db.prepare("SELECT 1 FROM active_tokens WHERE id = ?");
  function sweep() {
    const now = Date.now();
    for (const [id, session] of sessions) {
      if (!session.busy && (session.expires <= now || !active.get(session.tokenId))) sessions.delete(id);
    }
  }
  const timer = setInterval(sweep, 60_000).unref();

  function start(user: Viewer, data: unknown) {
    object(data, ["task"]);
    let task: string | undefined;
    if (data.task !== undefined) {
      input(typeof data.task === "string" && data.task.isWellFormed() && !/\p{Cc}/u.test(data.task));
      task = data.task.trim();
      input(task && [...task].length <= 512);
    }
    sweep();
    if (sessions.size >= maxSessions) throw new ApiError(429, "SESSION_LIMIT");
    const id = randomUUID();
    const result = readView(db, () => preview(db, user, id, headRevision(db)));
    const baseRev = result.base_rev;
    sessions.set(id, { task, tokenId: user.id, snapshot: { baseRev, changes: new Map() }, reserved: 0, expires: Date.now() + ttl, busy: false });
    return result;
  }

  async function run(user: Viewer, data: unknown, signal: AbortSignal) {
    object(data, ["session_id", "code"]);
    const { session_id, code } = data;
    input(typeof session_id === "string" && typeof code === "string" && code.isWellFormed());
    if (Buffer.byteLength(code) > sourceLimit) throw new ApiError(413, "SOURCE_LIMIT");
    const session = sessions.get(session_id);
    if (!session || session.tokenId !== user.id || (!session.busy && session.expires <= Date.now())) {
      throw new ApiError(410, "SESSION_EXPIRED");
    }
    if (session.busy) throw new ApiError(409, "SESSION_BUSY");
    if (running >= 2) throw new ApiError(503, "SERVER_BUSY");
    let checkpointBytes = session.reserved;
    let bytes = checkpointBytes;
    session.busy = true;
    running++;
    const snapshot = { ...session.snapshot, changes: new Map(session.snapshot.changes) };
    try {
      const result = await execute(dataDir, code, signal, { methods: [...registry(db,user).routes.keys()], database: db.location(), tokenId: user.id, snapshot, maxBytes },
        update => {
          if ("entry" in update || "removed" in update) {
            const id = "entry" in update ? key(update.entry) : update.removed;
            bytes -= charge(snapshot.changes.get(id));
            if ("entry" in update) {
              bytes += charge(update.entry);
              snapshot.changes.set(id, update.entry);
            } else snapshot.changes.delete(id);
          } else {
            bytes = 0;
            snapshot.changes.clear();
            if ("committed" in update) {
              checkpointBytes = 0;
              snapshot.baseRev = update.committed;
              session.snapshot = { baseRev: update.committed, changes: new Map() };
            } else snapshot.baseRev = update.reset;
          }
          // Keep the old reservation until this run can no longer roll back to it.
          session.reserved = Math.max(bytes, checkpointBytes);
          let total = 0;
          for (const other of sessions.values()) total += other.reserved;
          if (total > maxBytes) {
            sweep();
            if ([...sessions.values()].reduce((sum, s) => sum + s.reserved, 0) > maxBytes) {
              throw new ApiError(413, "STAGING_LIMIT");
            }
          }
        });
      checkpointBytes = bytes;
      session.snapshot = snapshot;
      return result;
    } catch (error) {
      if (error instanceof ApiError && error.message === "OCC_CONFLICT" && error.details?.conflicts) {
        checkpointBytes = bytes;
        session.snapshot = snapshot;
      }
      throw error;
    } finally {
      session.reserved = checkpointBytes;
      running--;
      session.busy = false;
      session.expires = Date.now() + ttl;
      if (!db.isOpen || !active.get(user.id)) sessions.delete(session_id);
    }
  }
  return { start, run, close: () => clearInterval(timer) };
}
