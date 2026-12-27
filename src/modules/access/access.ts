import type { DatabaseSync } from "node:sqlite";
import { page } from "../../shared/pages.ts";
import { digest, transaction } from "../../infrastructure/storage.ts";
import { ApiError, input, object } from "../../shared/validation.ts";

// Numeric IDs originate only in trusted server sessions, never from a guest request.
export function authenticate(db: DatabaseSync, token: string | number) {
  const row = typeof token === "number"
    ? db.prepare("SELECT id, name, role FROM active_tokens WHERE id = ?").get(token)
    : db.prepare("SELECT id, name, role FROM active_tokens WHERE token_hash = ?").get(digest(token));
  if (!row) throw new ApiError(401, "UNAUTHORIZED");
  return { id: Number(row.id), name: String(row.name), role: String(row.role) };
}

export function requireAdmin(db: DatabaseSync, token: string) {
  if (authenticate(db, token).role !== "admin") throw new ApiError(403, "FORBIDDEN");
}

export function adminWrite<T>(db: DatabaseSync, token: string, fn: () => T) {
  return transaction(db, () => {
    requireAdmin(db, token);
    return fn();
  });
}

function workspaceAccess(db: DatabaseSync, token: string | number, workspace: string) {
  const grant = db.prepare(`
    SELECT t.id AS tokenId, w.id AS workspaceId, t.role, g.access,
      EXISTS(SELECT 1 FROM token_capabilities WHERE token_id=t.id AND workspace_id=w.id AND capability='publish') AS can_publish,
      EXISTS(SELECT 1 FROM token_capabilities WHERE token_id=t.id AND workspace_id=w.id AND capability='sdk') AS can_sdk
    FROM active_tokens t
    LEFT JOIN workspaces w ON w.name = ?
    LEFT JOIN workspace_grants g ON g.workspace_id = w.id AND g.token_id = t.id
    WHERE ${typeof token === "number" ? "t.id" : "t.token_hash"} = ?
  `).get(workspace, typeof token === "number" ? token : digest(token));
  if (!grant) return null;
  const admin = grant.role === "admin";
  const agentCanWrite = grant.role === "agent" && grant.access === "rw";
  return {
    tokenId: Number(grant.tokenId),
    workspaceId: grant.workspaceId && (admin || grant.access) ? Number(grant.workspaceId) : null,
    admin,
    publish: admin || (agentCanWrite && grant.can_publish === 1),
    sdk: admin || (agentCanWrite && grant.can_sdk === 1),
    writable: admin || agentCanWrite,
  };
}

export function authorize(db: DatabaseSync, token: string | number, workspace: string, action: "read" | "write" | "publish") {
  const access = workspaceAccess(db, token, workspace);
  if (!access) throw new ApiError(401, "UNAUTHORIZED");
  if (!access.workspaceId) throw new ApiError(404, "NOT_FOUND");
  if (action === "publish" && !access.publish) throw new ApiError(403, "FORBIDDEN");
  if (action === "write" && !access.writable) throw new ApiError(403, "FORBIDDEN");
  return { workspaceId: access.workspaceId, tokenId: access.tokenId, admin: access.admin, sdk: access.sdk };
}

export function* workspaceRows(db: DatabaseSync, user: ReturnType<typeof authenticate>, limit = -1, offset = 0) {
  const rows = user.role === "admin"
    ? db.prepare(`
        SELECT name, 'rw' AS access, 1 AS can_publish, 1 AS can_sdk FROM workspaces
        ORDER BY name LIMIT ? OFFSET ?
      `).iterate(limit, offset)
    : db.prepare(`
        SELECT w.name, g.access,
          (g.access='rw' AND EXISTS(
            SELECT 1 FROM token_capabilities WHERE token_id=g.token_id AND workspace_id=w.id AND capability='publish'
          )) AS can_publish,
          (g.access='rw' AND EXISTS(
            SELECT 1 FROM token_capabilities WHERE token_id=g.token_id AND workspace_id=w.id AND capability='sdk'
          )) AS can_sdk
        FROM workspace_grants g JOIN workspaces w ON w.id = g.workspace_id
        WHERE g.token_id = ? ORDER BY w.name LIMIT ? OFFSET ?
      `).iterate(user.id, limit, offset);
  for (const row of rows) {
    yield {
      name: String(row.name), access: String(row.access),
      publish: user.role !== "reader" && row.can_publish === 1,
      sdk: user.role !== "reader" && row.can_sdk === 1,
    };
  }
}

export function listWorkspaces(db: DatabaseSync, user: ReturnType<typeof authenticate>, limit: number, offset: number) {
  return page(workspaceRows(db,user,limit+1,offset),limit,offset);
}

export function createWorkspace(db: DatabaseSync, token: string, data: unknown) {
  return adminWrite(db, token, () => {
    object(data, ["name"]);
    const { name } = data;
    input(typeof name === "string" && name.length > 0 && name.trim() === name &&
      name.isWellFormed() && name === name.normalize("NFC") && !/[\\/\p{Cc}]/u.test(name) &&
      name !== "." && name !== "..");
    const result = db.prepare("INSERT INTO workspace_records(name) VALUES (?) ON CONFLICT(name) DO NOTHING").run(name);
    if (!result.changes) throw new ApiError(409, "WORKSPACE_EXISTS");
    return { name };
  });
}

export function deleteWorkspace(db: DatabaseSync, token: string, name: string | null) {
  return adminWrite(db, token, () => {
    input(name);
    const { workspaceId } = authorize(db, token, name, "write");
    if (db.prepare("SELECT 1 FROM current_files WHERE workspace_id = ? LIMIT 1").get(workspaceId)) {
      throw new ApiError(409, "WORKSPACE_NOT_EMPTY");
    }
    db.prepare("DELETE FROM token_capabilities WHERE workspace_id = ?").run(workspaceId);
    db.prepare("DELETE FROM workspace_grants WHERE workspace_id = ?").run(workspaceId);
    db.prepare("DELETE FROM path_rules WHERE workspace_id = ?").run(workspaceId);
    db.prepare("UPDATE publications SET revoked_at = datetime('now') WHERE workspace_id = ? AND revoked_at IS NULL")
      .run(workspaceId);
    // Slash is forbidden in user names. Free the original name without losing history.
    db.prepare("UPDATE workspace_records SET deleted_name = name, name = '/' || id WHERE id = ?").run(workspaceId);
    return { name, deleted: true };
  });
}
