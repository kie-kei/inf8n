import type { IncomingMessage, ServerResponse } from "node:http";
import { readJson } from "./body.ts";
import { sourceLimit } from "./protocol.ts";
import { ApiError } from "./validation.ts";

const version = "2025-11-25";
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && !!value && !Array.isArray(value);
}

const tools = [
  {
    name: "inf8n_start",
    description: "Open a Code Mode session. Returns session_id, SDK manual, snapshot and preview.",
    inputSchema: { type:"object", properties:{}, additionalProperties:false },
  },
  {
    name: "inf8n_run",
    description: "Run an async JavaScript body using sdk in an existing session. Use return for JSON results.",
    inputSchema: {
      type:"object", properties:{session_id:{type:"string"},code:{type:"string"}},
      required:["session_id","code"], additionalProperties:false,
    },
  },
];

type Call = (name: string, args: Record<string,unknown>) => Promise<unknown>;

export async function mcp(req: IncomingMessage, res: ServerResponse, call: Call) {
  const origin = req.headers.origin;
  const allowed = process.env.INF8N_ORIGIN ?? "http://127.0.0.1:" + req.socket.localPort;
  if (origin !== undefined && (origin !== allowed || origin === "null")) throw new ApiError(403, "FORBIDDEN");
  if (req.method !== "POST") {
    res.setHeader("Allow","POST");
    throw new ApiError(405, "METHOD_NOT_ALLOWED");
  }
  if (req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    throw new ApiError(415, "UNSUPPORTED_MEDIA_TYPE");
  }
  const accept = req.headers.accept?.split(",").map(s => s.trim().split(";")[0]);
  if (!accept?.includes("application/json") || !accept.includes("text/event-stream")) {
    throw new ApiError(406, "NOT_ACCEPTABLE");
  }
  const protocol = req.headers["mcp-protocol-version"];
  if (protocol !== undefined && protocol !== version) throw new ApiError(400,"UNSUPPORTED_VERSION");

  const message = await readJson(req, 6 * sourceLimit + 4096);
  if (!record(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    throw new ApiError(400,"INVALID_REQUEST");
  }
  const { id, method, params = {} } = message;
  if (id === undefined) {
    if (method.startsWith("notifications/")) return;
    throw new ApiError(400,"INVALID_REQUEST");
  }
  if (typeof id !== "string" && !Number.isSafeInteger(id)) throw new ApiError(400,"INVALID_ID");
  const success = (result: unknown) => ({ jsonrpc:"2.0", id, result });
  const error = (code: number, message: string) => ({ jsonrpc:"2.0", id, error: { code, message } });
  if (!record(params)) return error(-32602, "Invalid params");
  if (method === "initialize") {
    if (typeof params.protocolVersion !== "string" || !record(params.capabilities) ||
        !record(params.clientInfo) || typeof params.clientInfo.name !== "string" ||
        typeof params.clientInfo.version !== "string") return error(-32602, "Invalid params");
    return success({ protocolVersion:version, capabilities:{tools:{}}, serverInfo:{name:"inf8n",version:"0.1.0"} });
  }
  if (method === "tools/list") return success({ tools });
  if (method === "tools/call") {
    const { name, arguments: args = {} } = params;
    if (typeof name !== "string" || !tools.some(tool => tool.name === name)) return error(-32602, "Unknown tool");
    if (!record(args) || (name === "inf8n_start" ? Object.keys(args).length > 0 :
        typeof args.session_id !== "string" || typeof args.code !== "string" || Object.keys(args).length !== 2)) {
      return error(-32602, "Invalid tool arguments");
    }
    const content = (value: unknown) => [{ type:"text", text:JSON.stringify(value) }];
    try {
      return success({ content:content(await call(name, args)) });
    } catch (e) {
      if (!(e instanceof ApiError) || e.status === 401) throw e;
      return success({ isError:true, content:content({error:e.message, ...e.details}) });
    }
  }
  return error(-32601, "Method not found");
}
