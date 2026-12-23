import type { DatabaseSync } from "node:sqlite";
import { digest, transaction } from "./storage.ts";
import { ApiError, input, object } from "./validation.ts";

// Numeric IDs originate only in trusted server sessions, never from a guest request.
export function authenticate(db: DatabaseSync, token: string | number) {
  const row = typeof token === "number"
    ? db.prepare("SELECT id, role FROM active_tokens WHERE id = ?").get(token)
    : db.prepare("SELECT id, role FROM active_tokens WHERE token_hash = ?").get(digest(token));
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

function workspaceAccess(db: DatabaseSync, token: string | number, workspace: string) {
  const grant = db.prepare(`
    SELECT t.id AS tokenId, w.id AS workspaceId, t.role, g.access, g.can_publish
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
    writable: admin || agentCanWrite,
  };
}

export function authorize(db: DatabaseSync, token: string | number, workspace: string, action: "read" | "write" | "publish") {
  const access = workspaceAccess(db, token, workspace);
  if (!access) throw new ApiError(401, "UNAUTHORIZED");
  if (!access.workspaceId) throw new ApiError(404, "NOT_FOUND");
  if (action === "publish" && !access.publish) throw new ApiError(403, "FORBIDDEN");
  if (action === "write" && !access.writable) throw new ApiError(403, "FORBIDDEN");
  return { workspaceId: access.workspaceId, tokenId: access.tokenId, admin: access.admin };
}

export function listWorkspaces(db: DatabaseSync, user: ReturnType<typeof authenticate>, limit = 100, offset = 0, bytes = Infinity) {
  const rows = user.role === "admin"
    ? db.prepare(`
        SELECT name, 'rw' AS access, 1 AS can_publish FROM workspaces
        ORDER BY name LIMIT ? OFFSET ?
      `).iterate(limit + 1, offset)
    : db.prepare(`
        SELECT w.name, g.access, g.can_publish
        FROM workspace_grants g JOIN workspaces w ON w.id = g.workspace_id
        WHERE g.token_id = ? ORDER BY w.name LIMIT ? OFFSET ?
      `).iterate(user.id, limit + 1, offset);
  const workspaces = [];
  let truncated = false;
  for (const row of rows) {
    const item = { name: String(row.name), access: String(row.access), publish: row.can_publish === 1 };
    if (Number.isFinite(bytes)) bytes -= Buffer.byteLength(JSON.stringify(item)) + 1;
    if (workspaces.length === limit || bytes < 0) {
      if (!workspaces.length) throw new ApiError(413, "OUTPUT_LIMIT");
      truncated = true;
      break;
    }
    workspaces.push(item);
  }
  return { workspaces, truncated, nextOffset: truncated ? offset + workspaces.length : null };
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
