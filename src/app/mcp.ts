import type { IncomingMessage, ServerResponse } from "node:http";
import { readJson } from "./body.ts";
import { sourceLimit } from "../shared/limits.ts";
import { ApiError } from "../shared/validation.ts";

const version = "2025-11-25";
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && !!value && !Array.isArray(value);
}

const runFields = { session_id:{type:"string"}, code:{type:"string"} };
const tools = [
  {
    name: "inf8n_start",
    description: "Open a Code Mode session on the user's persistent knowledge base and memory. Call this first when personal or project context may help. Returns session_id, SDK manual, base_rev, workspaces, and top-level file tree — inspect tree and read any root overview or instructions document in the relevant workspace before acting.",
    inputSchema: { type:"object", properties:{task:{type:"string"}}, required:[], additionalProperties:false },
  },
  {
    name: "inf8n_run",
    description: "Run an async JavaScript body using sdk in an existing session. Use return for JSON results.",
    inputSchema: {
      type:"object", properties:runFields,
      required:Object.keys(runFields), additionalProperties:false,
    },
  },
];

type Call = (name: string, args: Record<string,unknown>) => Promise<unknown>;

function accepts(header: string, media: string) {
  return header.toLowerCase().split(",").some(part => {
    const [type, ...params] = part.split(";").map(s => s.trim());
    const quality = params.find(p => /^q\s*=/.test(p));
    const q = quality ? Number(quality.split("=")[1]) : 1;
    return type === media && q > 0 && q <= 1;
  });
}

export async function mcp(req: IncomingMessage, res: ServerResponse, call: Call, invalid: (method:string)=>void) {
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
  const accept = req.headers.accept ?? "";
  if (!accepts(accept, "application/json") || !accepts(accept, "text/event-stream")) {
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
    if (method.startsWith("notifications/") && record(params)) return;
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
    const tool = tools.find(t => t.name === name);
    if (!tool) return error(-32602, "Unknown tool");
    const fields = Object.keys(tool.inputSchema.properties);
    if (!record(args) || Object.keys(args).some(k => !fields.includes(k)) ||
        tool.inputSchema.required.some(k => typeof args[k] !== "string")) {
      invalid(tool.name);
      return error(-32602, "Invalid tool arguments");
    }
    const content = (value: unknown) => [{ type:"text", text:JSON.stringify(value) }];
    try {
      return success({ content:content(await call(tool.name, args)) });
    } catch (e) {
      if (!(e instanceof ApiError) || e.status === 401) throw e;
      return success({ isError:true, content:content({error:e.message, ...e.details}) });
    }
  }
  return error(-32601, "Method not found");
}
