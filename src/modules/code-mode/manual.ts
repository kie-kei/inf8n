import type { DatabaseSync } from "node:sqlite";
import type { authenticate } from "../access/index.ts";

const modules = [
  {
    route: "whoami", permission: "read", methods: ["whoami"],
    summary: "sdk.whoami() returns {name,role}. Compare author.",
    help: "sdk.whoami() returns {name,role} for your token. Names are immutable and unique even after revocation. Возвращает имя и роль токена. Имя неизменно и остаётся занятым после отзыва.",
  },
  {
    route: "workspaces", permission: "read", methods: ["workspaces"],
    summary: "sdk.workspaces({limit,offset}) returns {items,truncated,nextOffset}. Start at offset 0.",
    help: "sdk.workspaces({limit,offset}): visible workspaces by name. Limit 1–500 (default 100). Start at offset 0. Repeat with nextOffset until null.",
  },
  {
    route: "ext", permission: "read", methods: [],
    summary: "sdk.ext[ws][name]: lazy helpers.",
    help: "sdk.ext[ws][name] loads a committed .sdk/name.js ES module at the run's initial snapshot with your permissions (call Object.keys to list). Only admins or agents with rw + sdk can write .sdk/*; commit and refresh/start to test changes in a new run. Entry name must match [A-Za-z_][A-Za-z0-9_]{0,63} (no hyphens or Object/then reserved names); nested .sdk/sub/*.js files are internal imports only. Relative imports must stay under .sdk/*.js (max 16 modules, 64 KiB text per file); no top-level await. Keep sdk.* calls inside exported functions; background probe inspects exports without sdk. Describe helpers via export const description = '...' or a leading // @summary ... line (single-line, up to 120 UTF-8 bytes).",
  },
  {
    route: "tree", permission: "read", methods: ["tree","ls"],
    summary: "tree(ws,prefix?,depth?,opts?), ls (depth 1).",
    help: "sdk.tree(ws,prefix?,depth?,opts?) or sdk.ls(ws,prefix?,depth?,opts?). File paths relative to workspace. Files include version and author (both null for staged files). version и author — версия и имя автора; для черновиков оба равны null. Directory prefix excludes the file itself. ls defaults to depth 1, tree unlimited. Use null to skip an argument; opts = {limit,offset}.",
  },
  {
    route: "search", permission: "read", methods: ["search"],
    summary: "search(query,{workspace?,prefix?,limit?,offset?}); suffix * for word prefixes.",
    help: "sdk.search(query,{workspace,prefix,limit,offset}): literal words (AND). A trailing * matches word prefixes. Hits include version and author of the matched snapshot content (both null for staged files). version и author относятся к найденному тексту; для черновиков оба равны null. Text and Markdown only, ordered by hit count then workspace and path.",
  },
  {
    route: "find", permission: "read", methods: ["find"],
    summary: "find(glob,opts) matches paths.",
    help: "sdk.find(pattern,{workspace,prefix,limit,offset}) matches full paths including dotfiles. * and ? stay within segments; ** spans zero or more segments. Returns workspace,path,type,size,version,author.",
  },
  {
    route: "grep", permission: "read", methods: ["grep"],
    summary: "grep(literal,{glob?,context?,caseSensitive?,...opts}) returns matching lines.",
    help: "sdk.grep(literal,{workspace,prefix,glob,context,caseSensitive,limit,offset}) searches text and Markdown, ignoring case by default. Returns one hit per line (1-based), with optional before/after context (0–5). Lines are capped at 2048 bytes. See find for glob syntax.",
  },
  {
    route: "outline", permission: "read", methods: ["outline","readSection","readLines"],
    summary: "readLines(ws,path,start,end) is 1-based inclusive. For Markdown, outline(ws,path) then readSection(ws,path,id).",
    help: "sdk.outline(ws,path) returns Markdown headings with line, level, title, size in UTF-8 bytes and id. Pass id to sdk.readSection(ws,path,id) to include nested sections. Refresh outline after edits. sdk.readLines(ws,path,start,end) reads text lines, 1-based inclusive.",
  },
  {
    route: "files", permission: "read", methods: ["read","readBase64"],
    summary: "read(ws,path) for text, readBase64 for bytes.",
    help: "read(ws,path) returns text. readBase64(ws,path) returns bytes in standard padded Base64.",
  },
  {
    route: "files", permission: "write", methods: ["write","writeBase64","append","delete"],
    summary: "Stage write(ws,path,text), writeBase64(ws,path,b64,mime?), append(ws,path,text), delete(ws,path).",
    help: "write and writeBase64 stage text and bytes. append preserves type and requires existing text. delete stages removal. All take workspace and path first.",
  },
  {
    route: "edit", permission: "write", methods: ["edit","replaceSection","move"],
    summary: "edit(ws,path,old,new,{replaceAll?}), replaceSection(ws,path,id,text), move(ws,from,to).",
    help: "sdk.edit(ws,path,oldText,newText,{replaceAll?}) replaces one literal match or all non-overlapping matches. sdk.replaceSection(ws,path,headingId,newContent) replaces the Markdown heading and subtree from outline; empty deletes. sdk.move(ws,fromPath,toPath) never overwrites. All preserve type and stage changes.",
  },
  {
    route: "session", permission: "read", methods: ["status","diff","discard","refresh"],
    summary: "Inspect status(opts), diff(opts), diff(ws,path,{context,limit,offset}) pages hunks. discard() clears staging; refresh() needs empty staging.",
    help: "",
  },
  {
    route: "commit", permission: "write", methods: ["commit", "rebase", "unstage"],
    summary: "sdk.commit(msg,{idempotencyKey?}) saves atomically (8 KiB UTF-8). Errors revert to run start or last save. OCC_CONFLICT keeps edits: rebase(), inspect status({conflictsOnly:true}), rewrite or unstage(ws,path).",
    help: "commit(msg,{idempotencyKey?}) accepts 8192 UTF-8 bytes (MESSAGE_LIMIT). A key retries one operation for 7 days, not the script. Check diff(ws,path,{limit,offset,context}) for unified hunks or binary metadata. After OCC_CONFLICT use rebase() to advance to HEAD. Inspect status({conflictsOnly:true}), readAt(ws,path,baseVersion) and diff. Resolve each conflict by writing merged content or unstage(ws,path) to drop that draft.",
  },
  {
    route: "history", permission: "read", methods: ["history","readAt"],
    summary: "history(opts) lists saved revisions newest first; history({rev}) lists changes. readAt(ws,path,rev) ignores staging.",
    help: "sdk.history({limit,offset}) returns visible committed headers including author, not staging. sdk.history({rev,limit,offset}) pages visible changes with author at the revision level. Поле author содержит имя автора ревизии, а не отдельного изменения. sdk.readAt(ws,path,rev) returns text or {type:'binary',base64,version,size}. These reads can see commits newer than your snapshot.",
  },
  {
    route: "rollback", permission: "admin", methods: ["rollback"],
    summary: "Admin rollback(rev,{workspace?}) needs empty staging and current base_rev. Omit options to restore ALL workspaces.",
    help: "Admin: sdk.rollback(rev,{workspace}) restores one workspace. sdk.rollback(rev) restores ALL workspaces. Requires empty staging and current base_rev. Success creates a revision and advances base_rev. Review history before refreshing a stale session.",
  },
  {
    route: "publish", permission: "publish", methods: ["publish"],
    summary: "publish(ws,path,title?,{idempotencyKey?}) immediately shares saved Markdown at base_rev. Survives errors. Check links before retrying.",
    help: "sdk.publish(ws,path,title?,{idempotencyKey?}) retries the same revision and title by key for 7 days; returns {url,slug,rev}. Requires admin or rw + publish. Shares saved Markdown at base_rev immediately, never attachments. A staged path fails. Publication survives errors and token revocation. Ask admin to list/revoke links.",
  },
  {
    route: "help", permission: "read", methods: ["help"],
    summary: "",
    help: "",
  },
] as const;

