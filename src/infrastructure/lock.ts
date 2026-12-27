import { randomUUID } from "node:crypto";
import { linkSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const held = new Set<string>();
const busy = () => new Error("Data directory is already in use by another inf8n serve process");

function proc(path: string) {
  if (process.platform !== "linux") return null;
  try { return readFileSync("/proc/" + path, "utf8").trim(); }
  catch { return null; }
}

function started(pid: number) {
  const stat = proc(pid + "/stat");
  return stat?.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null;
}

function read(path: string) {
  try { return readFileSync(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function live(raw: string | null, bootId: string | null) {
  let owner;
  try { owner = JSON.parse(raw ?? ""); } catch { return false; }
  const pid = owner?.pid;
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff || pid === process.pid) return false;
  if (bootId && owner.bootId && owner.bootId !== bootId) return false;
  try { process.kill(pid, 0); }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
  const time = started(pid);
  if (time && owner.startTime && time !== owner.startTime) return false;
  const command = proc(pid + "/cmdline");
  return command === null || command.includes("node");
}

export function acquireServerLock(dataDir: string): () => void {
  const dir = realpathSync(dataDir);
  if (held.has(dir)) throw busy();
  const path = join(dir, ".serve.lock");
  const token = randomUUID();
  const tmp = path + ".tmp-" + process.pid + "-" + token;
  const bootId = proc("sys/kernel/random/boot_id");
  const owner = JSON.stringify({pid: process.pid, token, bootId, startTime: started(process.pid)});
  try {
    // flush fsyncs the complete file before the exclusive hard-link publication.
    writeFileSync(tmp, owner, {flag:"wx",mode:0o600,flush:true});
    for (let attempt = 0; ; attempt++) {
      try { linkSync(tmp, path); break; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (attempt) throw busy();
        const previous = read(path);
        if (live(previous,bootId) || read(path) !== previous) throw busy();
        if (previous !== null) rmSync(path,{force:true});
      }
    }
  } finally {
    rmSync(tmp,{force:true});
  }
  held.add(dir);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    held.delete(dir);
    const raw = read(path);
    let current;
    try { current = JSON.parse(raw ?? ""); } catch { return; }
    if (current?.token === token) rmSync(path,{force:true});
  };
}
