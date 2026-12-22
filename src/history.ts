import type { DatabaseSync } from "node:sqlite";
import { authenticate, authorize } from "./access.ts";
import { applyRevision, beginRevision, headRevision } from "./revisions.ts";
import { transaction } from "./storage.ts";
import { ApiError, input, object } from "./validation.ts";

type Viewer = ReturnType<typeof authenticate>;

// Never include global messages, parent links or authors in a restricted view.
function headers(db: DatabaseSync, user: Viewer, range: { head: number } | { rev: number }, limit: number, offset: number) {
  const admin = user.role === "admin";
  const visibility = admin ? "" : `AND EXISTS (
    SELECT 1 FROM file_revisions f
    JOIN workspace_grants g ON g.workspace_id = f.workspace_id
    WHERE f.version = r.id AND g.token_id = ?
  )`;
  return db.prepare(`
    SELECT r.id AS rev, r.created_at AS createdAt
      ${admin ? ", r.parent AS parentRev, r.token_id AS tokenId, t.role AS authorRole, r.message" : ""}
    FROM revisions r
    ${admin ? "JOIN tokens t ON t.id = r.token_id" : ""}
    WHERE r.id ${"rev" in range ? "=" : "<="} ? ${visibility}
    ORDER BY r.id DESC LIMIT ? OFFSET ?
  `).all("rev" in range ? range.rev : range.head, ...(admin ? [] : [user.id]), limit, offset);
}

export function history(db: DatabaseSync, user: Viewer, limit = 100, offset = 0) {
  const headRev = headRevision(db);
  const revisions = headers(db, user, { head: headRev }, limit + 1, offset);
  const truncated = revisions.length > limit;
  if (truncated) revisions.pop();
  return {
    ...(user.role === "admin" ? { headRev } : {}),
    revisions, truncated, nextOffset: truncated ? offset + revisions.length : null,
  };
}

export function revisionDetails(db: DatabaseSync, user: Viewer, rev: number, limit = 100, offset = 0) {
  const [header] = headers(db, user, { rev }, 1, 0);
  if (!header) throw new ApiError(404, "NOT_FOUND");
  const admin = user.role === "admin";
  const changes = db.prepare(`
    SELECT w.name AS workspace, f.path, f.type, f.size,
      CASE
        WHEN f.hash IS NULL THEN 'deleted'
        WHEN (SELECT old.hash FROM file_revisions old
              WHERE old.workspace_id = f.workspace_id AND old.path = f.path
                AND old.version < f.version ORDER BY old.version DESC LIMIT 1) IS NULL
          THEN 'created'
        ELSE 'modified'
      END AS kind
    FROM file_revisions f JOIN workspaces w ON w.id = f.workspace_id
    ${admin ? "" : "JOIN workspace_grants g ON g.workspace_id = w.id AND g.token_id = ?"}
    WHERE f.version = ?
    ORDER BY w.name, f.path LIMIT ? OFFSET ?
  `).all(...(admin ? [] : [user.id]), rev, limit + 1, offset);
  const truncated = changes.length > limit;
  if (truncated) changes.pop();
  return { ...header, changes, truncated, nextOffset: truncated ? offset + changes.length : null };
}

export function rollback(db: DatabaseSync, token: string, data: unknown) {
  object(data, ["targetRev", "expectedHead", "workspace"]);
  const { targetRev, expectedHead, workspace } = data;
  input(typeof targetRev === "number" && Number.isSafeInteger(targetRev) && targetRev >= 0);
  input(typeof expectedHead === "number" && Number.isSafeInteger(expectedHead) && expectedHead >= 0);
  input(workspace === undefined || (typeof workspace === "string" && workspace.length > 0 && workspace.isWellFormed()));

  return transaction(db, () => {
    const user = authenticate(db, token);
    if (user.role !== "admin") throw new ApiError(403, "FORBIDDEN");
    if (expectedHead !== headRevision(db)) throw new ApiError(409, "OCC_CONFLICT");
    if (targetRev !== 0 && !db.prepare("SELECT 1 FROM revisions WHERE id = ?").get(targetRev)) {
      throw new ApiError(404, "NOT_FOUND");
    }
    const scope = workspace === undefined ? null : authorize(db, token, workspace, "write").workspaceId;
    const rev = beginRevision(db, user.id, `Rollback to ${targetRev}` + (workspace ? " in " + workspace : ""));

    // Only paths touched after the target can differ. The two LEFT JOINs retain
    // both new and deleted paths. Compare types too: equal bytes can be retyped.
    const delta = db.prepare(`
      WITH touched AS (
        SELECT DISTINCT workspace_id, path FROM file_revisions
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
      WHERE past.hash IS NOT live.hash OR past.type IS NOT live.type
    `).run({ $rev: rev, $target: targetRev, $scope: scope });
    if (!delta.changes) throw new ApiError(409, "NO_CHANGES");
    applyRevision(db, rev);
    return { rev, changed: Number(delta.changes) };
  });
}
