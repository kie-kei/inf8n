import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { spawn } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { frame, headerSize, kind, outputLimit, rpcLimit, timeoutMs } from "./protocol.ts";
import { ApiError } from "./validation.ts";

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

interface RpcOwner {
  database: string | null;
  tokenId: number;
}

export async function execute(dataDir: string, code: string, signal: AbortSignal, owner: RpcOwner) {
  const deadline = performance.now() + timeoutMs;
  const child = launch(dataDir);
  const pending = new AbortController();
  let worker: Worker | undefined;
  let failure: ApiError | undefined;
  function stop(error: ApiError) {
    failure ??= error;
    pending.abort();
    child.kill("SIGKILL");
  }
  const cancel = () => stop(new ApiError(499, "CANCELLED"));
  signal.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(() => stop(new ApiError(408, "TIMEOUT")), deadline - performance.now());
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
  child.once("error", () => stop(new ApiError(503, "RUNNER_UNAVAILABLE")));
  child.stdin.on("error", () => stop(new ApiError(503, "RUNNER_UNAVAILABLE")));
  try {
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
            worker = new Worker(new URL("./sdk-worker.ts", import.meta.url), { workerData: owner });
            worker.on("error", () => stop(new ApiError(503, "SDK_UNAVAILABLE")));
            worker.on("exit", () => stop(new ApiError(503, "SDK_UNAVAILABLE")));
          }
          // Synchronous in the guest, but never block the timer or HTTP on SQLite.
          worker.postMessage(text);
          const [response] = await once(worker, "message", { signal: pending.signal });
          if (failure) throw failure;
          if (performance.now() >= deadline) throw new ApiError(408, "TIMEOUT");
          if (response.error) throw new ApiError(response.status, response.error);
          if (Buffer.byteLength(response.reply) > rpcLimit) throw new ApiError(413, "RPC_LIMIT");
          child.stdin.write(frame(kind.reply, response.reply));
          continue;
        }
        if (header[0] === kind.result) return JSON.parse(text);
        if (header[0] === kind.error && ["SCRIPT_ERROR", "MEMORY_LIMIT", "OUTPUT_LIMIT", "RPC_LIMIT"].includes(text)) {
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
