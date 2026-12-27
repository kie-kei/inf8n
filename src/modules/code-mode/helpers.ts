import type { DatabaseSync } from "node:sqlite";
import { sha256 } from "../../infrastructure/idempotency.ts";
import type { authenticate } from "../access/index.ts";

const reserved = new Set(["__proto__", "constructor", "prototype", "toString", "valueOf",
  "hasOwnProperty", "isPrototypeOf", "propertyIsEnumerable", "toLocaleString", "then"]);
export const helperLimit = 65536;
const diagnostics = ["UNTRUSTED", "NOT_TEXT", "TOO_LARGE"] as const;
type Diagnostic = typeof diagnostics[number];
type File = { path: string; hash: string; type: string };
export type Helper = { workspace: string; name: string };
type Candidate = Helper & File & { depsHash: string; error?: Diagnostic };

// With no revision, the caller holds the start transaction at HEAD. Otherwise
// resolve the last version first, including tombstones, never the draft overlay.
export function catalog(db: DatabaseSync, id: number, rev?: number) {
  const sources: File[] = [];
  const entries: (File & {name:string; error?:Diagnostic})[] = [];
  const rows = db.prepare(`
    SELECT f.path,f.hash,f.type,f.size,t.version AS trusted FROM file_revisions f
    ${rev === undefined ? "JOIN current_files USING(workspace_id,path,version)" : ""}
    LEFT JOIN sdk_trusted_versions t USING(workspace_id,path,version)
    WHERE f.workspace_id=? AND f.path GLOB '.sdk/*.js' AND f.hash IS NOT NULL
      ${rev === undefined ? "" : `AND f.version=(SELECT max(version) FROM file_revisions
        WHERE workspace_id=f.workspace_id AND path=f.path AND version<=?)`}
    ORDER BY f.path`).iterate(id,...(rev === undefined ? [] : [rev]));
  for (const row of rows) {
    const file = {path:String(row.path),hash:String(row.hash),type:String(row.type)};
    const error = !row.trusted ? "UNTRUSTED" : file.type === "binary" ? "NOT_TEXT"
      : Number(row.size) > helperLimit ? "TOO_LARGE" : undefined;
    if (!error) sources.push(file);
    const name = file.path.slice(5,-3);
    if (/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(name) && !reserved.has(name))
      entries.push({...file,name,error});
  }
  const depsHash = sha256(JSON.stringify(sources.map(f => [f.path,f.hash,f.type])));
  return {sources,entries,depsHash};
}

export function selectHelpers(db: DatabaseSync, user: ReturnType<typeof authenticate>, rev?: number) {
  const workspaces = db.prepare(`SELECT id,name FROM workspaces w
    WHERE (? OR EXISTS(SELECT 1 FROM workspace_grants g WHERE g.workspace_id=w.id AND g.token_id=?))
    AND EXISTS(SELECT 1 FROM ${rev === undefined ? "current_files" : "file_revisions"}
      WHERE workspace_id=w.id AND path GLOB '.sdk/*.js')
    ORDER BY name`).iterate(Number(user.role==="admin"),user.id);
  const items: Candidate[] = [];
  const counts = new Map<string,number>();
  const pending: Candidate[] = [];
  let truncated = false;
  function add(item: Candidate) {
    const count = counts.get(item.workspace) ?? 0;
    if (count >= 32 || items.length >= 64) truncated = true;
    else {
      items.push(item);
      counts.set(item.workspace,count+1);
    }
  }
  for (const ws of workspaces) {
    const {entries,depsHash} = catalog(db,Number(ws.id),rev);
    for (const entry of entries) {
      const item = {...entry,workspace:String(ws.name),depsHash};
      if (!entry.error) add(item);
      else if (rev === undefined) pending.push(item);
    }
  }
  for (const error of diagnostics) for (const item of pending) if (item.error === error) add(item);
  return {items,truncated};
}

export function metadata(db: DatabaseSync, item: Candidate) {
  const {workspace,name,hash,type,depsHash} = item;
  if (item.error) return {workspace,name,error:item.error};
  const row = db.prepare("SELECT * FROM sdk_helper_cache WHERE hash=? AND type=? AND deps_hash=?")
    .get(hash,type,depsHash);
  if (row?.error) return {workspace,name,error:String(row.error)};
  return {workspace,name,exports:row?.exports_json ? JSON.parse(String(row.exports_json)) : null,
    summary:row?.summary ?? null};
}
