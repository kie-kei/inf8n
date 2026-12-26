import { ApiError } from "../../shared/validation.ts";
import { page } from "../../shared/pages.ts";

function tooLarge(): never {
  throw new ApiError(413, "DIFF_TOO_LARGE");
}

// fileLines yields the final fragment even when empty. Keep LF on every
// preceding line so a change to the final newline is a real edit.
function collect(source: Iterable<string>, remaining: number) {
  const lines: string[] = [];
  let last: string | undefined;
  for (const line of source) {
    if (last !== undefined) lines.push(last + "\n");
    if (lines.length > remaining) tooLarge();
    last = line;
  }
  if (last) lines.push(last);
  if (lines.length > remaining) tooLarge();
  return lines;
}

type Step = " " | "+" | "-";

// Myers frontier indexed by deletion count i (diagonal k = 2*i - d).
// Only reachable parity is stored: at most ~16 MiB for all trace rows.
function insertion(previous: Uint16Array, i: number) {
  return i === 0 || (i < previous.length && previous[i - 1]! < previous[i]!);
}

function backtrack(trace: Uint16Array[], i: number, x: number) {
  const steps: Step[] = [];
  for (let d = trace.length; d > 0; d--) {
    const previous = trace[d - 1]!;
    const add = insertion(previous, i);
    if (!add) i--;
    const start = previous[i]! + (add ? 0 : 1);
    while (x > start) { steps.push(" "); x--; }
    steps.push(add ? "+" : "-");
    x = previous[i]!;
  }
  while (x-- > 0) steps.push(" ");
  return steps.reverse();
}

function shortestPath(a: string[], b: string[], deadline: number) {
  const trace: Uint16Array[] = [];
  if (Math.abs(a.length - b.length) > 4096) tooLarge();
  for (let d = 0; d <= 4096; d++) {
    if (performance.now() >= deadline) throw new ApiError(408, "TIMEOUT");
    const previous = trace[d - 1];
    const row = new Uint16Array(d + 1);
    for (let i = 0; i <= d; i++) {
      let x = !previous ? 0 : insertion(previous, i) ? previous[i]! : previous[i - 1]! + 1;
      let y = x - (2 * i - d);
      while (x < a.length && y < b.length && a[x] === b[y]) { x++; y++; }
      if (x === a.length && y === b.length) return backtrack(trace, i, x);
      row[i] = x;
    }
    trace.push(row);
  }
  return tooLarge();
}

function* hunks(a: string[], b: string[], steps: Step[], context: number, skip: number) {
  let cursor = 0, old = 0, next = 0;
  while (cursor < steps.length) {
    let first = cursor;
    while (steps[first] === " ") first++;
    if (first === steps.length) break;
    const start = Math.max(cursor, first - context);
    old += start - cursor;
    next += start - cursor;
    let last = first;
    for (let j = first + 1; j < steps.length && j <= last + 2 * context + 1; j++) {
      if (steps[j] !== " ") last = j;
    }
    const end = Math.min(steps.length, last + context + 1);
    const x = old, y = next, lines: string[] = [];
    for (cursor = start; cursor < end; cursor++) {
      const op = steps[cursor]!;
      const line = op === "+" ? b[next]! : a[old]!;
      if (op !== "+") old++;
      if (op !== "-") next++;
      if (skip > 0) continue;
      if (line.endsWith("\n")) lines.push(op + line.slice(0, -1));
      else lines.push(op + line, "\\ No newline at end of file");
    }
    if (skip-- > 0) continue;
    yield { oldStart: old === x ? x : x + 1, oldLines: old - x,
      newStart: next === y ? y : y + 1, newLines: next - y, lines };
  }
}

export function unifiedDiff(before: Iterable<string>, after: Iterable<string>, context: number,
                            limit: number, offset: number, deadline: number) {
  const a = collect(before, 40000);
  const b = collect(after, 40000 - a.length);
  return page(hunks(a, b, shortestPath(a, b, deadline), context, offset), limit, offset);
}
