import type { DatabaseSync } from "node:sqlite";
import { adminWrite, requireAdmin, workspaceRows } from "./access.ts";
import { issueToken } from "../../infrastructure/storage.ts";
import { ApiError, input, object } from "../../shared/validation.ts";

export function createToken(db: DatabaseSync, admin: string, data: unknown) {
  return adminWrite(db, admin, () => {
    object(data, ["name", "role", "grants"]);
    const { name, role, grants = [] } = data;
    input(typeof name === "string" && /^[a-z0-9_-]{1,64}$/.test(name));
    input(role === "agent" || role === "reader" || role === "admin");
    input(Array.isArray(grants) && (role !== "admin" || grants.length === 0));

    const validated = validateGrants(db, role, grants);
    const issued = issueToken(db, role, name);
    insertGrants(db, issued.id, validated);
    return issued;
  });
}

function validateGrants(db: DatabaseSync, role: string, grants: unknown[]) {
  const lookup = db.prepare("SELECT id FROM workspaces WHERE name = ?");
  const seen = new Set<string>();
  return grants.map(grant => {
    object(grant, ["workspace", "access", "publish"]);
    const { workspace, access, publish = false } = grant;
    input(typeof workspace === "string" && workspace.isWellFormed() && !seen.has(workspace));
    seen.add(workspace);
    input(access === "none" || access === "ro" || (access === "rw" && role === "agent"));
    input(typeof publish === "boolean" && (!publish || access === "rw"));
    const target = lookup.get(workspace);
    input(target);
    return { workspace, workspaceId: Number(target.id), access, publish };
  });
}

function insertGrants(db: DatabaseSync, id: number, grants: ReturnType<typeof validateGrants>) {
  const insert = db.prepare("INSERT INTO workspace_grants(token_id,workspace_id,access) VALUES (?,?,?)");
  const capability = db.prepare("INSERT INTO token_capabilities VALUES (?,?,'publish')");
  for (const grant of grants) {
    if (grant.access !== "none") insert.run(id, grant.workspaceId, grant.access);
    if (grant.publish) capability.run(id, grant.workspaceId);
  }
}

export function updateToken(db: DatabaseSync, admin: string, id: number, data: unknown) {
  return adminWrite(db, admin, () => {
    input(Number.isSafeInteger(id) && id > 0);
    object(data, ["grants"]);
    input(Array.isArray(data.grants));
    const target = db.prepare("SELECT name,role FROM active_tokens WHERE id=?").get(id);
    if (!target) throw new ApiError(404,"NOT_FOUND");
    input(target.role !== "admin");
    const grants = validateGrants(db, String(target.role), data.grants);
    db.prepare("DELETE FROM token_capabilities WHERE token_id=?").run(id);
    db.prepare("DELETE FROM workspace_grants WHERE token_id=?").run(id);
    insertGrants(db, id, grants);
    db.prepare(`DELETE FROM session_staging
      WHERE session_id IN (SELECT id FROM sessions WHERE token_id=?)
        AND workspace_id IN (SELECT id FROM workspaces)
        AND workspace_id NOT IN (SELECT workspace_id FROM workspace_grants WHERE token_id=? AND access='rw')`).run(id,id);
    const user = { id, name: String(target.name), role: String(target.role) };
    return { ...user, grants: [...workspaceRows(db,user)].map(({name,...grant}) => ({ workspace: name, ...grant })) };
  });
}

export function revokeToken(db: DatabaseSync, admin: string, id: number) {
  return adminWrite(db, admin, () => {
    input(Number.isSafeInteger(id) && id > 0);
    const target = db.prepare("SELECT role FROM active_tokens WHERE id = ?").get(id);
    if (!target) throw new ApiError(404, "NOT_FOUND");
    if (target.role === "admin" &&
        !db.prepare("SELECT 1 FROM active_tokens WHERE role = 'admin' AND id != ?").get(id)) {
      throw new ApiError(409, "LAST_ADMIN");
    }
    // Preserve the author ID on historical revisions, never recycle it.
    db.prepare("UPDATE tokens SET revoked_at = datetime('now') WHERE id = ?").run(id);
    return { id, revoked: true };
  });
}

export function listTokens(db: DatabaseSync, admin: string) {
  requireAdmin(db, admin);
  const rows = db.prepare(`
    SELECT t.id, t.name, t.role, w.name AS workspace, g.access,
      (t.role='agent' AND g.access='rw' AND c.capability IS NOT NULL) AS can_publish
    FROM active_tokens t
    LEFT JOIN workspace_grants g ON g.token_id = t.id
    LEFT JOIN token_capabilities c ON c.token_id=t.id AND c.workspace_id=g.workspace_id AND c.capability='publish'
    LEFT JOIN workspaces w ON w.id = g.workspace_id
    ORDER BY t.id, w.name
  `).all();
  const tokens: { id: number; name: string; role: string; grants: { workspace: string; access: string; publish: boolean }[] }[] = [];
  for (const row of rows) {
    const id = Number(row.id);
    if (tokens.at(-1)?.id !== id) tokens.push({ id, name: String(row.name), role: String(row.role), grants: [] });
    if (row.workspace !== null) {
      tokens.at(-1)!.grants.push({
        workspace: String(row.workspace), access: String(row.access), publish: row.can_publish === 1,
      });
    }
  }
  return { tokens };
}