export const knownMethods = new Set<string>(modules.flatMap(m => [...m.methods]));

export function registry(db: DatabaseSync, user: ReturnType<typeof authenticate>) {
  const admin = user.role === "admin";
  const grants = user.role === "agent" && db.prepare(`
    SELECT max(access='rw') AS writable, max(access='rw' AND c.capability IS NOT NULL) AS publish
    FROM workspace_grants g LEFT JOIN token_capabilities c
      ON c.token_id=g.token_id AND c.workspace_id=g.workspace_id AND c.capability='publish'
    WHERE g.token_id=?
  `).get(user.id);
  const allowed = {
    read: true, admin,
    write: admin || !!(grants && grants.writable),
    publish: admin || !!(grants && grants.publish),
  };
  const routes = new Map<string, typeof modules[number]["route"]>();
  const topics = new Map<string,string>();
  const summaries = [];
  for (const mod of modules) {
    if (!allowed[mod.permission]) continue;
    for (const name of mod.methods) routes.set(name,mod.route);
    if (mod.summary) summaries.push(mod.summary);
    if (mod.help) topics.set(mod.route, [topics.get(mod.route),mod.help].filter(Boolean).join(" "));
  }
  const manual = `Run: session_id and JS async function body. Return JSON; console.log/warn/error → stdout. Fresh globals; no imports, host APIs or network.
Synchronous sdk methods read a snapshot plus staging. Lists take limit (1–500) and offset.
${summaries.join("\n")}
Reopen expired sessions with start; check history before retrying lost responses.
sdk.help(topic) topics: ${[...topics.keys()].join(", ")}. Limits: 10 s, 32 MiB guest, 128 KiB source, 1 MiB output.`;
  return {routes,topics,manual};
}
