import type { DatabaseSync } from "node:sqlite";
import type { stageBlob } from "./cas.ts";
import { workspaceAccess } from "./storage.ts";

export class ApiError extends Error {
  status: number;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
  }
}

export function authorize(db: DatabaseSync, token: string, workspace: string, writing: boolean) {
  const access = workspaceAccess(db, token, workspace);
  if (!access) throw new ApiError(401, "UNAUTHORIZED");
  if (!access.workspaceId) throw new ApiError(404, "NOT_FOUND");
  if (writing && !access.writable) throw new ApiError(403, "FORBIDDEN");
  return { workspaceId: access.workspaceId, tokenId: access.tokenId };
}

export function filePath(path: string | null) {
  if (!path || path !== path.normalize("NFC") || /[\\\p{Cc}]/u.test(path) ||
      /^[a-z]:\//i.test(path) || path.split("/").some(part => !part || part === "." || part === "..")) {
    throw new ApiError(400, "INVALID_PATH");
  }
  return path;
}

function checkParents(db: DatabaseSync, workspaceId: number, path: string) {
  const parent = db.prepare("SELECT 1 FROM current_files WHERE workspace_id = ? AND path = ?");
  for (let i = path.indexOf("/"); i !== -1; i = path.indexOf("/", i + 1)) {
    if (parent.get(workspaceId, path.slice(0, i))) throw new ApiError(409, "PATH_CONFLICT");
  }
  // With BINARY collation, '0' immediately follows '/': only descendants match.
  const child = db.prepare(`
    SELECT 1 FROM current_files WHERE workspace_id = ? AND path >= ? AND path < ? LIMIT 1
  `).get(workspaceId, path + "/", path + "0");
  if (child) throw new ApiError(409, "PATH_CONFLICT");
}

export function readFile(db: DatabaseSync, workspaceId: number, path: string) {
  const row = db.prepare(`
    SELECT version, hash, type, size FROM current_files
    JOIN file_revisions USING (workspace_id, path, version)
    WHERE workspace_id = ? AND path = ?
  `).get(workspaceId, path);
  if (!row) throw new ApiError(404, "NOT_FOUND");
  return { hash: String(row.hash), type: String(row.type), size: Number(row.size), version: Number(row.version) };
}

export function tree(
  db: DatabaseSync, workspaceId: number, prefix: string, depth: number | undefined,
  limit: number, offset: number,
) {
  const conditions = ["workspace_id = ?"];
  const args: (string | number)[] = [workspaceId];
  if (prefix) {
    conditions.push("path >= ? AND path < ?");
    args.push(prefix + "/", prefix + "0");
  }
  if (depth !== undefined) {
    conditions.push("length(path) - length(replace(path, '/', '')) < ?");
    args.push(depth + (prefix ? prefix.split("/").length : 0));
  }
  const files = db.prepare(`
    SELECT path, type, size, version FROM current_files
    JOIN file_revisions USING (workspace_id, path, version)
    WHERE ${conditions.join(" AND ")}
    ORDER BY path LIMIT ? OFFSET ?
  `).all(...args, limit + 1, offset);
  const truncated = files.length > limit;
  if (truncated) files.pop();
  return { files, truncated, nextOffset: truncated ? offset + files.length : null };
}

function fileType(path: string, text: boolean, contentType?: string) {
  const mime = contentType?.split(";", 1)[0]?.trim().toLowerCase();
  if (mime) {
    if (!mime.startsWith("text/") && mime !== "application/json") return "binary";
    if (!text) throw new ApiError(400, "INVALID_TEXT");
    return mime === "text/markdown" ? "markdown" : "text";
  }
  if (!text) return "binary";
  return /\.(md|markdown)$/i.test(path) ? "markdown" : "text";
}

export function changeFile(
  db: DatabaseSync, token: string, workspace: string, path: string,
  expected: number | undefined, blob: Awaited<ReturnType<typeof stageBlob>> | null,
  contentType?: string,
) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const { workspaceId, tokenId } = authorize(db, token, workspace, true);
    const current = db.prepare("SELECT version FROM current_files WHERE workspace_id = ? AND path = ?")
      .get(workspaceId, path);
    if ((!blob && !current) || current?.version !== expected) {
      throw new ApiError(409, "OCC_CONFLICT");
    }

    if (blob && !current) checkParents(db, workspaceId, path);
    const type = blob ? fileType(path, blob.text, contentType) : null;
    blob?.persist();
    const version = Number(db.prepare(`
      INSERT INTO revisions(parent, token_id, message)
      VALUES (coalesce((SELECT max(id) FROM revisions), 0), ?, ?)
    `).run(tokenId, (blob ? "Write " : "Delete ") + path).lastInsertRowid);
    db.prepare(`
      INSERT INTO file_revisions(workspace_id, path, version, hash, type, size)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(workspaceId, path, version, blob?.hash ?? null, type, blob?.size ?? null);
    if (blob) {
      db.prepare(`
        INSERT INTO current_files(workspace_id, path, version) VALUES (?, ?, ?)
        ON CONFLICT(workspace_id, path) DO UPDATE SET version = excluded.version
      `).run(workspaceId, path, version);
    } else {
      db.prepare("DELETE FROM current_files WHERE workspace_id = ? AND path = ?").run(workspaceId, path);
    }
    db.exec("COMMIT");
    return blob ? { path, version, type, size: blob.size } : { path, version, deleted: true };
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}
