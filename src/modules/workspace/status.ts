import type { DatabaseSync } from "node:sqlite";
import { authorize } from "../access/index.ts";
import { latestFile } from "./files.ts";
import { options, page } from "../../shared/pages.ts";
import { key, type Snapshot } from "./staging.ts";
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

export function diff(db: DatabaseSync, snapshot: Snapshot, tokenId: number, args: unknown[]) {
  const [workspace, name, opts] = args;
  input(args.length <= 3 && typeof workspace === "string" && typeof name === "string");
  const path = filePath(name);
  const { workspaceId } = authorize(db, tokenId, workspace, "read");
  const entry = snapshot.changes.get(key({workspaceId, path}));
  if (!entry) throw new ApiError(404, "NOT_FOUND");
  const {limit, offset} = options(opts);
  const base = latestFile(db, workspaceId, path, snapshot.baseRev);
  const before = base?.hash ? { type: base.type, size: base.size } : null;
  const after = entry.bytes ? { type: entry.type, size: entry.bytes.length } : null;
  if (before?.type === "binary" || after?.type === "binary") return { before, after };
  const oldLines = fileLines(db, base?.hash ? String(base.hash) : null);
  const newLines = fileLines(db, entry.bytes);
  function* changedLines() {
    try {
      let skip = offset;
      for (let line = 1; ; line++) {
        const a = oldLines.next(), b = newLines.next();
        if (a.done && b.done) break;
        if (a.value !== b.value && skip-- <= 0) yield { line, before: a.value ?? null, after: b.value ?? null };
      }
    } finally { oldLines.return(); newLines.return(); }
  }
  return { before, after, ...page(changedLines(), limit, offset) };
}
