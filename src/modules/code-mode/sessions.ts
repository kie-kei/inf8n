import { clip, validSession, type AuditEntry } from "../../infrastructure/audit.ts";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { authenticate, workspaceRows } from "../access/index.ts";
import { probeQueue, probeWorkspaces } from "./probes.ts";
import { registerHelpers, selectHelpers, type PreviewHelper } from "./helpers.ts";
import { execute } from "./execution.ts";
import { sourceLimit } from "../../shared/limits.ts";
import { ApiError, input, object } from "../../shared/validation.ts";
import { headRevision, key, charge, type Entry, type Snapshot } from "../workspace/index.ts";
import { receiptTTL } from "../../infrastructure/idempotency.ts";
import { transaction } from "../../infrastructure/storage.ts";
import { registry } from "./manual.ts";

type Viewer = ReturnType<typeof authenticate>;

function preview(db: DatabaseSync, user: Viewer, session_id: string, base_rev: number) {
  const workspaces: {name:string;access:string;publish:boolean;sdk:boolean}[] = [];
  const tree: { workspace: string; path: string }[] = [];
  const result = { session_id, base_rev, manual: registry(db,user).manual, workspaces,
    helpers: undefined as PreviewHelper[] | undefined, tree, truncated: false };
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
  const helpers = selectHelpers(db,user);
  result.truncated = helpers.truncated;
  if (helpers.metadata.length) {
    const header = Buffer.byteLength(',"helpers":[]');
    const first = Buffer.byteLength(JSON.stringify(helpers.metadata[0]));
    if (remaining < header + first) return { ...result, truncated: true };
    remaining -= header;
    result.helpers = [];
    for (const item of helpers.metadata) if (!append(result.helpers,item)) return result;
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

export function codeMode(db: DatabaseSync, dataDir: string, previewTask: boolean) {
  const maxRuns = budget("INF8N_MAX_CONCURRENT_RUNS",2);
  if (!/^\d+$/.test(process.env.INF8N_MAX_CONCURRENT_RUNS ?? "2") || maxRuns > 64)
    throw new Error("Invalid INF8N_MAX_CONCURRENT_RUNS");
  const maxBytes = budget("INF8N_MAX_STAGING_BYTES", 32 * 1024 * 1024);
  const maxSessions = budget("INF8N_MAX_SESSIONS", 256);
  registerHelpers(db);
  const probes = probeQueue(db,dataDir);
  const ttl = 24 * 60 * 60 * 1000;
  const activeRuns = new Map<string, { currentBytes: number }>();
  const active = db.prepare("SELECT 1 FROM active_tokens WHERE id = ?");
  function inactive(column: "id" | "session_id") {
    const ids = [...activeRuns.keys()];
    const condition = ids.length ? column+" NOT IN ("+ids.map(()=>"?").join(",")+")" : "1";
    return {condition,ids};
  }
  function sweep() {
    const now = Date.now();
    const {condition,ids} = inactive("id");
    db.prepare(`DELETE FROM sessions WHERE ${condition}
      AND (expires_at <= ? OR token_id NOT IN (SELECT id FROM active_tokens))`)
      .run(...ids,now);
    db.prepare(`DELETE FROM idempotency_keys WHERE created_at <= ?
      OR token_id NOT IN (SELECT id FROM active_tokens)`).run(now - receiptTTL);
  }
  function usage() {
    const sum = `SELECT sum(128 + octet_length(workspace) + octet_length(path)
      + coalesce(octet_length(bytes),0)) AS n FROM session_staging`;
    // A local grant update can delete persisted drafts during a run.
    const {condition,ids} = inactive("session_id");
    let total = Number(db.prepare(sum + " WHERE "+condition).get(...ids)!.n);
    const persisted = db.prepare(sum + " WHERE session_id=?");
    for (const [sid, run] of activeRuns) total += Math.max(Number(persisted.get(sid)!.n), run.currentBytes);
    return total;
  }
  sweep();
  const timer = setInterval(sweep, 60_000).unref();

  function start(user: Viewer, data: unknown, log: AuditEntry) {
    object(data, ["task"]);
    let task: string | undefined;
    if (data.task !== undefined) {
      input(typeof data.task === "string" && data.task.isWellFormed() && !/\p{Cc}/u.test(data.task));
      task = data.task.trim();
      input(task && [...task].length <= 512);
      log.taskPresent = true;
      log.taskBytes = Buffer.byteLength(task);
      if (previewTask) log.taskPreview = clip(task,128);
    }
    sweep();
    const opened = transaction(db, () => {
      if (Number(db.prepare("SELECT count(*) AS n FROM sessions").get()!.n) >= maxSessions)
        throw new ApiError(429, "SESSION_LIMIT");
      const id = randomUUID();
      const result = preview(db, user, id, headRevision(db));
      db.prepare("INSERT INTO sessions(id,token_id,base_rev,task,expires_at) VALUES(?,?,?,?,?)")
        .run(id, user.id, result.base_rev, task ?? null, Date.now() + ttl);
      return result;
    });
    log.sessionId = opened.session_id;
    return opened;
  }

  async function run(user: Viewer, data: unknown, signal: AbortSignal, log: AuditEntry) {
    object(data, ["session_id", "code"]);
    const { session_id, code } = data;
    input(typeof session_id === "string" && typeof code === "string" && code.isWellFormed());
    log.sourceBytes = Buffer.byteLength(code);
    const session = validSession(session_id) && db.prepare("SELECT * FROM sessions WHERE id=?").get(session_id);
    if (session && session.token_id === user.id) log.sessionId = session_id;
    if (log.sourceBytes > sourceLimit) throw new ApiError(413, "SOURCE_LIMIT");
    const busy = activeRuns.has(session_id);
    const expired = session && !busy && Number(session.expires_at) <= Date.now();
    if (!session || session.token_id !== user.id || expired) {
      if (expired) db.prepare("DELETE FROM sessions WHERE id=?").run(session_id);
      throw new ApiError(410, "SESSION_EXPIRED");
    }
    if (busy) throw new ApiError(409, "SESSION_BUSY");
    if (activeRuns.size >= maxRuns) throw new ApiError(503, "SERVER_BUSY");
    const snapshot: Snapshot = { baseRev: Number(session.base_rev), changes: new Map() };
    let bytes = 0;
    for (const row of db.prepare(`SELECT workspace_id AS workspaceId, workspace, path, type, bytes,
      unresolved_conflict AS unresolvedConflict, conflict_reason AS conflictReason,
      conflict_base_version AS conflictBaseVersion FROM session_staging WHERE session_id=?`).iterate(session_id)) {
      const entry = { ...row, unresolvedConflict: !!row.unresolvedConflict } as unknown as Entry;
      snapshot.changes.set(key(entry), entry);
      bytes += charge(entry);
    }
    const helpers = selectHelpers(db,user,snapshot.baseRev).items;
    const reservation = { currentBytes: bytes };
    activeRuns.set(session_id, reservation);
    const save = () => transaction(db, () => {
      if (!active.get(user.id) || !db.prepare("UPDATE sessions SET base_rev=?, expires_at=? WHERE id=?")
        .run(snapshot.baseRev, Date.now() + ttl, session_id).changes) return;
      db.prepare("DELETE FROM session_staging WHERE session_id=?").run(session_id);
      const insert = db.prepare(`INSERT INTO session_staging(session_id,workspace_id,workspace,path,type,bytes,
        unresolved_conflict,conflict_reason,conflict_base_version) SELECT ?,?,?,?,?,?,?,?,?
        WHERE ? OR NOT EXISTS (SELECT 1 FROM workspaces WHERE id=?)
          OR (EXISTS (SELECT 1 FROM workspace_grants WHERE token_id=? AND workspace_id=? AND access='rw')
            AND (NOT (? = '.sdk' OR ? GLOB '.sdk/*')
              OR EXISTS (SELECT 1 FROM token_capabilities WHERE token_id=? AND workspace_id=? AND capability='sdk')))`);
      for (const e of snapshot.changes.values()) insert.run(session_id, e.workspaceId, e.workspace,
        e.path, e.type, e.bytes, Number(!!e.unresolvedConflict), e.conflictReason ?? null, e.conflictBaseVersion ?? null,
        Number(user.role === "admin"), e.workspaceId, user.id, e.workspaceId, e.path, e.path, user.id, e.workspaceId);
    });
    try {
      const result = await execute(dataDir, code, signal, log, probes.probe, helpers, { sessionId: session_id, ttl, methods: [...registry(db,user).routes.keys()], database: db.location(), tokenId: user.id, snapshot, maxBytes },
        update => {
          if ("rebased" in update) {
            snapshot.baseRev = update.rebased.baseRev;
            for (const entry of update.rebased.entries) snapshot.changes.set(key(entry),entry);
          } else if ("updates" in update) {
            for (const change of update.updates) {
              const id = "entry" in change ? key(change.entry) : change.removed;
              bytes -= charge(snapshot.changes.get(id));
              if ("entry" in change) {
                bytes += charge(change.entry);
                snapshot.changes.set(id, change.entry);
              } else snapshot.changes.delete(id);
            }
          } else {
            bytes = 0;
            snapshot.changes.clear();
            if ("committed" in update) {
              snapshot.baseRev = update.committed;
            } else snapshot.baseRev = update.reset;
          }
          reservation.currentBytes = bytes;
          if (usage() > maxBytes) {
            sweep();
            if (usage() > maxBytes) throw new ApiError(413, "STAGING_LIMIT");
          }
        });
      save();
      return result;
    } catch (error) {
      if (error instanceof ApiError && error.message === "OCC_CONFLICT" && error.details?.conflicts) save();
      throw error;
    } finally {
      activeRuns.delete(session_id);
      if (db.isOpen) {
        if (!active.get(user.id)) db.prepare("DELETE FROM sessions WHERE id=?").run(session_id);
        else db.prepare("UPDATE sessions SET expires_at=? WHERE id=?").run(Date.now() + ttl, session_id);
      }
    }
  }
  return { start, run, probe:probes.probe,
    probeRevision: (rev:number) => probes.probe(probeWorkspaces(db,rev),rev),
    async close() {
      clearInterval(timer);
      await probes.close();
    },
  };
}
