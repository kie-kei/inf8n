import type { DatabaseSync } from "node:sqlite";
import { digest, transaction } from "./storage.ts";
import { ApiError, input, object } from "./validation.ts";

export function authenticate(db: DatabaseSync, token: string) {
  const row = db.prepare("SELECT id, role FROM active_tokens WHERE token_hash = ?").get(digest(token));
  if (!row) throw new ApiError(401, "UNAUTHORIZED");
  return { id: Number(row.id), role: String(row.role) };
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

function workspaceAccess(db: DatabaseSync, token: string, workspace: string) {
  const grant = db.prepare(`
    SELECT t.id AS tokenId, w.id AS workspaceId, t.role, g.access
    FROM active_tokens t
    LEFT JOIN workspaces w ON w.name = ?
    LEFT JOIN workspace_grants g ON g.workspace_id = w.id AND g.token_id = t.id
    WHERE t.token_hash = ?
  `).get(workspace, digest(token));
  if (!grant) return null;
  const admin = grant.role === "admin";
  return {
    tokenId: Number(grant.tokenId),
    workspaceId: grant.workspaceId && (admin || grant.access) ? Number(grant.workspaceId) : null,
    admin,
    writable: admin || (grant.role === "agent" && grant.access === "rw"),
  };
}

export function authorize(db: DatabaseSync, token: string, workspace: string, action: "read" | "write") {
  const access = workspaceAccess(db, token, workspace);
  if (!access) throw new ApiError(401, "UNAUTHORIZED");
  if (!access.workspaceId) throw new ApiError(404, "NOT_FOUND");
  if (action === "write" && !access.writable) throw new ApiError(403, "FORBIDDEN");
  return { workspaceId: access.workspaceId, tokenId: access.tokenId, admin: access.admin };
}

export function listWorkspaces(db: DatabaseSync, user: ReturnType<typeof authenticate>, limit = 100, offset = 0) {
  const rows = user.role === "admin"
    ? db.prepare(`
        SELECT name, 'rw' AS access, 1 AS can_publish FROM workspaces
        ORDER BY name LIMIT ? OFFSET ?
      `).all(limit + 1, offset)
    : db.prepare(`
        SELECT w.name, g.access, g.can_publish
        FROM workspace_grants g JOIN workspaces w ON w.id = g.workspace_id
        WHERE g.token_id = ? ORDER BY w.name LIMIT ? OFFSET ?
      `).all(user.id, limit + 1, offset);
  const truncated = rows.length > limit;
  if (truncated) rows.pop();
  return {
    workspaces: rows.map(({ name, access, can_publish }) => ({
      name, access, publish: can_publish === 1,
    })),
    truncated, nextOffset: truncated ? offset + rows.length : null,
  };
}

export function createWorkspace(db: DatabaseSync, token: string, data: unknown) {
  return adminWrite(db, token, () => {
    object(data, ["name"]);
    const { name } = data;
    input(typeof name === "string" && name.length > 0 && name.trim() === name &&
      name.isWellFormed() && name === name.normalize("NFC") && !/[\\/\p{Cc}]/u.test(name) &&
      name !== "." && name !== "..");
    const result = db.prepare("INSERT INTO workspaces(name) VALUES (?) ON CONFLICT(name) DO NOTHING").run(name);
    if (!result.changes) throw new ApiError(409, "WORKSPACE_EXISTS");
    return { name };
  });
}
