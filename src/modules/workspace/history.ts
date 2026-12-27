import { readFileSync } from "node:fs";
import { join } from "node:path";
import { blobsFor } from "../../infrastructure/cas.ts";
import { readFile } from "./files.ts";
import type { DatabaseSync } from "node:sqlite";
import { authenticate, authorize } from "../access/index.ts";
import { applyRevision, beginRevision, headRevision, requireSnapshot } from "./revisions.ts";
import { page } from "../../shared/pages.ts";
import { outputLimit, rpcLimit } from "../../shared/limits.ts";
import { transaction } from "../../infrastructure/storage.ts";
import { ApiError, filePath, input, object } from "../../shared/validation.ts";

type Viewer = ReturnType<typeof authenticate>;

// Restricted views expose author names, not token IDs, roles, global messages or parent links.
function* headers(db: DatabaseSync, user: Viewer, range: { head: number } | { rev: number }, limit: number, offset: number) {
  const admin = user.role === "admin";
  const visibility = admin ? "" : `AND EXISTS (
    SELECT 1 FROM file_revisions f
    JOIN workspace_grants g ON g.workspace_id = f.workspace_id
    WHERE f.version = r.id AND g.token_id = ?
  )`;
  // Older SDKs accepted messages as large as an RPC. Keep room for a
  // worst-case 6x JSON expansion without modifying stored history.
  const metadata = admin ? `, r.parent AS parentRev, r.token_id AS tokenId, t.role AS authorRole,
    CASE WHEN octet_length(r.message) > ${outputLimit/8}
      THEN substr(r.message,1,8192) || '…' ELSE r.message END AS message,
    octet_length(r.message) > ${outputLimit/8} AS shortened, r.summary` : "";
  const rows = db.prepare(`
    SELECT r.id AS rev, r.created_at AS createdAt, t.name AS author
      ${metadata}
    FROM revisions r
    JOIN tokens t ON t.id = r.token_id
    WHERE r.id ${"rev" in range ? "=" : "<="} ? ${visibility}
    ORDER BY r.id DESC LIMIT ? OFFSET ?
  `).iterate("rev" in range ? range.rev : range.head, ...(admin ? [] : [user.id]), limit, offset);
  for (const row of rows) {
    if (!admin) { yield row; continue; }
    const { shortened, ...record } = row;
    yield { ...record, summary: JSON.parse(String(record.summary)), ...(shortened ? {messageTruncated:true} : {}) };
  }
}

export function history(db: DatabaseSync, user: Viewer, limit = 100, offset = 0) {
  const headRev = headRevision(db);
  const rows = headers(db, user, { head: headRev }, limit + 1, offset);
  return { ...(user.role === "admin" ? { headRev } : {}), ...page(rows, limit, offset) };
}

export function revisionDetails(db: DatabaseSync, user: Viewer, rev: number, limit = 100, offset = 0) {
  const [header] = [...headers(db, user, { rev }, 1, 0)];
  if (!header) throw new ApiError(404, "NOT_FOUND");
  const admin = user.role === "admin";
  const rows = db.prepare(`
    SELECT coalesce(w.deleted_name, w.name) AS workspace, f.path, f.type, f.size, f.kind
    FROM revision_changes f JOIN workspace_records w ON w.id = f.workspace_id
    ${admin ? "" : "JOIN workspace_grants g ON g.workspace_id = w.id AND g.token_id = ?"}
    WHERE f.version = ?
    ORDER BY workspace, f.path LIMIT ? OFFSET ?
  `).iterate(...(admin ? [] : [user.id]), rev, limit + 1, offset);
  const budget = outputLimit - 256 - Buffer.byteLength(JSON.stringify(header));
  if (budget < 0) throw new ApiError(413,"OUTPUT_LIMIT");
  return { ...header, ...page(rows, limit, offset, budget) };
}

