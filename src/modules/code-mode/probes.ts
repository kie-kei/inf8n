import type { DatabaseSync } from "node:sqlite";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { blobsFor } from "../../infrastructure/cas.ts";
import { catalog } from "./helpers.ts";
import { launch } from "./sandbox.ts";

export function probeWorkspaces(db: DatabaseSync, rev: number) {
  return db.prepare(`SELECT DISTINCT workspace_id FROM file_revisions
    WHERE version=? AND path GLOB '.sdk/*'`).all(rev).map(row=>Number(row.workspace_id));
}

// One child at a time across HTTP and all sessions. Waiting in the queue
// consumes the caller's budget too; a miss never blocks lazy execution.
export function probeQueue(db: DatabaseSync, dataDir: string) {
  let tail = Promise.resolve();
  let active: ReturnType<typeof launch> | undefined;
  let closed = false;
  const cached = db.prepare("SELECT 1 FROM sdk_helper_cache WHERE hash=? AND type=? AND deps_hash=?");
  const save = db.prepare(`INSERT OR IGNORE INTO sdk_helper_cache
    (hash,type,deps_hash,exports_json,summary,error) VALUES(?,?,?,?,?,?)`);

  async function inspect(id: number, rev: number, deadline: number) {
    const {entries,sources,depsHash} = catalog(db,id,rev);
    const missing = entries.filter(f=>!f.error && !cached.get(f.hash,f.type,depsHash));
    if (!missing.length) return;
    const files = [];
    const dir = blobsFor(db);
    for (const {path,hash} of sources) {
      if (closed || performance.now() >= deadline) return;
      files.push([path,await readFile(join(dir,hash),"utf8")]);
    }
    const input = JSON.stringify({files,names:missing.map(f=>f.name)});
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
        const {hash,type} = missing[i]!;
        const {exports,summary,error} = JSON.parse(lines[i]!);
        save.run(hash,type,depsHash,exports ? JSON.stringify(exports) : null,summary ?? null,error ?? null);
      }
    } finally {
      clearTimeout(timer);
      active = undefined;
    }
  }

  function probe(ids: number[], rev: number, budgetMs = 1500) {
    if (closed || !ids.length || budgetMs <= 0) return Promise.resolve();
    const deadline = performance.now()+Math.min(1500,budgetMs);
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
