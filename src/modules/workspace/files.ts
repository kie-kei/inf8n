import type { DatabaseSync } from "node:sqlite";
import type { stageBlob } from "../../infrastructure/cas.ts";
import { authorize, checkPathPolicy } from "../access/index.ts";
import { applyRevision, beginRevision, trustSavedHelpers, requireSnapshot } from "./revisions.ts";
import { page } from "../../shared/pages.ts";
import { transaction } from "../../infrastructure/storage.ts";
import { ApiError } from "../../shared/validation.ts";

// With BINARY collation, '0' immediately follows '/': only descendants match.
function descendantBounds(path: string) {
  return [path + "/", path + "0"] as const;
}

export function checkPathConflicts(db: DatabaseSync, workspaceId: number, path: string,
                                   table: "current_files" | "visible_files" = "current_files", exclude = "") {
  const parent = db.prepare(`SELECT 1 FROM ${table} WHERE workspace_id = ? AND path = ?`);
  for (let i = path.indexOf("/"); i !== -1; i = path.indexOf("/", i + 1)) {
    if (path.slice(0, i) !== exclude && parent.get(workspaceId, path.slice(0, i))) throw new ApiError(409, "PATH_CONFLICT");
  }
  const child = db.prepare(`
    SELECT 1 FROM ${table} WHERE workspace_id = ? AND path >= ? AND path < ? AND path != ? LIMIT 1
  `).get(workspaceId, ...descendantBounds(path), exclude);
  if (child) throw new ApiError(409, "PATH_CONFLICT");
}

// Resolve against all tokens, including revoked ones. A staged row has no version.
export const versionAuthor = `(SELECT t.name FROM revisions r JOIN tokens t ON t.id = r.token_id
  WHERE r.id = version) AS author`;

export function latestFile(db: DatabaseSync, workspaceId: number, path: string, rev = Number.MAX_SAFE_INTEGER) {
  // Select before checking hash: a tombstone must mask earlier versions.
  return db.prepare(`
    SELECT version, hash, type, size, ${versionAuthor} FROM file_revisions
    WHERE workspace_id = ? AND path = ? AND version <= ?
    ORDER BY version DESC LIMIT 1
  `).get(workspaceId, path, rev);
}

export function readFile(db: DatabaseSync, workspaceId: number, path: string, rev?: number) {
  if (rev !== undefined) requireSnapshot(db, rev);
  const row = latestFile(db, workspaceId, path, rev);
  if (row?.hash == null) throw new ApiError(404, "NOT_FOUND");
  return { hash: String(row.hash), type: String(row.type), size: Number(row.size), version: Number(row.version), author: String(row.author) };
}

interface TreeOptions {
  prefix: string;
  depth?: number;
  limit: number;
  offset: number;
}

export function tree(db: DatabaseSync, workspaceId: number, options: TreeOptions, overlay = false) {
  const { prefix, depth, limit, offset } = options;
  const conditions = ["workspace_id = ?"];
  const args: (string | number)[] = [workspaceId];
  if (prefix) {
    conditions.push("path >= ? AND path < ?");
    args.push(...descendantBounds(prefix));
  }
  if (depth !== undefined) {
    conditions.push("length(path) - length(replace(path, '/', '')) < ?");
    args.push(depth + (prefix ? prefix.split("/").length : 0));
  }
  const source = overlay ? "visible_files" :
    "current_files JOIN file_revisions USING (workspace_id, path, version)";
  const rows = db.prepare(`
    SELECT path, type, size, version, ${versionAuthor} FROM ${source}
    WHERE ${conditions.join(" AND ")}
    ORDER BY path LIMIT ? OFFSET ?
  `).iterate(...args, limit + 1, offset);
  const { items: files, ...pagination } = page(rows, limit, offset);
  return { files, ...pagination };
}

export function fileType(path: string, text: boolean, contentType?: string) {
  const mime = contentType?.split(";", 1)[0]?.trim().toLowerCase();
  if (mime) {
    if (!mime.startsWith("text/") && mime !== "application/json") return "binary";
    if (!text) throw new ApiError(400, "INVALID_TEXT");
    return mime === "text/markdown" ? "markdown" : "text";
  }
  if (!text) return "binary";
  return /\.(md|markdown)$/i.test(path) ? "markdown" : "text";
}

interface FileChange {
  token: string;
  workspace: string;
  path: string;
  expected?: number;
  blob: Awaited<ReturnType<typeof stageBlob>> | null;
  contentType?: string;
}

export function changeFile(db: DatabaseSync, change: FileChange) {
  const { token, workspace, path, expected, blob, contentType } = change;
  return transaction(db, () => {
    const { workspaceId, tokenId, admin, sdk } = authorize(db, token, workspace, "write");
    const latest = latestFile(db, workspaceId, path);
    const exists = latest?.hash != null;
    if (!admin) checkPathPolicy(db, workspaceId, path, !exists && blob ? "create" : "modify", sdk);
    const matches = expected === undefined ? !exists : expected === (latest?.version ?? 0);
    if (!matches || (!blob && !exists)) throw new ApiError(409, "OCC_CONFLICT");

    if (!exists) checkPathConflicts(db, workspaceId, path);
    const type = blob ? fileType(path, blob.text, contentType) : null;
    blob?.persist();
    const version = beginRevision(db, tokenId, (blob ? "Write " : "Delete ") + path);
    db.prepare(`
      INSERT INTO file_revisions(workspace_id, path, version, hash, type, size)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(workspaceId, path, version, blob?.hash ?? null, type, blob?.size ?? null);
    if ((admin || sdk) && path.startsWith(".sdk/")) trustSavedHelpers(db, version);
    applyRevision(db, version);
    const metadata = blob ? { path, version, type, size: blob.size } : { path, version, deleted: true };
    return { workspaceId, created: !exists, metadata };
  });
}
