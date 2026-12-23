import type { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { blobsFor } from "./cas.ts";

export function createIndex(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE search_paths (
      id INTEGER PRIMARY KEY,
      workspace_id INTEGER NOT NULL,
      path TEXT NOT NULL,
      UNIQUE(workspace_id, path)
    ) STRICT;
    CREATE VIRTUAL TABLE files_fts USING fts5(body, prefix='2 3');
  `);
  updateIndex(db);
}

// Called in the same writer transaction as current_files. Only the migration
// visits the full tree. Explicit integer keys stay stable across VACUUM.
export function updateIndex(db: DatabaseSync, rev?: number) {
  if (rev !== undefined) {
    const touched = `SELECT workspace_id, path FROM file_revisions WHERE version = ?`;
    db.prepare(`DELETE FROM files_fts WHERE rowid IN (
      SELECT id FROM search_paths WHERE (workspace_id,path) IN (${touched})
    )`).run(rev);
    db.prepare(`DELETE FROM search_paths WHERE (workspace_id,path) IN (${touched})`).run(rev);
  }
  const texts = db.prepare(`
    SELECT workspace_id, path, hash FROM file_revisions
    ${rev === undefined ? "JOIN current_files USING(workspace_id,path,version)" : ""}
    WHERE type IN ('markdown','text') ${rev === undefined ? "" : "AND version = ?"}
  `);
  const addPath = db.prepare("INSERT INTO search_paths(workspace_id,path) VALUES (?,?)");
  const addText = db.prepare("INSERT INTO files_fts(rowid,body) VALUES (?,?)");
  const blobs = blobsFor(db);
  for (const row of texts.iterate(...(rev === undefined ? [] : [rev]))) {
    const { lastInsertRowid } = addPath.run(row.workspace_id!, row.path!);
    addText.run(lastInsertRowid, readFileSync(join(blobs, String(row.hash)), "utf8"));
  }
}
