import type { DatabaseSync } from "node:sqlite";
import { blobsFor, storeBytes, syncDirectory } from "../../infrastructure/cas.ts";
import { authenticate, authorize, checkPathPolicy } from "../access/index.ts";
import { checkPathConflicts, latestFile } from "./files.ts";
import { changes, conflictPage } from "./status.ts";
import { receipt, sha256, validateKey } from "../../infrastructure/idempotency.ts";
import { transaction } from "../../infrastructure/storage.ts";
import { applyRevision, beginRevision, trustSavedHelpers } from "./revisions.ts";
import type { Snapshot } from "./staging.ts";
import { ApiError, input } from "../../shared/validation.ts";

function rejectConflicts(conflicts: unknown[]): never {
  throw new ApiError(409, "OCC_CONFLICT", conflictPage(conflicts));
}

export function commit(db: DatabaseSync, snapshot: Snapshot, tokenId: number, message: unknown,
                       beforeCommit: (rev: number) => void, idempotencyKey?: unknown) {
  input(typeof message === "string" && message.trim() && message.isWellFormed() && !message.includes("\0"));
  if (Buffer.byteLength(message) > 8192) throw new ApiError(413,"MESSAGE_LIMIT");
  validateKey(idempotencyKey);
  return transaction(db, () => {
    const user = authenticate(db, tokenId);
    // Check inside the write transaction too: grants can change after RPC dispatch.
    // Deleted workspaces still participate in workspace_replaced conflict reporting.
    const sdkAllowed = new Set<number>();
    if (user.role !== "admin") {
      const live = db.prepare("SELECT 1 FROM workspaces WHERE id=?");
      const checked = new Set<number>();
      for (const {workspaceId, workspace} of snapshot.changes.values()) {
        if (checked.has(workspaceId)) continue;
        if (live.get(workspaceId) && authorize(db, tokenId, workspace, "write").sdk) sdkAllowed.add(workspaceId);
        checked.add(workspaceId);
      }
      if (!db.prepare("SELECT 1 FROM workspace_grants WHERE token_id=? AND access='rw'").get(tokenId))
        throw new ApiError(403,"FORBIDDEN");
    }
    const conflicts = changes(db, snapshot, tokenId).filter(c => c.conflict).map(c => c.versions);
    if (conflicts.some(c => c.unresolvedConflict)) rejectConflicts(conflicts);
    const ticket = receipt(db, tokenId, "commit", idempotencyKey);
    const entries = [...snapshot.changes.values()];
    const messageHash = sha256(message);
    const hash = ticket && entries.length ? sha256(JSON.stringify(["commit", message, entries
      .sort((a,b) => a.workspaceId - b.workspaceId || Buffer.compare(Buffer.from(a.path),Buffer.from(b.path)))
      .map(e => [e.workspaceId,e.path,e.type,e.bytes ? sha256(e.bytes) : null])])) : null;
    if (ticket?.existing) {
      const stored = ticket.replay(hash, messageHash);
      beforeCommit(Math.max(snapshot.baseRev, stored.rev));
      return { result: stored, createdRev: undefined };
    }
    if (!entries.length) throw new ApiError(409, "NO_CHANGES");
    if (conflicts.length) rejectConflicts(conflicts);
    if (user.role !== "admin") {
      for (const {workspaceId, path} of entries) {
        const base = latestFile(db, workspaceId, path, snapshot.baseRev);
        checkPathPolicy(db, workspaceId, path, base?.hash ? "modify" : "create", sdkAllowed.has(workspaceId));
      }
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
    if (user.role === "admin" || sdkAllowed.size) trustSavedHelpers(db, rev);
    applyRevision(db, rev);
    for (const entry of snapshot.changes.values()) {
      if (entry.bytes) checkPathConflicts(db, entry.workspaceId, entry.path);
    }
    const result = { rev, changed: entries.length };
    if (hash) ticket?.save(result, hash, messageHash);
    beforeCommit(rev);
    return { result, createdRev: rev };
  });
}
