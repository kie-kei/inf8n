import { input } from "../../shared/validation.ts";
import { validateSearchText } from "./glob.ts";

const maxBytes = 2048;

function snippet(text: string, matchEnd = 0) {
  function window(start: number) {
    let end = start, left = maxBytes;
    for (const c of text.slice(start)) {
      left -= Buffer.byteLength(c);
      if (left < 0) break;
      end += c.length;
    }
    return text.slice(start,end);
  }
  const prefix = window(0);
  if (matchEnd <= prefix.length) return prefix;
  // At most 3 UTF-8 bytes per UTF-16 unit. The literal is at most 512
  // units, so this window includes the entire match and some leading text.
  let start = Math.max(0,matchEnd-680);
  if (text.charCodeAt(start) >= 0xdc00 && text.charCodeAt(start) <= 0xdfff) start--;
  return window(start);
}

export function grep(query: unknown, opts: Record<string,unknown>) {
  const {context = 0, caseSensitive = false} = opts;
  input(typeof context === "number" && Number.isInteger(context) && context >= 0 && context <= 5);
  input(typeof caseSensitive === "boolean");
  // Only literal characters reach the engine. Unicode simple folding preserves
  // source offsets (lowercasing the entire line can change its length).
  const literal = validateSearchText(query,256).replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
  const needle = new RegExp(literal,caseSensitive ? "u" : "iu");
  const radius = context;
  return function* hits(lines: Iterable<string>, check: () => void) {
    const before: string[] = [], pending: string[] = [];
    let line = 0;
    function* next() {
      const current = pending.shift()!;
      line++;
      const match = needle.exec(current);
      if (match) {
        const text = snippet(current,match.index+match[0].length);
        const hit = {line,text,...(text.length < current.length ? {lineTruncated:true} : {})};
        if (!radius) yield hit;
        else {
          let truncated = false;
          function clip(value: string) {
            const result = snippet(value);
            if (result.length < value.length) truncated = true;
            return result;
          }
          yield {...hit,before:before.map(clip),after:pending.map(clip),
            ...(truncated ? {contextTruncated:true} : {})};
        }
      }
      if (radius) {
        before.push(current);
        if (before.length > radius) before.shift();
      }
    }
    let held: string | undefined;
    for (const raw of lines) {
      check();
      if (held !== undefined) {
        pending.push(held.endsWith("\r") ? held.slice(0,-1) : held);
        if (pending.length > radius) yield* next();
      }
      held = raw;
    }
    if (held !== undefined && held !== "") {
      pending.push(held.endsWith("\r") ? held.slice(0,-1) : held);
    }
    while (pending.length) {
      check();
      yield* next();
    }
  };
}
