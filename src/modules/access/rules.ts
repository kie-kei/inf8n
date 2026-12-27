import type { DatabaseSync } from "node:sqlite";
import { adminWrite, authorize, requireAdmin } from "./access.ts";
import { ApiError, filePath, input, object } from "../../shared/validation.ts";

export function listRules(db: DatabaseSync, token: string, workspace: string) {
  requireAdmin(db, token);
  const { workspaceId } = authorize(db, token, workspace, "read");
  return {
    rules: db.prepare(`
      SELECT path, scope, mode FROM path_rules
      WHERE workspace_id = ? ORDER BY path, scope
    `).all(workspaceId),
  };
}

export function replaceRules(db: DatabaseSync, token: string, workspace: string, data: unknown) {
  return adminWrite(db, token, () => {
    const { workspaceId } = authorize(db, token, workspace, "write");
    object(data, ["rules"]);
    input(Array.isArray(data.rules));
    db.prepare("DELETE FROM path_rules WHERE workspace_id = ?").run(workspaceId);
    const insert = db.prepare(`
      INSERT INTO path_rules(workspace_id, path, scope, mode)
      VALUES (?, ?, ?, ?) ON CONFLICT(workspace_id, path, scope) DO NOTHING
    `);
    for (const rule of data.rules) {
      object(rule, ["path", "scope", "mode"]);
      const { path, scope, mode } = rule;
      input(typeof path === "string");
      input(scope === "exact" || scope === "subtree");
      input(mode === "protected" || mode === "append-only");
      input(insert.run(workspaceId, filePath(path), scope, mode).changes);
    }
    return listRules(db, token, workspace);
  });
}

function isSystemProtectedPath(path: string) {
  return path === ".sdk" || path.startsWith(".sdk/");
}

// A single matching denial wins. Literal segment boundaries, not LIKE patterns.
export function checkPathPolicy(db: DatabaseSync, workspaceId: number, path: string, operation: "create" | "modify") {
  if (isSystemProtectedPath(path)) throw new ApiError(403, "FORBIDDEN");
  const denied = db.prepare(`
    SELECT 1 FROM path_rules
    WHERE workspace_id = ?
      AND (path = ? OR (scope = 'subtree' AND instr(?, path || '/') = 1))
      AND (mode = 'protected' OR ? = 0)
    LIMIT 1
  `).get(workspaceId, path, path, Number(operation === "create"));
  if (denied) throw new ApiError(403, "FORBIDDEN");
}
