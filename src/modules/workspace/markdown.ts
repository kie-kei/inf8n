import type { DatabaseSync } from "node:sqlite";
import { authorize } from "../access/index.ts";
import { fileLines } from "./lines.ts";
import { rpcLimit } from "../../shared/limits.ts";
import { visibleFile, type Snapshot } from "./staging.ts";
import { ApiError, filePath, input } from "../../shared/validation.ts";

interface Heading {
  id: number;
  line: number;
  level: number;
  title: string;
  size: number;
}

// Probe only a leading YAML mapping. An unclosed delimiter or a thematic
// break before regular prose must not hide the rest of the document.
function frontmatterEnd(lines: Iterable<string>) {
  let line = 0, mapping = false;
  for (const raw of lines) {
    line++;
    const text = raw.trimEnd();
    if (line === 1) {
      if (!/^\uFEFF?---$/.test(text)) return 0;
    } else if (text === "---" || text === "...") {
      return mapping ? line : 0;
    } else if (!mapping && text && !text.trimStart().startsWith("#")) {
      if (!/^\s*\S.*:(?:\s|$)/.test(text)) return 0;
      mapping = true;
    }
  }
  return 0;
}

// Scan source lines rather than rendered HTML. Offsets refer to the unmodified
// UTF-8 bytes, including CRLF and the newline immediately before a sibling.
function outline(lines: Iterable<string>, skip: number, target?: { id: number; start: number }) {
  const headings: Heading[] = [];
  const stack: {heading: Heading; start: number}[] = [];
  let previous: { title: string; start: number; line: number } | undefined;
  let line = 0, offset = 0, budget = rpcLimit;
  let fence: RegExp | undefined;
  let continuation = false;
  function close(level: number, end: number) {
    while (stack.length && stack.at(-1)!.heading.level >= level) {
      const current = stack.pop()!;
      current.heading.size = end - current.start;
    }
  }
  for (const raw of lines) {
    line++;
    const start = offset;
    offset += Buffer.byteLength(raw) + 1;
    if (line <= skip) continue;
    const text = raw.replace(/\r$/, "");
    const candidate = previous;
    previous = undefined;
    if (fence) {
      if (fence.test(text)) fence = undefined;
      continue;
    }
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(text);
    if (marker && !(marker[1]![0] === "`" && marker[2]!.includes("`"))) {
      continuation = false;
      fence = new RegExp("^ {0,3}" + marker[1]![0] + "{" + marker[1]!.length + ",}[ \\t]*$");
      continue;
    }
    const heading = /^ {0,3}(#{1,6})(?=[ \t]|$)(.*)$/.exec(text);
    const underline = /^ {0,3}(=+|-+)[ \t]*$/.exec(text);
    // A lazy continuation belongs to the preceding list/quote, not to
    // a new Setext paragraph. A blank line or block break ends that context.
    if (!text.trim() || heading || underline || /^ {0,3}(?:\*[ \t]*){3,}$|^ {0,3}(?:_[ \t]*){3,}$/.test(text)) {
      continuation = false;
    } else if (/^ {0,3}(?:>|(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$))/.test(text)) {
      continuation = true;
    }
    if (!heading && !(underline && candidate)) {
      if (text.trim() && !continuation && !underline && !/^(?: {4}| {0,3}\t)/.test(text)) {
        previous = { title:text.trim(), start, line };
      }
      continue;
    }
    const level = heading ? heading[1]!.length : underline![1]![0] === "=" ? 1 : 2;
    const {title, start: startOffset, line: id} = heading
      ? { title: heading[2]!.replace(/[ \t]+#+[ \t]*$/, "").trim(), start, line } : candidate!;
    close(level, startOffset);
    if (target !== undefined) {
      if (headings.length && !stack.length) break;
      if (id !== target.id) continue;
      target.start = startOffset;
    } else {
      budget -= 96 + Buffer.byteLength(JSON.stringify(title));
      if (budget < 0) throw new ApiError(413,"RPC_LIMIT");
    }
    const item = { id, line:id, level, title, size:0 };
    headings.push(item);
    stack.push({heading:item,start:startOffset});
  }
  close(1, offset - 1);
  return headings;
}

// For editing, retain only the requested heading, without RPC output limits.
export function sectionSpan(db: DatabaseSync, bytes: Buffer, id: number) {
  const lines = () => fileLines(db, bytes, bytes.length);
  const target = {id, start: 0};
  const [heading] = outline(lines(), frontmatterEnd(lines()), target);
  if (!heading) throw new ApiError(404, "NOT_FOUND");
  return { start: target.start, end: target.start + heading.size };
}

function range(lines: Iterable<string>, from: number, to = Infinity) {
  let line = 0, remaining = rpcLimit;
  const selected = [];
  for (const text of lines) {
    if (++line < from) continue;
    remaining -= Buffer.byteLength(text) + 1;
    if (remaining < 0) throw new ApiError(413,"RPC_LIMIT");
    selected.push(text);
    if (line === to) break;
  }
  return selected.join("\n");
}

export function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

export function navigate(db: DatabaseSync, snapshot: Snapshot, tokenId: number, method: string, args: unknown[]) {
  const [workspace,name,from,to] = args;
  input(typeof workspace === "string" && typeof name === "string");
  const {workspaceId} = authorize(db,tokenId,workspace,"read");
  const path = filePath(name);
  const file = visibleFile(db,snapshot,workspaceId,path);
  if (!file) throw new ApiError(404,"NOT_FOUND");
  const {type,source} = file;
  if (method === "readLines") {
    input(args.length === 4 && isPositiveSafeInteger(from) && isPositiveSafeInteger(to) && to >= from);
    if (type === "binary") throw new ApiError(400,"NOT_TEXT");
    return range(fileLines(db,source),from,to);
  }
  if (type !== "markdown") throw new ApiError(400,"NOT_MARKDOWN");
  input(method === "outline" ? args.length === 2 : args.length === 3 && isPositiveSafeInteger(from));
  const headings = outline(fileLines(db,source),frontmatterEnd(fileLines(db,source)));
  if (method === "outline") return headings;
  const index = headings.findIndex(h => h.id === from);
  const heading = headings[index];
  if (!heading) throw new ApiError(404,"NOT_FOUND");
  if (heading.size > rpcLimit) throw new ApiError(413,"RPC_LIMIT");
  const end = headings.slice(index+1).find(h => h.level <= heading.level)?.line;
  return range(fileLines(db,source),heading.line,end ? end - 1 : Infinity) + (end ? "\n" : "");
}
