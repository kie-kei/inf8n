import type { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { headRevision } from "./revisions.ts";
import { isUtf8 } from "node:buffer";
import { blobsFor } from "../../infrastructure/cas.ts";
import { join } from "node:path";
import { authorize, checkPathPolicy } from "../access/index.ts";
import { checkPathConflicts, latestFile, fileType } from "./files.ts";
import { ApiError, filePath, input, object } from "../../shared/validation.ts";
import { rpcLimit } from "../../shared/limits.ts";

export type ConflictReason = "modified" | "deleted" | "recreated" | "path_conflict" | "workspace_replaced";
export interface Entry {
  unresolvedConflict?: boolean;
  conflictReason?: ConflictReason | null;
  conflictBaseVersion?: number | null;
  workspace: string;
  workspaceId: number;
  path: string;
  type: string | null;
  bytes: Uint8Array | null;
}
export interface Snapshot {
  baseRev: number;
  changes: Map<string, Entry>;
}

export function key(entry: Pick<Entry, "workspaceId" | "path">) {
  return entry.workspaceId + ":" + entry.path;
}

// A per-run temporary index supports path constraints and indexed navigation
// without copying the entire committed tree or storing file bodies in SQLite.
export function resetOverlay(db: DatabaseSync, snapshot: Snapshot) {
  db.exec(`
    CREATE TEMP TABLE IF NOT EXISTS staged (
      workspace_id INTEGER, path TEXT, type TEXT, size INTEGER,
      PRIMARY KEY(workspace_id, path)
    ) WITHOUT ROWID;
    DELETE FROM staged;
    DROP VIEW IF EXISTS temp.visible_files;
    CREATE TEMP VIEW visible_files AS
      SELECT workspace_id, path, type, size, NULL AS version FROM staged WHERE type IS NOT NULL
      UNION ALL
      SELECT f.workspace_id, f.path, f.type, f.size, f.version FROM file_revisions f
      WHERE f.hash IS NOT NULL AND f.version <= ${snapshot.baseRev}
        AND NOT EXISTS (SELECT 1 FROM staged s WHERE s.workspace_id=f.workspace_id AND s.path=f.path)
        AND NOT EXISTS (SELECT 1 FROM file_revisions n WHERE n.workspace_id=f.workspace_id AND n.path=f.path
          AND n.version>f.version AND n.version<=${snapshot.baseRev});
  `);
  for (const entry of snapshot.changes.values()) indexEntry(db, entry);
}

export function charge(entry?: Entry) {
  return entry ? 128 + Buffer.byteLength(entry.workspace) + Buffer.byteLength(entry.path) + (entry.bytes?.length ?? 0) : 0;
}

function indexEntry(db: DatabaseSync, entry: Entry) {
  db.prepare("INSERT OR REPLACE INTO staged VALUES (?,?,?,?)")
    .run(entry.workspaceId, entry.path, entry.type, entry.bytes?.length ?? null);
}

// Keep the worker's byte map and its SQL overlay in lockstep. A deletion
// only needs a tombstone if the path existed at the session's base revision.
export function stageEntry(db: DatabaseSync, snapshot: Snapshot, entry: Entry) {
  const id = key(entry);
  if (!entry.bytes && !latestFile(db, entry.workspaceId, entry.path, snapshot.baseRev)?.hash) {
    db.prepare("DELETE FROM staged WHERE workspace_id=? AND path=?").run(entry.workspaceId, entry.path);
    snapshot.changes.delete(id);
    return { removed: id };
  }
  indexEntry(db, entry);
  snapshot.changes.set(id, entry);
  return { entry };
}

export function needsOverlay(db: DatabaseSync, snapshot: Snapshot) {
  return snapshot.changes.size > 0 || snapshot.baseRev !== headRevision(db);
}

export function visibleFile(db: DatabaseSync, snapshot: Snapshot, workspaceId: number, path: string) {
  const staged = snapshot.changes.get(key({workspaceId,path}));
  if (staged) return staged.bytes ? { type: staged.type, source: staged.bytes } : null;
  const file = latestFile(db,workspaceId,path,snapshot.baseRev);
  return file?.hash ? { type: String(file.type), source: String(file.hash) } : null;
}

export function content(db: DatabaseSync, snapshot: Snapshot, workspaceId: number, path: string,
                        limit = rpcLimit, error = "RPC_LIMIT") {
  const staged = snapshot.changes.get(key({ workspaceId, path }));
  if (staged) {
    if (!staged.bytes) throw new ApiError(404, "NOT_FOUND");
    if (staged.bytes.length > limit) throw new ApiError(413, error);
    return { type: staged.type, bytes: Buffer.from(staged.bytes) };
  }
  const row = latestFile(db, workspaceId, path, snapshot.baseRev);
  if (!row?.hash) throw new ApiError(404, "NOT_FOUND");
  if (Number(row.size) > limit) throw new ApiError(413, error);
  return { type: String(row.type), bytes: readFileSync(join(blobsFor(db), String(row.hash))) };
}

export function editFile(db: DatabaseSync, snapshot: Snapshot, tokenId: number, method: string, args: unknown[], maxBytes: number) {
  const [workspace, name, value, mime] = args;
  input(typeof workspace === "string" && typeof name === "string");
  const path = filePath(name);
  const reading = method === "read" || method === "readBase64";
  const { workspaceId, admin, sdk } = authorize(db, tokenId, workspace, reading ? "read" : "write");
  if (reading) {
    if (method === "read" && args.length === 3) {
      if (value !== undefined) object(value, []);
    }
    else input(args.length === 2);
    const max = method === "read" ? rpcLimit - 2 : Math.floor((rpcLimit - 2) / 4) * 3;
    const file = content(db, snapshot, workspaceId, path, max);
    if (method === "readBase64") return { result: file.bytes.toString("base64") };
    if (file.type === "binary") throw new ApiError(400, "NOT_TEXT");
    return { result: file.bytes.toString() };
  }

  const id = key({workspaceId, path});
  const base = latestFile(db, workspaceId, path, snapshot.baseRev);
  const creating = !base?.hash && !snapshot.changes.has(id) && (method === "write" || method === "writeBase64");
  if (!admin) checkPathPolicy(db, workspaceId, path, creating ? "create" : "modify", sdk);
  const entry: Entry = { workspaceId, workspace, path, bytes: null, type: null };
  if (method === "delete") {
    input(args.length === 2);
    const staged = snapshot.changes.get(id);
    const exists = staged ? (staged.bytes || (staged.unresolvedConflict && base?.hash)) : base?.hash;
    if (!exists) throw new ApiError(404, "NOT_FOUND");
    const update = stageEntry(db, snapshot, entry);
    return { updates: [update], result: base?.hash ? { path, type: null, size: null } : { path, deleted: true } };
  } else {
    input(typeof value === "string");
    if (method === "writeBase64") {
      input(args.length <= 4 && (mime === undefined || typeof mime === "string"));
      const bytes = Buffer.from(value, "base64");
      if (bytes.toString("base64") !== value) throw new ApiError(400, "INVALID_BASE64");
      entry.type = fileType(path, isUtf8(bytes) && !bytes.includes(0), mime);
      entry.bytes = bytes;
    } else {
      input(args.length === 3 && (method === "write" || method === "append"));
      if (!value.isWellFormed() || value.includes("\0")) throw new ApiError(400, "INVALID_TEXT");
      if (method === "append") {
        const previous = content(db, snapshot, workspaceId, path, maxBytes - Buffer.byteLength(value), "STAGING_LIMIT");
        if (previous.type === "binary") throw new ApiError(400, "NOT_TEXT");
        entry.type = previous.type;
        entry.bytes = Buffer.concat([previous.bytes, Buffer.from(value)]);
      } else {
        entry.type = fileType(path, true);
        entry.bytes = Buffer.from(value);
      }
    }
  }
  if (entry.bytes) checkPathConflicts(db, workspaceId, path, "visible_files");
  return { updates: [stageEntry(db, snapshot, entry)], result: { path, type: entry.type, size: entry.bytes?.length ?? null } };
}
