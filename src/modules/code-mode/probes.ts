import type { DatabaseSync } from "node:sqlite";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { blobsFor } from "../../infrastructure/cas.ts";
import { rpcLimit } from "../../shared/limits.ts";
import { catalog } from "./helpers.ts";
import { launch } from "./sandbox.ts";

const probeTimeoutMs = 1500;

export function probeWorkspaces(db: DatabaseSync, rev: number) {
  try {
    return db.prepare(`SELECT DISTINCT workspace_id FROM file_revisions
      WHERE version=? AND path GLOB '.sdk/*'`).all(rev).map(row=>Number(row.workspace_id));
  } catch { return []; } // The revision is already durable.
}

// One child at a time across HTTP and all sessions. Waiting in the queue
// consumes the caller's budget too; a miss never blocks lazy execution.
export function probeQueue(db: DatabaseSync, dataDir: string) {
  let tail = Promise.resolve();
  let active: ReturnType<typeof launch> | undefined;
  let closed = false;
  const save = db.prepare(`INSERT OR IGNORE INTO sdk_helper_cache
    (hash,type,deps_hash,exports_json,summary,error) VALUES(?,?,?,?,?,?)`);

  async function inspect(workspaceId: number, rev: number, deadline: number) {
    const sources = catalog(db,workspaceId,rev);
    const missing = sources.filter(f=>f.name && f.missing);
    if (!missing.length) return;
    // Bound serialized input on the server too, before allocating the full
    // envelope. Oversized maps skip discovery, not execution.
    const names = JSON.stringify(missing.map(f=>f.name));
    let remaining = rpcLimit - Buffer.byteLength(names) - 32;
    const files = [];
    const dir = blobsFor(db);
    for (const {path,hash} of sources) {
      if (closed || performance.now() >= deadline) return;
      const pair = JSON.stringify([path,await readFile(join(dir,String(hash)),"utf8")]);
      remaining -= Buffer.byteLength(pair)+1;
      if (remaining < 0) return;
      files.push(pair);
    }
    const input = `{"files":[${files.join(",")}],"names":${names}}`;
    if (closed || performance.now() >= deadline) return;
    const child = active = launch(dataDir,"probe");
    const timer = setTimeout(()=>child.kill("SIGKILL"),deadline-performance.now());
    try {
      let output = "";
      await new Promise<void>(resolve=>{
        child.once("close",()=>resolve());
        child.once("error",()=>{});
        child.stdin.on("error",()=>{});
        child.stdout.setEncoding("utf8").on("data",chunk=>{output+=chunk;});
        child.stdin.end(input);
      });
      // Keep completed results even when a later file hit the outer timer.
      const lines = output.split("\n");
      for (let i=0; i<lines.length-1 && i<missing.length; i++) {
        const file = missing[i]!;
        const {exports,summary,error} = JSON.parse(lines[i]!);
        save.run(String(file.hash),String(file.type),String(file.deps_hash),exports ? JSON.stringify(exports) : null,summary ?? null,error ?? null);
      }
    } finally {
      clearTimeout(timer);
      active = undefined;
    }
  }

  function probe(ids: number[], rev: number, budgetMs = probeTimeoutMs) {
    if (closed || !ids.length || budgetMs <= 0) return Promise.resolve();
    const deadline = performance.now()+Math.min(probeTimeoutMs,budgetMs);
    tail = tail.then(async () => {
      for (const id of ids) {
        if (closed || performance.now() >= deadline) break;
        await inspect(id,rev,deadline);
      }
    }).catch(()=>{ /* Best effort only, after durable commit. */ });
    return new Promise<void>(resolve => {
      const timer = setTimeout(resolve,deadline-performance.now());
      void tail.then(()=>{clearTimeout(timer); resolve();});
    });
  }

  async function close() {
    closed = true;
    active?.kill("SIGKILL");
    await tail;
  }
  return {probe,close};
}
