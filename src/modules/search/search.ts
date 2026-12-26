import type { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { blobsFor } from "../../infrastructure/cas.ts";
import { fileLines, visibleFile, needsOverlay, type Snapshot, versionAuthor } from "../workspace/index.ts";
import { authorize, type authenticate } from "../access/index.ts";
import { options, page } from "../../shared/pages.ts";
import { grep } from "./grep.ts";
import { glob } from "./glob.ts";
import { ApiError, filePath, input } from "../../shared/validation.ts";

// Literal words (AND) plus an optional trailing star per token. No raw FTS syntax.
function expression(value: unknown) {
  input(typeof value === "string" && value.isWellFormed() && value.length <= 2048 && !value.includes("\0"));
  const terms = value.trim().split(/\s+/);
  input(terms.length <= 64 && terms.every(term => /[\p{L}\p{N}]/u.test(term)));
  return terms.map(term => {
    const prefix = term.endsWith("*");
    const word = prefix ? term.slice(0,-1) : term;
    return '"' + word.replaceAll('"','""') + '"' + (prefix ? "*" : "");
  }).join(" AND ");
}

// Only the changed keys are shadowed, including tombstones and binary files.
// The caller rolls back the temporary index at the end of the read transaction.
function indexDelta(db: DatabaseSync, snapshot: Snapshot, scope: Record<string, string | number | null>) {
  db.exec(`
    CREATE TEMP TABLE shadow (id INTEGER PRIMARY KEY, workspace_id INTEGER, path TEXT, UNIQUE(workspace_id,path));
    CREATE VIRTUAL TABLE temp.delta_fts USING fts5(body);
  `);
  db.prepare(`
    INSERT INTO shadow(workspace_id,path)
    SELECT p.workspace_id,p.path FROM (
      SELECT workspace_id,path FROM file_revisions WHERE version > $base
      UNION SELECT workspace_id,path FROM staged
    ) p WHERE ${visible}
  `).run({ ...scope, $base: snapshot.baseRev });
  const insert = db.prepare("INSERT INTO delta_fts(rowid,body) VALUES(?,?)");
  for (const row of db.prepare("SELECT id,workspace_id,path FROM shadow").iterate()) {
    const workspaceId = Number(row.workspace_id), path = String(row.path);
    const file = visibleFile(db,snapshot,workspaceId,path);
    if (!file || file.type === "binary") continue;
    const body = typeof file.source === "string" ? readFileSync(join(blobsFor(db),file.source),"utf8")
      : Buffer.from(file.source).toString();
    insert.run(row.id!,body);
  }
}

const visible = `
  ($ws IS NULL OR p.workspace_id=$ws) AND instr(p.path,$dir)=1
  AND ($admin OR EXISTS (SELECT 1 FROM workspace_grants g WHERE g.token_id=$token AND g.workspace_id=p.workspace_id))
`;

function matches(table: "files_fts" | "delta_fts", excludeShadow: boolean) {
  // A local hit count avoids IDF statistics from other users' documents.
  return `
    SELECT w.name AS workspace, p.workspace_id, p.path AS path,
      substr(snippet(${table},0,'[',']','…',18),1,512) AS snippet,
      (length(highlight(${table},0,'[',']')) - length(body))/2 AS score
    FROM ${table} JOIN ${table === "files_fts" ? "search_paths" : "shadow"} p ON ${table}.rowid=p.id
    JOIN workspaces w ON w.id=p.workspace_id
    WHERE ${table} MATCH $match AND ${visible}
    ${excludeShadow ? "AND NOT EXISTS (SELECT 1 FROM shadow s WHERE s.workspace_id=p.workspace_id AND s.path=p.path)" : ""}
  `;
}

export function search(db: DatabaseSync, user: ReturnType<typeof authenticate>, query: unknown, opts: unknown,
                       snapshot?: Snapshot) {
  const match = expression(query);
  const {limit, offset, data} = options(opts, ["workspace", "prefix"]);
  const scope = searchScope(db,user,data);
  const delta = !!snapshot && needsOverlay(db,snapshot);
  if (delta) indexDelta(db, snapshot, scope);
  // Resolve only the ranked page, against the same snapshot used for snippets.
  const order = "ORDER BY score DESC, workspace, path";
  const source = delta ? "visible_files" : "current_files";
  const rows = db.prepare(`
    WITH hits AS MATERIALIZED (
      ${matches("files_fts",delta)}
      ${delta ? "UNION ALL " + matches("delta_fts",false) : ""}
      ${order} LIMIT $limit OFFSET $offset
    )
    SELECT workspace, path, snippet, score, version, ${versionAuthor}
    FROM hits JOIN ${source} USING (workspace_id, path)
    ${order}
  `).iterate({...scope,$match:match,$limit:limit+1,$offset:offset});
  return page(rows,limit,offset);
}

function searchScope(db: DatabaseSync, user: ReturnType<typeof authenticate>, data: Record<string,unknown>) {
  const { workspace, prefix } = data;
  input(workspace === undefined || typeof workspace === "string");
  input(prefix === undefined || typeof prefix === "string");
  const workspaceId = workspace === undefined ? null : authorize(db,user.id,workspace,"read").workspaceId;
  const dir = prefix ? filePath(prefix) + "/" : "";
  const scope = { $ws:workspaceId, $dir:dir, $admin:Number(user.role==="admin"), $token:user.id };
  return scope;
}

export function scan(db: DatabaseSync, user: ReturnType<typeof authenticate>, snapshot: Snapshot,
                     deadline: number, method: "find" | "grep", query: unknown, opts: unknown) {
  const extra = method === "grep" ? ["glob","context","caseSensitive"] : [];
  const {limit,offset,data} = options(opts,["workspace","prefix",...extra]);
  const hits = method === "grep" ? grep(query,data) : null;
  const match = method === "find" ? glob(query) : data.glob === undefined ? null : glob(data.glob);
  const scope = searchScope(db,user,data);
  const source = needsOverlay(db,snapshot) ? "visible_files" :
    "(SELECT * FROM current_files JOIN file_revisions USING(workspace_id,path,version))";
  const rows = db.prepare(`
    SELECT w.name AS workspace, p.workspace_id, p.path, p.type, p.size, p.version, ${versionAuthor}
    FROM ${source} p JOIN workspaces w ON w.id=p.workspace_id
    WHERE ${visible} ORDER BY workspace, p.path
  `).iterate(scope);
  function check() {
    if (performance.now() >= deadline) throw new ApiError(408,"TIMEOUT");
  }
  function* results() {
    let skip = offset;
    for (const {workspace_id,...file} of rows) {
      check();
      const path = String(file.path);
      if (match && !match(path)) continue;
      if (!hits) {
        if (skip) skip--;
        else yield file;
        continue;
      }
      if (file.type === "binary") continue;
      const source = visibleFile(db,snapshot,Number(workspace_id),path)!.source;
      const {workspace,version,author} = file;
      for (const hit of hits(fileLines(db,source,Infinity),check)) {
        if (skip) skip--;
        else yield {workspace,path,version,author,...hit};
      }
    }
  }
  return page(results(),limit,offset);
}
