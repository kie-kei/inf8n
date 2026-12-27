import type { DatabaseSync } from "node:sqlite";
import { authenticate, authorize } from "../access/index.ts";
import { ApiError, filePath, input } from "../../shared/validation.ts";
import { checkPathConflicts, latestFile } from "./files.ts";
import { headRevision } from "./revisions.ts";
import { key, resetOverlay, type Snapshot, type Entry, type ConflictReason } from "./staging.ts";
import { changes, conflictPage, inspected } from "./status.ts";

function mark(entry: Entry, version: number, reason: ConflictReason) {
  entry.unresolvedConflict = true;
  entry.conflictBaseVersion ??= version;
  entry.conflictReason = reason;
}

export function rebase(db: DatabaseSync, snapshot: Snapshot, tokenId: number) {
  const previousBaseRev = snapshot.baseRev;
  const base_rev = headRevision(db);
  const rows = inspected(db,snapshot,tokenId);
  for (const {entry,base,head,replaced} of rows) {
    const version = Number(base?.version ?? 0);
    if (replaced) mark(entry, version, "workspace_replaced");
    else if (version !== Number(head?.version ?? 0)) {
      mark(entry, version, head?.hash === null ? "deleted" : base?.hash == null ? "recreated" : "modified");
    }
  }
  snapshot.baseRev = base_rev;
  resetOverlay(db, snapshot);
  for (const {entry,base} of rows) {
    if (!entry.bytes || entry.unresolvedConflict) continue;
    try {
      checkPathConflicts(db, entry.workspaceId, entry.path, "visible_files");
    } catch (error) {
      if (!(error instanceof ApiError && error.message === "PATH_CONFLICT")) throw error;
      mark(entry, Number(base?.version ?? 0), "path_conflict");
    }
  }
  const conflicts = changes(db,snapshot,tokenId).filter(c => c.conflict).map(c => c.versions);
  return {
    result: {previousBaseRev, base_rev, rebased: rows.length - conflicts.length,
      conflictsCount: conflicts.length, ...conflictPage(conflicts)},
    rebased: {baseRev: base_rev, entries: [...snapshot.changes.values()]},
  };
}

export function unstage(db: DatabaseSync, snapshot: Snapshot, tokenId: number, args: unknown[]) {
  const [workspace,name] = args;
  input(args.length === 2 && typeof workspace === "string" && typeof name === "string");
  const path = filePath(name);
  authenticate(db,tokenId);
  const live = db.prepare("SELECT id FROM workspaces WHERE name=?").get(workspace)?.id;
  let entry: Entry | undefined;
  try {
    const {workspaceId} = authorize(db, tokenId, workspace, "write");
    entry = snapshot.changes.get(key({workspaceId,path}));
  } catch (error) {
    if (!(error instanceof ApiError && [403,404].includes(error.status))) throw error;
  }
  if (!entry) {
    for (const e of snapshot.changes.values()) {
      if (e.workspace === workspace && e.path === path && e.workspaceId !== live &&
          (!entry || e.workspaceId < entry.workspaceId)) entry = e;
    }
  }
  if (!entry) {
    authorize(db,tokenId,workspace,"write");
    throw new ApiError(404,"NOT_FOUND");
  }
  if (entry.workspaceId === live && !entry.bytes && latestFile(db,entry.workspaceId,path,snapshot.baseRev)?.hash) {
    checkPathConflicts(db,entry.workspaceId,path,"visible_files");
  }
  const removed = key(entry);
  snapshot.changes.delete(removed);
  db.prepare("DELETE FROM staged WHERE workspace_id=? AND path=?").run(entry.workspaceId,path);
  return { updates: [{removed}], result: {workspace,path,unstaged:true} };
}
