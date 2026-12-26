import { closeSync, openSync, readSync } from "node:fs";
import { blobsFor } from "../../infrastructure/cas.ts";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { StringDecoder } from "node:string_decoder";
import { ApiError } from "../../shared/validation.ts";
import { rpcLimit } from "../../shared/limits.ts";

export function* fileLines(db: DatabaseSync, source: string | Uint8Array | null, maxLine = rpcLimit): Generator<string,void> {
  if (source === null) return;
  const fd = typeof source === "string" ? openSync(join(blobsFor(db), source), "r") : null;
  const chunk = Buffer.allocUnsafe(65536);
  const decoder = new StringDecoder();
  let rest = "";
  try {
    let pos = 0;
    for (;;) {
      const length = fd === null
        ? Buffer.from((source as Uint8Array).subarray(pos, pos + chunk.length)).copy(chunk)
        : readSync(fd, chunk);
      if (!length) break;
      pos += length;
      const lines = decoder.write(chunk.subarray(0, length)).split("\n");
      lines[0] = rest + lines[0];
      rest = lines.pop()!;
      yield* lines;
      if (rest.length > maxLine) throw new ApiError(413, "RPC_LIMIT");
    }
    yield rest + decoder.end();
  } finally { if (fd !== null) closeSync(fd); }
}
