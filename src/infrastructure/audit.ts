import type { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { page } from "../shared/pages.ts";
import { ApiError, input } from "../shared/validation.ts";

const events = ["start","run","push","pull","token_create","token_update","token_revoke"] as const;
type Event = typeof events[number];
const allowedErrorNames = new Set(["Error","TypeError","ReferenceError","SyntaxError","RangeError","URIError","EvalError","Thrown"]);
const validStatus = /^[A-Za-z0-9_]{1,64}$/;
export function validSession(id: string) {
  return id.length > 0 && id.length <= 128 && id.isWellFormed() && !/\p{Cc}/u.test(id);
}

export function clip(text: string, limit: number) {
  if (Buffer.byteLength(text) <= limit) return text;
  let result = "", bytes = 3;
  for (const c of text) {
    bytes += Buffer.byteLength(c);
    if (bytes > limit) break;
    result += c;
  }
  return result + "…";
}

type Actor = {id:number; name:string};
type Read = {m:string; ws?:string; path?:string; ok:boolean; err?:string};
export type AuditEntry = {
  event:Event; transport:"rest"|"mcp"|"local"; tokenId:number; tokenName:string;
  durationMs:number; status:string; sessionId?:string; errorName?:string;
  sourceBytes?:number; outputBytes?:number; committedRev?:number;
  taskPresent?:boolean; taskBytes?:number; taskPreview?:string;
  rpcCount:number; methods:Record<string,number>; rpcErrors:Record<string,number>;
  reads:Read[]; readsTruncated:boolean; details?:Record<string,unknown>;
};
export function entry(user:Actor, event:Event, transport:AuditEntry["transport"]): AuditEntry {
  return {event, transport, tokenId:user.id, tokenName:user.name, durationMs:0, status:"ok",
    rpcCount:0, methods:{}, rpcErrors:{}, reads:[], readsTruncated:false};
}

export function failed(a:AuditEntry, error:unknown, disconnected:boolean) {
  if (error instanceof ApiError) {
    a.status = validStatus.test(error.message) ? error.message : "INTERNAL_ERROR";
    const name = error.details?.name;
    if (a.status === "SCRIPT_ERROR") a.errorName = typeof name === "string" && allowedErrorNames.has(name) ? name : "Error";
    if (a.event === "push" && [401,403,404].includes(error.status)) delete a.details;
  } else {
    const aborted = error instanceof Error && (error.name === "AbortError" ||
      ("code" in error && error.code === "ERR_STREAM_PREMATURE_CLOSE"));
    a.status = disconnected || aborted ? "CANCELLED" : "INTERNAL_ERROR";
  }
}

// Only the target's public identity and count cross the audit boundary, never the issued secret.
export function tokenMutation<T extends {id:number}>(actor:Actor, transport:"local"|"rest",
  event:"token_create"|"token_update"|"token_revoke", record:(a:AuditEntry)=>void, mutate:()=>T, creation?:unknown) {
  const started = performance.now();
  const result = mutate();
  try {
    const a = entry(actor,event,transport);
    a.details = {targetTokenId:result.id};
    if (event !== "token_revoke") {
      const target = (creation ?? result) as {name:string;role:string;grants?:{access:string}[]};
      Object.assign(a.details,{targetName:target.name,targetRole:target.role,
        grantCount:target.grants?.filter(g=>g.access !== "none").length ?? 0});
    }
    a.durationMs = Math.round(performance.now()-started);
    record(a);
  } catch { /* Never lose a one-time secret to telemetry. */ }
  return result;
}

export function recordAudit(db:DatabaseSync, a:AuditEntry, ts=Date.now()) {
  try {
    db.prepare(`INSERT INTO audit_events(ts,event,transport,token_id,token_name,session_id,duration_ms,status,
      error_name,source_bytes,output_bytes,rpc_count,committed_rev,task_present,task_bytes,task_preview,
      methods_json,rpc_errors_json,reads_json,reads_truncated,details_json)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(ts,a.event,a.transport,a.tokenId,a.tokenName,
      a.sessionId ?? null,a.durationMs,a.status,a.errorName ?? null,a.sourceBytes ?? null,a.outputBytes ?? null,
      a.event === "run" ? a.rpcCount : null,a.committedRev ?? null,a.event === "start" ? Number(!!a.taskPresent) : null,
      a.taskBytes ?? null,a.taskPreview ?? null,...(a.event === "run" ? [JSON.stringify(a.methods),JSON.stringify(a.rpcErrors),
        JSON.stringify(a.reads),Number(a.readsTruncated)] : [null,null,null,null]),a.details ? JSON.stringify(a.details) : null);
  } catch { /* Best effort, including local CLI. */ }
}

export function queryAudit(db:DatabaseSync, params:URLSearchParams, limit:number, offset:number, tokenId?:number, since?:number) {
  const clauses:string[] = [], args:(number|string)[] = [];
  function filter(sql:string, value:string|number|null|undefined) {
    if (value != null) { clauses.push(sql); args.push(value); }
  }
  for (const key of params.keys()) input(["event","tokenId","sessionId","status","since","limit","offset"].includes(key));
  const event = params.get("event"), session = params.get("sessionId"), status = params.get("status");
  input(event === null || events.some(e=>e===event));
  input(session === null || validSession(session));
  input(status === null || validStatus.test(status));
  filter("event=?",event); filter("session_id=?",session); filter("status=?",status);
  filter("token_id=?",tokenId); filter("ts>=?",since);
  const where = clauses.length ? " WHERE " + clauses.join(" AND ") : "";
  function* rows() {
    for (const r of db.prepare(`SELECT * FROM audit_events${where} ORDER BY id DESC LIMIT ? OFFSET ?`).iterate(...args,limit+1,offset)) {
      const common = {id:r.id,ts:r.ts,event:r.event,transport:r.transport,tokenId:r.token_id,tokenName:r.token_name,
        durationMs:r.duration_ms,status:r.status};
      if (r.event === "start") yield {...common,sessionId:r.session_id,taskPresent:!!r.task_present,taskBytes:r.task_bytes,taskPreview:r.task_preview};
      else if (r.event === "run") yield {...common,sessionId:r.session_id,errorName:r.error_name,sourceBytes:r.source_bytes,
        outputBytes:r.output_bytes,rpcCount:r.rpc_count,committedRev:r.committed_rev,methods:JSON.parse(String(r.methods_json)),
        rpcErrors:JSON.parse(String(r.rpc_errors_json)),reads:JSON.parse(String(r.reads_json)),readsTruncated:!!r.reads_truncated};
      else yield {...common,...(r.event === "push" ? {committedRev:r.committed_rev} : {}),details:JSON.parse(String(r.details_json))};
    }
  }
  const {items,...rest} = page(rows(),limit,offset);
  return {events:items,...rest};
}

function positive(name:string, fallback:number, factor=1) {
  const raw = process.env[name] ?? String(fallback);
  const value = Number(raw)*factor;
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value<1) throw new Error("Invalid " + name);
  return value;
}

export function auditService(database:string|null) {
  const maxRows = positive("INF8N_AUDIT_MAX_ROWS",50000);
  const retention = positive("INF8N_AUDIT_RETENTION_DAYS",30,86400000);
  const task = process.env.INF8N_AUDIT_TASK ?? "";
  if (!["","0","false","1","true"].includes(task)) throw new Error("Invalid INF8N_AUDIT_TASK");
  const previewTask = task === "1" || task === "true";
  let worker:Worker|undefined, pending=0, sequence=0, closed=false;
  const waiting = new Map<number,()=>void>();
  function launch() {
    const w = new Worker(new URL("./audit-worker.ts",import.meta.url),{workerData:{database,maxRows,retention}});
    w.on("message", (id:number) => {
      if (id === 0) pending--;
      else waiting.get(id)?.();
    });
    w.on("error",()=>{});
    w.once("exit",()=>{
      worker=undefined;
      pending=0;
      for (const finish of waiting.values()) finish();
    });
    return w;
  }
  function record(a:AuditEntry) {
    if (closed || pending>=1024) return;
    try {
      worker ??= launch();
      worker.postMessage({type:"record",ts:Date.now(),a});
      pending++;
    } catch { /* Drop, never delay the request. */ }
  }
  function flush() {
    const w=worker;
    if (!w || closed) return Promise.resolve();
    return new Promise<void>(resolve=>{
      const id=++sequence;
      const timer=setTimeout(finish,2000).unref();
      function finish() { clearTimeout(timer); waiting.delete(id); resolve(); }
      waiting.set(id,finish);
      try { w.postMessage({type:"flush",id,ts:Date.now()}); } catch { finish(); }
    });
  }
  async function close() {
    closed=true;
    const w=worker;
    if (!w) return;
    await new Promise<void>(resolve=>{
      const timer=setTimeout(()=>void w.terminate(),2000).unref();
      w.once("exit",()=>{clearTimeout(timer); resolve();});
      try { w.postMessage({type:"close"}); } catch { void w.terminate(); }
    });
  }
  return {record,flush,close,previewTask};
}
