import type { AuditEntry } from "../../infrastructure/audit.ts";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { spawn } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { frame, headerSize, kind, timeoutMs } from "./protocol.ts";
import { outputLimit, rpcLimit } from "../../shared/limits.ts";
import type { Entry, Snapshot } from "../workspace/index.ts";
import { ApiError } from "../../shared/validation.ts";

const runner = fileURLToPath(new URL("./runner.ts", import.meta.url));

function launch(dataDir: string) {
  const dir = realpathSync(dataDir);
  const options = { cwd: "/", env: {}, stdio: ["pipe", "pipe", "ignore"] as ["pipe", "pipe", "ignore"] };
  const args = ["--max-old-space-size=96", runner, dir];
  if (process.platform === "linux") {
    const stat = statSync(dir);
    if (process.getuid!() !== 0 || stat.uid !== 0 || (stat.mode & 0o077)) {
      throw new ApiError(503, "RUNNER_UNAVAILABLE");
    }
    return spawn(process.execPath, args, { ...options, uid: 65534, gid: 65534 });
  }
  if (process.platform === "darwin") {
    const profile = "(version 1)(allow default)(deny file-read* file-write* (subpath (param \"DATA\")))";
    return spawn("/usr/bin/sandbox-exec", [
      "-D", "DATA=" + dir, "-p", profile, process.execPath, ...args,
    ], options);
  }
  throw new ApiError(503, "RUNNER_UNAVAILABLE");
}

export type Update = { rebased: { baseRev: number; entries: Entry[] } } | { updates: ({ entry: Entry } | { removed: string })[] } | { committed: number } | { reset: number };

interface RpcOwner {
  methods: string[];
  database: string | null;
  tokenId: number;
  ttl: number;
  sessionId: string;
  snapshot: Snapshot;
  maxBytes: number;
}

export async function execute(dataDir: string, code: string, signal: AbortSignal, log: AuditEntry, owner: RpcOwner, stage: (change: Update) => void) {
  const deadline = performance.now() + timeoutMs;
  const child = launch(dataDir);
  const pending = new AbortController();
  // 0: running, 1: past the commit point, -1: cancelled. If SQLite is
  // committing, wait for the worker's checkpoint before ending this run.
  const gate = new Int32Array(new SharedArrayBuffer(4));
  let worker: Worker | undefined;
  let failure: ApiError | undefined;
  function stop(error: ApiError) {
    failure ??= error;
    if (Atomics.compareExchange(gate, 0, 0, -1) !== 1) pending.abort();
    child.kill("SIGKILL");
  }
  const cancel = () => stop(new ApiError(499, "CANCELLED"));
  signal.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(() => stop(new ApiError(408, "TIMEOUT")), deadline - performance.now());
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
  child.once("error", () => stop(new ApiError(503, "RUNNER_UNAVAILABLE")));
  child.stdin.on("error", () => stop(new ApiError(503, "RUNNER_UNAVAILABLE")));
  try {
    child.stdin.write(frame(kind.methods, JSON.stringify(owner.methods)));
    child.stdin.write(frame(kind.source, code));
    const header = Buffer.alloc(headerSize);
    let used = 0;
    let payload: Buffer | undefined;
    for await (const chunk of child.stdout) {
      let pos = 0;
      while (pos < chunk.length) {
        const buffer = payload ?? header;
        const n = chunk.copy(buffer, used, pos);
        used += n;
        pos += n;
        if (used < buffer.length) continue;
        used = 0;
        if (!payload) {
          const size = header.readUInt32BE(1);
          const request = header[0] === kind.request;
          if (!size || size > (request ? rpcLimit : outputLimit)) {
            throw new ApiError(413, request ? "RPC_LIMIT" : "OUTPUT_LIMIT");
          }
          payload = Buffer.allocUnsafe(size);
          continue;
        }
        if (failure) throw failure;
        if (performance.now() >= deadline) throw new ApiError(408, "TIMEOUT");
        const text = payload.toString();
        payload = undefined;
        if (header[0] === kind.request) {
          if (!worker) {
            worker = new Worker(new URL("./sdk-worker.ts", import.meta.url), { workerData: { ...owner, gate, deadline } });
            worker.on("error", () => stop(new ApiError(503, "SDK_UNAVAILABLE")));
            worker.on("exit", () => stop(new ApiError(503, "SDK_UNAVAILABLE")));
          }
          // Synchronous in the guest, but never block the timer or HTTP on SQLite.
          worker.postMessage(text);
          const [response] = await once(worker, "message", { signal: pending.signal });
          const {method,read,createdRev,...location} = response.trace;
          log.rpcCount++;
          if (method) log.methods[method] = (log.methods[method] ?? 0) + 1;
          if (location.err) log.rpcErrors[location.err] = (log.rpcErrors[location.err] ?? 0) + 1;
          if (createdRev !== undefined) log.committedRev = createdRev;
          if (read) {
            if (log.reads.length < 32) log.reads.push({m:method,...location});
            else log.readsTruncated = true;
          }
          if (response.committed !== undefined) stage({ committed: response.committed });
          Atomics.compareExchange(gate, 0, 1, 0);
          if (failure) throw failure;
          if (performance.now() >= deadline) throw new ApiError(408, "TIMEOUT");
          if (response.error) throw new ApiError(response.status, response.error, response.details);
          if (response.reset !== undefined) stage({ reset: response.reset });
          if (response.rebased) stage({ rebased: response.rebased });
          if (response.updates) stage({ updates: response.updates });
          if (Buffer.byteLength(response.reply) > rpcLimit) throw new ApiError(413, "RPC_LIMIT");
          child.stdin.write(frame(kind.reply, response.reply));
          continue;
        }
        if (header[0] === kind.result) {
          log.outputBytes = Buffer.byteLength(text);
          return JSON.parse(text);
        }
        if (header[0] === kind.diagnostic) throw new ApiError(422, "SCRIPT_ERROR", JSON.parse(text));
        if (header[0] === kind.error && text === "SCRIPT_ERROR") {
          throw new ApiError(422, text, {name:"Error",message:"Script did not complete"});
        }
        if (header[0] === kind.error && ["MEMORY_LIMIT", "OUTPUT_LIMIT", "RPC_LIMIT"].includes(text)) {
          throw new ApiError(422, text);
        }
        throw new ApiError(503, "RUNNER_UNAVAILABLE");
      }
    }
    throw failure ?? new ApiError(503, "RUNNER_UNAVAILABLE");
  } catch (error) {
    throw failure ?? error;
  } finally {
    signal.removeEventListener("abort", cancel);
    clearTimeout(timer);
    child.kill("SIGKILL");
    worker?.removeAllListeners("exit");
    await Promise.all([closed, worker?.terminate()]);
  }
}
