import type { DatabaseSync } from "node:sqlite";
import { blobsFor, storeBytes, syncDirectory } from "./infrastructure/cas.ts";
import { authorize } from "./modules/access/access.ts";
import { checkPathPolicy } from "./modules/access/rules.ts";
import { checkPathConflicts, latestFile } from "./files.ts";
import { changes } from "./status.ts";
import { page } from "./shared/pages.ts";
import { transaction } from "./infrastructure/storage.ts";
import { applyRevision, beginRevision } from "./revisions.ts";
import type { Snapshot } from "./staging.ts";
import { ApiError, input } from "./shared/validation.ts";

export function commit(db: DatabaseSync, snapshot: Snapshot, tokenId: number, message: unknown,
                       beforeCommit: () => void) {
  input(typeof message === "string" && message.trim() && message.isWellFormed() && !message.includes("\0"));
  if (Buffer.byteLength(message) > 8192) throw new ApiError(413,"MESSAGE_LIMIT");
  if (!snapshot.changes.size) throw new ApiError(409, "NO_CHANGES");
  return transaction(db, () => {
    const entries = snapshot.changes.values();
    for (const entry of entries) {
      const { workspaceId, admin } = authorize(db, tokenId, entry.workspace, "write");
      const base = latestFile(db, workspaceId, entry.path, snapshot.baseRev);
      if (!admin) checkPathPolicy(db, workspaceId, entry.path, base?.hash ? "modify" : "create");
    }
    const conflicts = changes(db, snapshot, tokenId).filter(c => c.conflict).map(c => c.versions);
    if (conflicts.length) {
      const first = Buffer.byteLength(JSON.stringify(conflicts[0])) + 1 > 1024 * 1024 - 256
        ? { items: [], truncated: true } : page(conflicts, 50, 0);
      throw new ApiError(409, "OCC_CONFLICT", { conflicts: first.items, truncated: first.truncated });
    }
    const rev = beginRevision(db, tokenId, message);
    const insert = db.prepare(`
      INSERT INTO file_revisions(workspace_id,path,version,hash,type,size) VALUES(?,?,?,?,?,?)
    `);
    const blobs = blobsFor(db);
    for (const { workspaceId, path, type, bytes } of snapshot.changes.values()) {
      const hash = bytes ? storeBytes(blobs, bytes) : null;
      insert.run(workspaceId, path, rev, hash, type, bytes?.length ?? null);
    }
    // One barrier for the whole revision, even if an interrupted write
    // left a renamed but not yet synced blob which this batch reused.
    syncDirectory(blobs);
    applyRevision(db, rev);
    for (const entry of snapshot.changes.values()) {
      if (entry.bytes) checkPathConflicts(db, entry.workspaceId, entry.path);
    }
    beforeCommit();
    return { rev, changed: snapshot.changes.size };
  });
}
