import type { DatabaseSync } from "node:sqlite";
import { authorize } from "../access/index.ts";
import { latestFile } from "./files.ts";
import { options, page } from "../../shared/pages.ts";
import { key, type Snapshot } from "./staging.ts";
import { unifiedDiff } from "./hunks.ts";
import { fileLines } from "./lines.ts";
import { ApiError, filePath, input } from "../../shared/validation.ts";

function compare(a: string, b: string) {
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

export function changes(db: DatabaseSync, snapshot: Snapshot, tokenId: number) {
  const entries = [...snapshot.changes.values()].sort((a,b) =>
    compare(a.workspace,b.workspace) || compare(a.path,b.path));
  return entries.map(entry => {
    const { workspace, path, workspaceId } = entry;
    if (authorize(db, tokenId, workspace, "read").workspaceId !== workspaceId) {
      throw new ApiError(409, "OCC_CONFLICT");
    }
    const base = latestFile(db, workspaceId, path, snapshot.baseRev);
    const head = latestFile(db, workspaceId, path);
    const versions = { workspace, path, baseVersion: Number(base?.version ?? 0),
      headVersion: Number(head?.version ?? 0), deletedAtHead: !!head && head.hash === null };
    return {
      versions, conflict: versions.baseVersion !== versions.headVersion,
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
