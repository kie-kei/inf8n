import type { DatabaseSync } from "node:sqlite";
import { authorize } from "./access.ts";
import { latestFile } from "./files.ts";
import { fileLines } from "./lines.ts";
import { rpcLimit } from "./protocol.ts";
import { key, type Snapshot } from "./staging.ts";
import { ApiError, filePath, input } from "./validation.ts";

interface Heading {
  id: number;
  line: number;
  level: number;
  title: string;
  size: number;
}

// Scan source lines rather than rendered HTML. Offsets refer to the unmodified
// UTF-8 bytes, including CRLF and the newline immediately before a sibling.
function outline(lines: Iterable<string>) {
  const headings: Heading[] = [];
  const stack: Heading[] = [];
  let line = 0, offset = 0, budget = rpcLimit;
  let fence: RegExp | undefined;
  function close(level: number, end: number) {
    while (stack.length && stack.at(-1)!.level >= level) {
      const current = stack.pop()!;
      current.size = end - current.size;
    }
  }
  for (const raw of lines) {
    line++;
    const start = offset;
    offset += Buffer.byteLength(raw) + 1;
    const text = raw.replace(/\r$/, "");
    if (fence) {
      if (fence.test(text)) fence = undefined;
      continue;
    }
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(text);
    if (marker && !(marker[1]![0] === "`" && marker[2]!.includes("`"))) {
      fence = new RegExp("^ {0,3}" + marker[1]![0] + "{" + marker[1]!.length + ",}[ \\t]*$");
      continue;
    }
    const heading = /^ {0,3}(#{1,6})(?=[ \t]|$)(.*)$/.exec(text);
    if (!heading) continue;
    const level = heading[1]!.length;
    const title = heading[2]!.replace(/[ \t]+#+[ \t]*$/, "").trim();
    budget -= 96 + Buffer.byteLength(JSON.stringify(title));
    if (budget < 0) throw new ApiError(413,"RPC_LIMIT");
    close(level, start);
    const item = { id:line, line, level, title, size:start };
    headings.push(item);
    stack.push(item);
  }
  close(1, offset - 1);
  return headings;
}

function number(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

export function navigate(db: DatabaseSync, snapshot: Snapshot, tokenId: number, method: string, args: unknown[]) {
  const [workspace,name,from,to] = args;
  input(typeof workspace === "string" && typeof name === "string");
  const {workspaceId} = authorize(db,tokenId,workspace,"read");
  const path = filePath(name);
  const staged = snapshot.changes.get(key({workspaceId,path}));
  const base = staged ? undefined : latestFile(db,workspaceId,path,snapshot.baseRev);
  const source = staged?.bytes ?? (base?.hash ? String(base.hash) : null);
  if (!source) throw new ApiError(404,"NOT_FOUND");
  const type = staged?.type ?? base?.type;
  if (method === "readLines") {
    input(args.length === 4 && number(from) && number(to) && to >= from);
    if (type === "binary") throw new ApiError(400,"NOT_TEXT");
    let line = 0, remaining = rpcLimit;
    const selected = [];
    for (const text of fileLines(db,source)) {
      if (++line < from) continue;
      remaining -= Buffer.byteLength(text) + 1;
      if (remaining < 0) throw new ApiError(413,"RPC_LIMIT");
      selected.push(text);
      if (line === to) break;
    }
    return selected.join("\n");
  }
  if (type !== "markdown") throw new ApiError(400,"NOT_MARKDOWN");
  input(method === "outline" ? args.length === 2 : args.length === 3 && number(from));
  const headings = outline(fileLines(db,source));
  if (method === "outline") return headings;
  const index = headings.findIndex(h => h.id === from);
  const heading = headings[index];
  if (!heading) throw new ApiError(404,"NOT_FOUND");
  if (heading.size > rpcLimit) throw new ApiError(413,"RPC_LIMIT");
  const end = headings.slice(index+1).find(h => h.level <= heading.level)?.line;
  const selected = [];
  let line = 0;
  for (const text of fileLines(db,source)) {
    if (++line < heading.line) continue;
    if (line === end) break;
    selected.push(text);
  }
  return selected.join("\n") + (end ? "\n" : "");
}
