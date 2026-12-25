import type { DatabaseSync } from "node:sqlite";
import { updateIndex } from "./infrastructure/indexing.ts";
import { ApiError } from "./shared/validation.ts";

export function requireSnapshot(db: DatabaseSync, rev: number) {
  // Revision zero is the implicit empty snapshot, not an entry in history.
  if (rev !== 0 && !db.prepare("SELECT 1 FROM revisions WHERE id = ?").get(rev)) {
    throw new ApiError(404, "NOT_FOUND");
  }
}

export function headRevision(db: DatabaseSync) {
  return Number(db.prepare("SELECT coalesce(max(id), 0) AS head FROM revisions").get()!.head);
}

// These helpers run inside the caller's write transaction.
export function beginRevision(db: DatabaseSync, tokenId: number, message: string) {
  const result = db.prepare(`
    INSERT INTO revisions(parent, token_id, message) VALUES (?, ?, ?)
  `).run(headRevision(db), tokenId, message);
  return Number(result.lastInsertRowid);
}

// Also used by the migration to backfill revisions made before summaries.
export const summarizeRevisions = `
  UPDATE revisions SET summary = (
    SELECT json_object('created', count(*) FILTER (WHERE kind = 'created'),
                       'modified', count(*) FILTER (WHERE kind = 'modified'),
                       'deleted', count(*) FILTER (WHERE kind = 'deleted'))
    FROM revision_changes WHERE version = revisions.id
  )`;

// Only replace the paths touched by this revision. Tombstones have no live row.
export function applyRevision(db: DatabaseSync, rev: number) {
  db.prepare(summarizeRevisions + " WHERE id = ?").run(rev);
  db.prepare(`
    DELETE FROM current_files WHERE (workspace_id, path) IN (
      SELECT workspace_id, path FROM file_revisions WHERE version = ? AND hash IS NULL
    )
  `).run(rev);
  db.prepare(`
    INSERT INTO current_files(workspace_id, path, version)
    SELECT workspace_id, path, version FROM file_revisions WHERE version = ? AND hash IS NOT NULL
    ON CONFLICT(workspace_id, path) DO UPDATE SET version = excluded.version
  `).run(rev);
  updateIndex(db, rev);
}
