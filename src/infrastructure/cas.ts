import { createHash, randomUUID } from "node:crypto";
import { closeSync, createWriteStream, existsSync, fsyncSync, mkdirSync, openSync, renameSync } from "node:fs";
import { opendirSync, writeFileSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import type { Readable } from "node:stream";

export function syncDirectory(dir: string) {
  const fd = openSync(dir, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function blobsFor(db: DatabaseSync) {
  return join(dirname(db.location()!), "blobs");
}

function temporary(dir: string) {
  return join(dir, `.upload-${process.pid}-${randomUUID()}`);
}

// Only at serve startup, before this process can own an upload. Old releases
// used bare UUIDs; upgrades must stop the previous server before restarting.
function removeInterrupted(dir: string) {
  const entries = opendirSync(dir);
  try {
    for (let entry; (entry = entries.readSync()); ) {
      if (!entry.isFile()) continue;
      const match = /^\.upload-(?:(\d+)-)?[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.exec(entry.name);
      if (!match) continue;
      const pid = Number(match[1]);
      if (pid && pid !== process.pid) {
        try { process.kill(pid,0); continue; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue; }
      }
      rmSync(join(dir,entry.name),{force:true});
    }
  } finally { entries.closeSync(); }
}

export function blobDirectory(dataDir: string) {
  const dir = join(dataDir, "blobs");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  removeInterrupted(dir);
  syncDirectory(dataDir);
  return dir;
}

// SDK writes already hold bounded, validated bytes in the trusted worker.
// The caller must sync the directory before committing the batch.
export function storeBytes(dir: string, bytes: Uint8Array) {
  const hash = createHash("sha256").update(bytes).digest("hex");
  const target = join(dir, hash);
  if (!existsSync(target)) {
    const temp = temporary(dir);
    try {
      writeFileSync(temp, bytes, { flag: "wx", mode: 0o600, flush: true });
      renameSync(temp, target);
    } finally {
      rmSync(temp, { force: true });
    }
  }
  return hash;
}

// Stream to the same filesystem as the final blob, outside the DB write lock.
export async function stageBlob(dir: string, source: Readable) {
  const temp = temporary(dir);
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
