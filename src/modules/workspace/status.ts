import type { DatabaseSync } from "node:sqlite";
import { authorize } from "../access/index.ts";
import { latestFile } from "./files.ts";
import { options, page } from "../../shared/pages.ts";
import { outputLimit } from "../../shared/limits.ts";
import { key, type Snapshot } from "./staging.ts";
import { unifiedDiff } from "./hunks.ts";
import { fileLines } from "./lines.ts";
import { ApiError, filePath, input } from "../../shared/validation.ts";

function compare(a: string, b: string) {
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

export function conflictPage(conflicts: unknown[]) {
  if (!conflicts.length) return { conflicts, truncated: false };
  const first = Buffer.byteLength(JSON.stringify(conflicts[0])) + 1 > outputLimit - 256
    ? { items: [], truncated: true } : page(conflicts, 50, 0);
  return { conflicts: first.items, truncated: first.truncated };
}

export function inspected(db: DatabaseSync, snapshot: Snapshot, tokenId: number) {
  const entries = [...snapshot.changes.values()].sort((a,b) =>
    compare(a.workspace,b.workspace) || compare(a.path,b.path) || a.workspaceId - b.workspaceId);
  return entries.map(entry => {
    const { workspaceId, workspace, path } = entry;
    let replaced;
    try {
      replaced = authorize(db, tokenId, workspace, "read").workspaceId !== workspaceId;
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 404)) throw error;
      replaced = true;
    }
    const base = latestFile(db, workspaceId, path, snapshot.baseRev);
    const head = replaced ? undefined : latestFile(db, workspaceId, path);
    return {entry, base, head, replaced};
  });
}

export function changes(db: DatabaseSync, snapshot: Snapshot, tokenId: number) {
  return inspected(db,snapshot,tokenId).map(({entry,base,head,replaced}) => {
    const { workspace, path } = entry;
    const unresolved = replaced || entry.unresolvedConflict;
    const versions = { workspace, path, baseVersion: entry.conflictBaseVersion ?? Number(base?.version ?? 0),
      headVersion: Number(head?.version ?? 0), deletedAtHead: replaced || (!!head && head.hash === null),
      ...(unresolved ? { unresolvedConflict: true, conflictReason: replaced ? "workspace_replaced" : entry.conflictReason } : {}) };
    return {
      versions, conflict: !!unresolved || versions.baseVersion !== versions.headVersion,
      kind: !entry.bytes ? "deleted" : base?.hash ? "modified" : "created",
      type: entry.type, size: entry.bytes?.byteLength ?? null,
    };
  });
}

export function status(db: DatabaseSync, snapshot: Snapshot, tokenId: number, opts: unknown) {
  const { limit, offset, data } = options(opts, ["conflictsOnly"]);
  input(data.conflictsOnly === undefined || typeof data.conflictsOnly === "boolean");
  const rows = changes(db, snapshot, tokenId);
  const items = data.conflictsOnly ? rows.filter(c => c.conflict).map(c => c.versions)
    : rows.map(({ versions, ...rest }) => ({ ...versions, ...rest }));
  return { base_rev: snapshot.baseRev, ...page(items.slice(offset), limit, offset) };
}

export function diff(db: DatabaseSync, snapshot: Snapshot, tokenId: number, args: unknown[], deadline: number) {
  const [workspace, name, opts] = args;
  input(args.length <= 3 && typeof workspace === "string" && typeof name === "string");
  const path = filePath(name);
  const { workspaceId } = authorize(db, tokenId, workspace, "read");
  const entry = snapshot.changes.get(key({workspaceId, path}));
  if (!entry) throw new ApiError(404, "NOT_FOUND");
  const {limit, offset, data} = options(opts, ["context"]);
  const {context = 3} = data;
  input(typeof context === "number" && Number.isInteger(context) && context >= 0 && context <= 10);
  const base = latestFile(db, workspaceId, path, snapshot.baseRev);
  const before = base?.hash ? { type: base.type, size: base.size } : null;
  const after = entry.bytes ? { type: entry.type, size: entry.bytes.length } : null;
  if (before?.type === "binary" || after?.type === "binary") return { before, after };
  const max = 16 * 1024 * 1024;
  if (Number(before?.size ?? 0) + (after?.size ?? 0) > max) throw new ApiError(413, "DIFF_TOO_LARGE");
  const oldLines = fileLines(db, base?.hash ? String(base.hash) : null, max);
  const newLines = fileLines(db, entry.bytes, max);
  return { before, after, ...unifiedDiff(oldLines, newLines, context, limit, offset, deadline) };
}
