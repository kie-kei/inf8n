export const manual = `Pass session_id and a JavaScript async function body to run. Use return for JSON results; console.log/warn/error go to stdout. Each run has fresh globals. No imports, host APIs or network.
SDK methods are synchronous. sdk.workspaces({limit:100, offset:0}) returns {items, truncated, nextOffset}; start at offset 0, not after this preview. Lists take opts with limit (1–500) and offset.
Read a snapshot plus your staging. Methods on sdk:
tree(ws,prefix?,depth?,opts?), ls (depth 1), search(query,{workspace?,prefix?,limit?,offset?}); suffix * for prefix matches.
read(ws,path) for text, readBase64 for bytes. readLines(ws,path,start,end) is 1-based inclusive. For Markdown, outline(ws,path) then readSection(ws,path,id).
Stage with write(ws,path,text), writeBase64(ws,path,b64,mime?), append(ws,path,text), delete(ws,path). Inspect status(opts), diff(opts), diff(ws,path,opts). Commit atomically via sdk.commit(message), up to 8 KiB UTF-8. Errors revert this run to its start or latest successful commit/rollback. Only OCC_CONFLICT on commit keeps the attempted edits: collect status({conflictsOnly:true}) and diff before discard(), refresh() and retry.
history(opts) lists committed revisions newest first; history({rev}) lists visible changes. readAt(ws,path,rev) ignores staging. Admin rollback(rev,{workspace?}) needs empty staging and current base_rev. Omit options to restore ALL workspaces. Reopen expired sessions with start; check history before retrying lost responses.
publish(ws,path,title?) immediately shares saved Markdown at base_rev. Survives later errors. Ask admin to check links before retrying.
sdk.help(topic) topics: workspaces, tree, search, outline, files, commit, history, rollback, publish. Limits: 10 s, 32 MiB guest, 128 KiB source, 1 MiB output.`;

export const help: Record<string,string> = {
  workspaces: "sdk.workspaces({limit,offset}): visible workspaces by name. Limit 1–500 (default 100). Start at offset 0. Repeat with nextOffset until null.",
  tree: "sdk.tree(ws,prefix?,depth?,opts?) or sdk.ls(ws,prefix?,depth?,opts?). File paths relative to workspace. Directory prefix excludes the file itself. ls defaults to depth 1, tree unlimited. Use null to skip an argument; opts = {limit,offset}.",
  search: "sdk.search(query,{workspace,prefix,limit,offset}): literal words (AND). A trailing * matches word prefixes. Text and Markdown only, ordered by hit count then workspace and path.",
  outline: "sdk.outline(ws,path) returns Markdown headings with line, level, title, size in UTF-8 bytes and id. Pass id to sdk.readSection(ws,path,id) to include nested sections. Refresh outline after edits. sdk.readLines(ws,path,start,end) reads text lines, 1-based inclusive.",
  files: "read/write text; readBase64/writeBase64 for any bytes (standard padded Base64). append preserves type and requires existing text. delete stages removal. All take workspace and path first.",
  history: "sdk.history({limit,offset}) returns visible committed headers, not staging. sdk.history({rev,limit,offset}) pages visible changes in that revision. sdk.readAt(ws,path,rev) returns text or {type:'binary',base64,version,size}. These reads can see commits newer than your snapshot.",
  rollback: "Admin: sdk.rollback(rev,{workspace}) restores one workspace. sdk.rollback(rev) restores ALL workspaces. Requires empty staging and current base_rev. Success creates a revision and advances base_rev. Review history before refreshing a stale session.",
  publish: "sdk.publish(ws,path,title?) returns {url,slug,rev}. Requires admin or rw + publish. Shares saved Markdown at base_rev immediately, never attachments. A staged path fails. Publication survives errors, rollback and token revocation. Ask admin to list/revoke links.",
  commit: "Check status() and diff() before commit(message). Maximum 8192 UTF-8 bytes (MESSAGE_LIMIT). diff(ws,path,{limit,offset}) compares changed lines or binary metadata. OCC_CONFLICT keeps staging. Save your changes, discard(), refresh(), then reapply. Do not retry blindly.",
};