export function isRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function readAt(db: DatabaseSync, tokenId: number, args: unknown[]) {
  const [workspace,name,rev] = args;
  input(args.length === 3 && typeof workspace === "string" && typeof name === "string" && isRevision(rev));
  const {workspaceId} = authorize(db, tokenId, workspace, "read");
  const {hash,type,version,size} = readFile(db,workspaceId,filePath(name),rev);
  const bytes = type === "binary" ? 4 * Math.ceil(size / 3) + 128 : size + 2;
  if (bytes > rpcLimit) throw new ApiError(413,"RPC_LIMIT");
  const buffer = readFileSync(join(blobsFor(db),hash));
  return type === "binary" ? {type,version,size,base64:buffer.toString("base64")} : buffer.toString();
}

export function rollback(db: DatabaseSync, token: string | number, data: unknown, beforeCommit?: (rev: number) => void) {
  object(data, ["targetRev", "expectedHead", "workspace"]);
  const { targetRev, expectedHead, workspace } = data;
  input(isRevision(targetRev) && isRevision(expectedHead));
  input(workspace === undefined || (typeof workspace === "string" && workspace.length > 0 && workspace.isWellFormed()));

  return transaction(db, () => {
    const user = authenticate(db, token);
    if (user.role !== "admin") throw new ApiError(403, "FORBIDDEN");
    if (expectedHead !== headRevision(db)) throw new ApiError(409, "OCC_CONFLICT");
    requireSnapshot(db, targetRev);
    const scope = workspace === undefined ? null : authorize(db, token, workspace, "write").workspaceId;
    const rev = beginRevision(db, user.id, `Rollback to ${targetRev}` + (workspace ? " in " + workspace : ""));

    // Only paths touched after the target can differ. The LEFT JOINs retain
    // both new and deleted paths. Compare types too: equal bytes can be retyped.
    const delta = db.prepare(`
      WITH touched AS (
        SELECT DISTINCT workspace_id, path FROM file_revisions
        JOIN workspaces ON workspaces.id = workspace_id
        WHERE version > $target AND version < $rev AND ($scope IS NULL OR workspace_id = $scope)
      )
      INSERT INTO file_revisions(workspace_id, path, version, hash, type, size)
      SELECT t.workspace_id, t.path, $rev, past.hash, past.type, past.size
      FROM touched t
      LEFT JOIN file_revisions past ON past.workspace_id = t.workspace_id AND past.path = t.path
        AND past.version = (
          SELECT max(version) FROM file_revisions
          WHERE workspace_id = t.workspace_id AND path = t.path AND version <= $target
        )
      LEFT JOIN current_files c ON c.workspace_id = t.workspace_id AND c.path = t.path
      LEFT JOIN file_revisions live ON live.workspace_id = c.workspace_id AND live.path = c.path
        AND live.version = c.version
      LEFT JOIN sdk_trusted_versions pt ON pt.workspace_id=t.workspace_id AND pt.path=t.path AND pt.version=past.version
      LEFT JOIN sdk_trusted_versions lt ON lt.workspace_id=t.workspace_id AND lt.path=t.path AND lt.version=live.version
      WHERE past.hash IS NOT live.hash OR past.type IS NOT live.type
         OR (t.path GLOB '.sdk/*' AND (pt.version IS NULL) != (lt.version IS NULL))
    `).run({ $rev: rev, $target: targetRev, $scope: scope });
    if (!delta.changes) throw new ApiError(409, "NO_CHANGES");
    db.prepare(`
      INSERT INTO sdk_trusted_versions(workspace_id,path,version)
      SELECT f.workspace_id,f.path,f.version FROM file_revisions f
      JOIN sdk_trusted_versions tv ON tv.workspace_id=f.workspace_id AND tv.path=f.path
        AND tv.version=(SELECT max(version) FROM file_revisions
          WHERE workspace_id=f.workspace_id AND path=f.path AND version<=?)
      WHERE f.version=? AND f.hash IS NOT NULL AND f.path GLOB '.sdk/*'
    `).run(targetRev,rev);
    applyRevision(db, rev);
    beforeCommit?.(rev);
    return { rev, changed: Number(delta.changes) };
  });
}
