import { input, object, ApiError } from "./validation.ts";
import { outputLimit } from "../protocol.ts";

export function options(data: unknown = {}, keys: string[] = []) {
  object(data, ["limit","offset",...keys]);
  const { limit = 100, offset = 0 } = data;
  input(typeof limit === "number" && Number.isInteger(limit) && limit >= 1 && limit <= 500);
  input(typeof offset === "number" && Number.isSafeInteger(offset) && offset >= 0);
  return { limit, offset, data };
}

export function page<T>(rows: Iterable<T>, limit: number, offset: number, budget = outputLimit - 256) {
  const items: T[] = [];
  let truncated = false;
  for (const row of rows) {
    budget -= Buffer.byteLength(JSON.stringify(row)) + 1;
    if (items.length === limit || budget < 0) {
      if (!items.length) throw new ApiError(413, "OUTPUT_LIMIT");
      truncated = true;
      break;
    }
    items.push(row);
  }
  return { items, truncated, nextOffset: truncated ? offset + items.length : null };
}
