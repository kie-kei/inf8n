import type { DatabaseSync } from "node:sqlite";
import { sha256 } from "../../infrastructure/idempotency.ts";
import type { authenticate } from "../access/index.ts";

const reserved = new Set(["__proto__", "constructor", "prototype", "toString", "valueOf",
  "hasOwnProperty", "isPrototypeOf", "propertyIsEnumerable", "toLocaleString", "then"]);
export type Helper = { workspace: string; name: string };
export type PreviewHelper = Helper & ({error:string} | {exports:string[] | null;summary:string | null});

export function helperError(trusted: boolean, type: string, size: number) {
  if (!trusted) return "UNTRUSTED";
  if (type === "binary") return "NOT_TEXT";
  if (size > 65536) return "TOO_LARGE";
  return null;
}

export function registerHelpers(db: DatabaseSync) {
  const options = {deterministic:true,directOnly:true};
  db.function("sdk_digest",options,json=>sha256(String(json)));
  db.function("sdk_error",options,(trusted,type,size)=>helperError(!!trusted,String(type),Number(size)));
  db.function("sdk_name",options,path=>{
    const name = String(path).slice(5,-3);
    return /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(name) && !reserved.has(name) ? name : null;
  });
}

// Start holds the transaction at HEAD. Run and probe must resolve the latest
// version at a fixed revision, including tombstones, never the draft overlay.
function files(current: boolean, scope: string) {
  return `SELECT w.name AS workspace,f.workspace_id,f.path,f.hash,f.type,
      sdk_name(f.path) AS name,sdk_error(t.version,f.type,f.size) AS blocked
    FROM workspaces w JOIN file_revisions f ON w.id=f.workspace_id
    ${current ? "JOIN current_files USING(workspace_id,path,version)" : ""}
    LEFT JOIN sdk_trusted_versions t USING(workspace_id,path,version)
    WHERE ${scope} AND f.path GLOB '.sdk/*.js' AND f.hash IS NOT NULL
    ${current ? "" : `AND f.version=(SELECT max(version) FROM file_revisions
      WHERE workspace_id=f.workspace_id AND path=f.path AND version<=$rev)`}`;
}

const visible = `($admin OR EXISTS(SELECT 1 FROM workspace_grants g
  WHERE g.workspace_id=w.id AND g.token_id=$token))`;
const dependencies = `SELECT workspace_id,
    sdk_digest(json_group_array(json_array(path,hash,type) ORDER BY path)) AS deps_hash
  FROM files WHERE blocked IS NULL GROUP BY workspace_id`;

export function catalog(db: DatabaseSync, workspaceId: number, rev: number) {
  return db.prepare(`WITH files AS (${files(false,"w.id=$workspace")}), deps AS (${dependencies})
    SELECT path,name,hash,type,deps_hash,exports_json IS NULL AND error IS NULL AS missing
    FROM files JOIN deps USING(workspace_id)
    LEFT JOIN sdk_helper_cache USING(hash,type,deps_hash)
    WHERE blocked IS NULL ORDER BY path`).all({$workspace:workspaceId,$rev:rev});
}

// Cached errors are advisory. Only the version policy determines admission.
// Apply both caps in the same order, before trimming the preview to its byte budget.
export function selectHelpers(db: DatabaseSync, user: ReturnType<typeof authenticate>, rev?: number) {
  const preview = rev === undefined;
  const query = preview ? `WITH files AS (${files(true,visible)}), deps AS (${dependencies})
    SELECT workspace,name,blocked,error,exports_json,summary
    FROM files LEFT JOIN deps USING(workspace_id)
    LEFT JOIN sdk_helper_cache USING(hash,type,deps_hash)
    WHERE name IS NOT NULL
    ORDER BY CASE blocked WHEN 'UNTRUSTED' THEN 1 WHEN 'NOT_TEXT' THEN 2 WHEN 'TOO_LARGE' THEN 3 ELSE 0 END,
      workspace,path` : `WITH files AS (${files(false,visible)})
    SELECT workspace,name FROM files WHERE name IS NOT NULL AND blocked IS NULL ORDER BY workspace,path`;
  const args = {$admin:Number(user.role==="admin"),$token:user.id};
  const items: Helper[] = [];
  const metadata: PreviewHelper[] = [];
  const counts = new Map<string,number>();
  let truncated = false;
  for (const row of db.prepare(query).iterate(preview ? args : {...args,$rev:rev})) {
    if (items.length >= 64) { truncated = true; break; }
    const workspace = String(row.workspace);
    const count = counts.get(workspace) ?? 0;
    if (count >= 32) { truncated = true; continue; }
    counts.set(workspace,count+1);
    const item = {workspace,name:String(row.name)};
    items.push(item);
    if (!preview) continue;
    const error = row.blocked ?? row.error;
    metadata.push(error ? {...item,error:String(error)} : {...item,
      exports:row.exports_json ? JSON.parse(String(row.exports_json)) : null,
      summary:row.summary === null ? null : String(row.summary)});
  }
  return {items,metadata,truncated};
}
