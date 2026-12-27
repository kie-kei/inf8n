import type { DatabaseSync } from "node:sqlite";
import { authorize, checkPathPolicy } from "../access/index.ts";
import { ApiError, filePath, input, object } from "../../shared/validation.ts";
import { checkPathConflicts, latestFile } from "./files.ts";
import { isPositiveSafeInteger, sectionSpan } from "./markdown.ts";
import { charge, content, stageEntry, key, visibleFile, type Entry, type Snapshot } from "./staging.ts";

function text(value: unknown): asserts value is string {
  input(typeof value === "string");
  if (!value.isWellFormed() || value.includes("\0")) throw new ApiError(400, "INVALID_TEXT");
}

function checkSize(size: number, available: number) {
  if (size > available) throw new ApiError(413, "STAGING_LIMIT");
}

function replaceLiteral(source: Buffer, oldText: string, newText: string, all: boolean, available: number) {
  const needle = Buffer.from(oldText);
  function* matches() {
    for (let at = source.indexOf(needle); at !== -1; at = source.indexOf(needle, at + needle.length)) yield at;
  }
  let replacements = 0;
  for (const _ of matches()) replacements++;
  if (!replacements) throw new ApiError(404, "MATCH_NOT_FOUND");
  if (!all && replacements > 1) throw new ApiError(409, "MULTIPLE_MATCHES", {count: replacements});
  if (oldText === newText) return { bytes: source, replacements };

  // Allocate just the final buffer, even for millions of single-byte matches.
  const size = source.length + replacements * (Buffer.byteLength(newText) - needle.length);
  checkSize(size, available);
  const bytes = Buffer.allocUnsafe(size);
  const replacement = Buffer.from(newText);
  let from = 0, to = 0;
  for (const at of matches()) {
    to += source.copy(bytes, to, from, at);
    to += replacement.copy(bytes, to);
    from = at + needle.length;
  }
  source.copy(bytes, to, from);
  return { bytes, replacements };
}

function replaceSection(db: DatabaseSync, source: Buffer, id: number, value: string, available: number) {
  const {start, end} = sectionSpan(db, source, id);
  const section = source.subarray(start, end);
  if (end < source.length && value && !value.endsWith("\n")) {
    value += section.includes("\r\n") ? "\r\n" : "\n";
  }
  const replacementLength = Buffer.byteLength(value);
  const replacement = replacementLength === section.length ? Buffer.from(value) : null;
  if (replacement && section.equals(replacement)) return source;
  checkSize(source.length - section.length + replacementLength, available);
  return Buffer.concat([source.subarray(0, start), replacement ?? Buffer.from(value), source.subarray(end)]);
}

function move(db: DatabaseSync, snapshot: Snapshot, entry: Entry, to: string, admin: boolean, sdk: boolean, maxBytes: number) {
  const {workspaceId, path} = entry;
  input(path !== to);
  const target = snapshot.changes.get(key({workspaceId,path:to}));
  if (snapshot.changes.get(key(entry))?.unresolvedConflict || (target?.unresolvedConflict && !target.bytes))
    throw new ApiError(409,"OCC_CONFLICT");
  const base = latestFile(db, workspaceId, to, snapshot.baseRev);
  if (!admin) checkPathPolicy(db, workspaceId, to, base?.hash ? "modify" : "create", sdk);
  const {type, bytes} = content(db, snapshot, workspaceId, path, maxBytes, "STAGING_LIMIT");
  if (visibleFile(db, snapshot, workspaceId, to)) throw new ApiError(409, "PATH_CONFLICT");
  checkPathConflicts(db, workspaceId, to, "visible_files", path);

  const destination = {...entry, path: to, type, bytes};
  const updates = [stageEntry(db, snapshot, entry), stageEntry(db, snapshot, destination)];
  return { updates, result: {from: path, to, type, size: bytes.length} };
}

export function editStaged(db: DatabaseSync, snapshot: Snapshot, tokenId: number, method: string, args: unknown[], maxBytes: number) {
  const [workspace, name] = args;
  input(typeof workspace === "string" && typeof name === "string");
  const path = filePath(name);
  const {workspaceId, admin, sdk} = authorize(db, tokenId, workspace, "write");
  if (!admin) checkPathPolicy(db, workspaceId, path, "modify", sdk);
  const entry: Entry = {workspace, workspaceId, path, type: null, bytes: null};
  if (method === "move") {
    const [,, to] = args;
    input(args.length === 3 && typeof to === "string");
    return move(db, snapshot, entry, filePath(to), admin, sdk, maxBytes);
  }
  const [,, target, value, opts = {}] = args;
  input(args.length === 4 || (method === "edit" && args.length === 5));
  let replaceAll = false;
  if (method === "edit") {
    text(target);
    input(target.length > 0);
    text(value);
    object(opts, ["replaceAll"]);
    input(opts.replaceAll === undefined || typeof opts.replaceAll === "boolean");
    replaceAll = opts.replaceAll === true;
  } else {
    input(isPositiveSafeInteger(target));
    text(value);
  }
  const {type, bytes: source} = content(db, snapshot, workspaceId, path, maxBytes, "STAGING_LIMIT");
  const id = key(entry);
  let available = maxBytes - charge(entry);
  for (const [other, change] of snapshot.changes) if (other !== id) available -= charge(change);
  let bytes: Buffer;
  let result: { path: string; type: Entry["type"]; size: number; replacements?: number };
  if (method === "edit") {
    if (type === "binary") throw new ApiError(400, "NOT_TEXT");
    const edited = replaceLiteral(source, target as string, value, replaceAll, available);
    bytes = edited.bytes;
    result = {path, type, size: bytes.length, replacements: edited.replacements};
  } else {
    if (type !== "markdown") throw new ApiError(400, "NOT_MARKDOWN");
    bytes = replaceSection(db, source, target as number, value, available);
    result = {path, type, size: bytes.length};
  }
  if (bytes === source) return {result};
  checkPathConflicts(db, workspaceId, path, "visible_files");
  entry.type = type;
  entry.bytes = bytes;
  return {updates: [stageEntry(db, snapshot, entry)], result};
}
