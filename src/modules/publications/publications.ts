import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { page } from "../../shared/pages.ts";
import { authorize, adminWrite } from "../access/index.ts";
import { readFile, isRevision, key, type Snapshot } from "../workspace/index.ts";
import { receipt, sha256 } from "../../infrastructure/idempotency.ts";
import { transaction } from "../../infrastructure/storage.ts";
import { ApiError, filePath, input, object } from "../../shared/validation.ts";

export function publish(db: DatabaseSync, token: string | number, data: unknown,
                        session?: {snapshot: Snapshot, beforeCommit: () => void}) {
  object(data,["workspace","path","rev","title","idempotencyKey"]);
  const {workspace,path: name,rev,title = "inf8n"} = data;
  input(typeof workspace === "string" && typeof name === "string" && isRevision(rev));
  input(typeof title === "string" && title.isWellFormed() && title.trim() && title.length <= 512 && !/\p{Cc}/u.test(title));
  return transaction(db,()=>{
    const {workspaceId,tokenId} = authorize(db,token,workspace,"publish");
    const path = filePath(name);
    const ticket = receipt(db, tokenId, "publish", data.idempotencyKey);
    const hash = sha256(JSON.stringify(["publish",workspaceId,path,rev,title]));
    if (ticket?.existing) return ticket.replay(hash);
    if (session?.snapshot.changes.has(key({workspaceId,path}))) throw new ApiError(409,"PATH_STAGED");
    const file = readFile(db,workspaceId,path,rev);
    if (file.type !== "markdown") throw new ApiError(415,"NOT_MARKDOWN");
    const slug = randomBytes(24).toString("base64url");
    db.prepare(`INSERT INTO publications(slug,workspace_id,path,rev,title,token_id) VALUES(?,?,?,?,?,?)`)
      .run(slug,workspaceId,path,rev,title,tokenId);
    const result = {slug,url:"/p/"+slug,rev};
    ticket?.save(result, hash);
    session?.beforeCommit();
    return result;
  });
}

export function publications(db: DatabaseSync, limit: number, offset: number) {
  const rows = db.prepare(`
    SELECT p.slug,w.name AS workspace,p.path,p.rev,p.title,p.token_id AS tokenId,p.created_at AS createdAt
    FROM publications p JOIN workspaces w ON w.id = p.workspace_id
    WHERE p.revoked_at IS NULL ORDER BY p.rowid DESC LIMIT ? OFFSET ?
  `).iterate(limit+1,offset);
  const {items:publications,...rest} = page(rows,limit,offset);
  return {publications,...rest};
}

export function revokePublication(db: DatabaseSync, token: string, slug: string | null) {
  input(slug);
  return adminWrite(db,token,()=>{
    const result = db.prepare(`UPDATE publications SET revoked_at = datetime('now')
      WHERE slug = ? AND revoked_at IS NULL`).run(slug);
    if (!result.changes) throw new ApiError(404,"NOT_FOUND");
    return {slug};
  });
}

export function publication(db: DatabaseSync, slug: string) {
  const item = db.prepare(`SELECT workspace_id, path, rev, title FROM publications
    WHERE slug = ? AND revoked_at IS NULL`).get(slug);
  if (!item) throw new ApiError(404,"NOT_FOUND");
  const file = readFile(db,Number(item.workspace_id),String(item.path),Number(item.rev));
  return {title:String(item.title),hash:file.hash};
}
