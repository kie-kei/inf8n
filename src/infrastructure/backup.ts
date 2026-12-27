import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync, closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readSync, realpathSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { syncDirectory } from "./cas.ts";
import { currentSchemaVersion } from "./storage.ts";

function checkVersion(db: DatabaseSync) {
  const version = Number(db.prepare("PRAGMA user_version").get()!.user_version);
  if (version < 1 || version > currentSchemaVersion) throw new Error("Unsupported database version");
  return version;
}

async function snapshot(dir: string, path: string) {
  const source = new DatabaseSync(join(dir,"inf8n.sqlite"), {readOnly:true, timeout:5000});
  try {
    checkVersion(source);
    await backup(source,path);
  } finally { source.close(); }

  const db = new DatabaseSync(pathToFileURL(path).href + "?immutable=1", {readOnly:true});
  try {
    const rows = db.prepare("PRAGMA quick_check").all();
    if (rows.length !== 1 || rows[0]?.quick_check !== "ok") throw new Error("Database integrity check failed");
    if (checkVersion(db) === 1) return {headRev:0, files:[]};
    const tables = db.prepare(`SELECT name FROM sqlite_schema WHERE type='table'
      AND name IN ('revisions','file_revisions')`).all();
    if (tables.length !== 2) throw new Error("Missing revision tables");
    const headRev = Number(db.prepare("SELECT coalesce(max(id),0) AS head FROM revisions").get()!.head);
    const files = db.prepare("SELECT DISTINCT hash,size FROM file_revisions WHERE hash IS NOT NULL ORDER BY hash").all();
    return {headRev,files};
  } finally { db.close(); }
}

function copyBlob(dir: string, dest: string, hash: unknown, size: unknown, buffer: Buffer) {
  if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash) ||
      typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) throw new Error("Invalid blob metadata");
  const source = openSync(join(dir,"blobs",hash), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(source).isFile()) throw new Error("Expected regular blob file");
    const out = openSync(join(dest,hash),"wx",0o600);
    try {
      const digest = createHash("sha256");
      let bytes = 0;
      for (;;) {
        const n = readSync(source,buffer);
        if (!n) break;
        bytes += n;
        if (bytes > size) throw new Error("Unexpected blob size");
        const chunk = buffer.subarray(0,n);
        digest.update(chunk);
        writeFileSync(out,chunk);
      }
      if (bytes !== size || digest.digest("hex") !== hash) throw new Error("Blob integrity check failed");
      fsyncSync(out);
      return bytes;
    } finally { closeSync(out); }
  } finally { closeSync(source); }
}

function requireAbsent(path: string) {
  if (lstatSync(path,{throwIfNoEntry:false})) throw new Error("Backup destination already exists");
}

export async function backupDirectory(dataDir: string, destination: string) {
  const dir = realpathSync(dataDir);
  const output = resolve(destination);
  const parent = realpathSync(dirname(output));
  const dest = join(parent,basename(output));
  requireAbsent(dest);
  if (dest === dir || dest.startsWith(join(dir,sep))) throw new Error("Backup destination inside data directory");
  const tmp = join(parent,".inf8n-backup-" + process.pid + "-" + randomUUID());
  mkdirSync(tmp,{mode:0o700});
  try {
    const path = join(tmp,"inf8n.sqlite");
    const {headRev,files} = await snapshot(dir,path);
    chmodSync(path,0o600);
    const fd = openSync(path,"r");
    let dbBytes;
    try {
      fsyncSync(fd);
      dbBytes = fstatSync(fd).size;
    } finally { closeSync(fd); }
    const blobs = join(tmp,"blobs");
    mkdirSync(blobs,{mode:0o700});
    const buffer = Buffer.allocUnsafe(256 * 1024);
    let blobBytes = 0;
    for (const {hash,size} of files) blobBytes += copyBlob(dir,blobs,hash,size,buffer);
    syncDirectory(blobs);
    syncDirectory(tmp);
    requireAbsent(dest);
    renameSync(tmp,dest);
    syncDirectory(parent);
    return {output,headRev,blobs:files.length,blobBytes,dbBytes};
  } catch (error) {
    rmSync(tmp,{recursive:true,force:true});
    throw error;
  }
}
