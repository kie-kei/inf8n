import { createHash, randomUUID } from "node:crypto";
import { closeSync, createWriteStream, existsSync, fsyncSync, mkdirSync, openSync, renameSync } from "node:fs";
import { writeFileSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import type { Readable } from "node:stream";

function syncDirectory(dir: string) {
  const fd = openSync(dir, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function blobsFor(db: DatabaseSync) {
  return join(dirname(db.location()!), "blobs");
}

export function blobDirectory(dataDir: string) {
  const dir = join(dataDir, "blobs");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  syncDirectory(dataDir);
  return dir;
}

// SDK writes already hold bounded, validated bytes in the trusted worker.
export function storeBytes(dir: string, bytes: Uint8Array) {
  const hash = createHash("sha256").update(bytes).digest("hex");
  const target = join(dir, hash);
  if (!existsSync(target)) {
    const temp = join(dir, ".upload-" + randomUUID());
    try {
      writeFileSync(temp, bytes, { flag: "wx", mode: 0o600, flush: true });
      renameSync(temp, target);
      syncDirectory(dir);
    } finally {
      rmSync(temp, { force: true });
    }
  }
  return hash;
}

// Stream to the same filesystem as the final blob, outside the DB write lock.
export async function stageBlob(dir: string, source: Readable) {
  const temp = join(dir, `.upload-${randomUUID()}`);
  const hash = createHash("sha256");
  let size = 0;
  let text = true;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const discard = () => rm(temp, { force: true });
  try {
    await pipeline(source, async function* (chunks) {
      for await (const chunk of chunks) {
        size += chunk.length;
        hash.update(chunk);
        if (text) {
          try { text = !decoder.decode(chunk, { stream: true }).includes("\0"); }
          catch { text = false; }
        }
        yield chunk;
      }
    }, createWriteStream(temp, { flags: "wx", mode: 0o600, flush: true }));
  } catch (error) {
    await discard();
    throw error;
  }

  if (text) {
    try { decoder.decode(); } catch { text = false; } // incomplete last code point
  }
  const digest = hash.digest("hex");
  return {
    hash: digest, size, text, discard,
    // Called only under BEGIN IMMEDIATE. The DB never references a partial file.
    persist() {
      const target = join(dir, digest);
      if (!existsSync(target)) renameSync(temp, target);
      syncDirectory(dir);
    },
  };
}
