import type { DatabaseSync } from "node:sqlite";
import { adminWrite, requireAdmin } from "./access.ts";
import { issueToken } from "../../infrastructure/storage.ts";
import { ApiError, input, object } from "../../shared/validation.ts";

export function createToken(db: DatabaseSync, admin: string, data: unknown) {
  return adminWrite(db, admin, () => {
    object(data, ["name", "role", "grants"]);
    const { name, role, grants = [] } = data;
    input(typeof name === "string" && /^[a-z0-9_-]{1,64}$/.test(name));
    input(role === "agent" || role === "reader" || role === "admin");
    input(Array.isArray(grants) && (role !== "admin" || grants.length === 0));

    const issued = issueToken(db, role, name);
    const lookup = db.prepare("SELECT id FROM workspaces WHERE name = ?");
    const insert = db.prepare(`
      INSERT INTO workspace_grants(token_id, workspace_id, access, can_publish)
      VALUES (?, ?, ?, ?)
    `);
    const seen = new Set<string>();
    for (const grant of grants) {
      object(grant, ["workspace", "access", "publish"]);
      const { workspace, access, publish = false } = grant;
      input(typeof workspace === "string" && workspace.isWellFormed() && !seen.has(workspace));
      seen.add(workspace);
      input(access === "none" || access === "ro" || (access === "rw" && role === "agent"));
      input(typeof publish === "boolean" && (!publish || access === "rw"));
      const target = lookup.get(workspace);
      input(target);
      if (access !== "none") insert.run(issued.id, target.id!, access, Number(publish));
    }
    return issued;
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
    SELECT t.id, t.name, t.role, w.name AS workspace, g.access, g.can_publish
    FROM active_tokens t
    LEFT JOIN workspace_grants g ON g.token_id = t.id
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
