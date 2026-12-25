import { DatabaseSync } from "node:sqlite";
import { Worker, parentPort, workerData, isMainThread } from "node:worker_threads";
import { authenticate } from "../modules/access/index.ts";
import { search } from "../modules/search/index.ts";
import { ApiError } from "../shared/validation.ts";

interface Request {
  tokenId: number;
  query: string | null;
  options: unknown;
}
interface Response {
  result?: ReturnType<typeof search>;
  error?: string;
  status?: number;
}

// One lazy read connection for the server. Full-text ranking must not delay
// health checks, session deadlines or RPC in unrelated runs.
if (!isMainThread) {
  const db = new DatabaseSync(workerData.database, { readOnly: true, timeout: 5000 });
  parentPort!.on("message", ({ tokenId, query, options }: Request) => {
    try {
      const result = search(db, authenticate(db, tokenId), query, options);
      parentPort!.postMessage({ result });
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      parentPort!.postMessage({ error:e.message, status:e.status });
    }
  });
}

export function searchService(database: string | null) {
  let worker: Worker | undefined;
  const waiting: ((response: Response) => void)[] = [];
  async function lookup(request: Request) {
    if (!worker) {
      worker = new Worker(new URL(import.meta.url), { workerData:{database} });
      worker.on("message", response => waiting.shift()!(response));
      worker.on("error", () => worker?.terminate());
      worker.on("exit", () => {
        worker = undefined;
        for (const done of waiting.splice(0)) done({status:503,error:"SEARCH_UNAVAILABLE"});
      });
    }
    const response = await new Promise<Response>(resolve => {
      waiting.push(resolve);
      worker!.postMessage(request);
    });
    if (!response.result) throw new ApiError(response.status!, response.error!);
    return response.result;
  }
  return { lookup, close: () => worker?.terminate() };
}
