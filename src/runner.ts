// Single-use process. No HTTP, SQLite, token or session state lives here.
import { opendirSync, readFileSync, readSync, writeSync } from "node:fs";
import quickjs from "@jitl/quickjs-wasmfile-release-sync";
import { newQuickJSWASMModuleFromVariant, newVariant, type QuickJSHandle } from "quickjs-emscripten-core";
import { frame, headerSize, kind, outputLimit, rpcLimit, sourceLimit } from "./protocol.ts";

function checkIsolation() {
  // macOS adds this locale hint even with an empty spawn environment.
  if (process.platform === "darwin") delete process.env.__CF_USER_TEXT_ENCODING;
  if (Object.keys(process.env).length) process.exit(1);
  if (process.platform === "linux") {
    const status = readFileSync("/proc/self/status", "utf8");
    const caps = status.match(/^Cap(?:Eff|Inh|Prm|Amb):\s*\w+$/gm);
    if (process.getuid!() !== 65534 || process.getgid!() !== 65534 ||
        process.getgroups!().some(id => id !== 65534) ||
        caps?.length !== 4 || caps.some(line => !line.endsWith("0000000000000000"))) process.exit(1);
  } else if (process.platform !== "darwin") process.exit(1);
  try {
    opendirSync(process.argv[2]!).closeSync();
    process.exit(1);
  } catch (e) {
    if (!["EACCES", "EPERM"].includes((e as NodeJS.ErrnoException).code ?? "")) process.exit(1);
  }
}

function read(size: number) {
  const bytes = Buffer.allocUnsafe(size);
  for (let offset = 0; offset < size;) {
    const n = readSync(0, bytes, offset, size - offset, null);
    if (!n) process.exit(1);
    offset += n;
  }
  return bytes;
}

function receive(type: number, max: number) {
  const header = read(headerSize);
  const size = header.readUInt32BE(1);
  if (header[0] !== type || size > max) process.exit(1);
  return read(size).toString();
}

function send(type: number, text: string) {
  const bytes = frame(type, text);
  for (let offset = 0; offset < bytes.length;) {
    offset += writeSync(1, bytes, offset, bytes.length - offset);
  }
}

function fail(error: string): never {
  send(kind.error, error);
  process.exit(1);
}

checkIsolation();
const code = receive(kind.source, sourceLimit);
// The Emscripten allocator alone does not reliably account for multiple
// ArrayBuffers. Cap *all* linear memory, including QuickJS and its stack.
const memoryLimit = 32 * 1024 * 1024;
const pages = memoryLimit / 65536;
const wasmMemory = new WebAssembly.Memory({ initial: pages, maximum: pages });
// NodeNext sees the CJS default wrapper; native ESM supplies the variant directly.
const variant = "default" in quickjs ? quickjs.default : quickjs;
const engine = await newQuickJSWASMModuleFromVariant(newVariant(variant, { wasmMemory }));
const runtime = engine.newRuntime();
runtime.setMemoryLimit(memoryLimit);
runtime.setMaxStackSize(512 * 1024);
const vm = runtime.newContext();

function boundedString(value: QuickJSHandle, max: number, error: string) {
  if (vm.typeof(value) !== "string") fail("SCRIPT_ERROR");
  const length = vm.getProp(value, "length").consume(h => vm.getNumber(h));
  if (length > max) fail(error);
  const text = vm.getString(value);
  if (Buffer.byteLength(text) > max) fail(error);
  return text;
}

// Keep serialization in QuickJS. Only primitive strings cross into Node.
let stdout = "";
let remaining = outputLimit - Buffer.byteLength('{"result":,"stdout":""}');
const log = vm.newFunction("log", line => {
  const encoded = boundedString(line, remaining + 2, "OUTPUT_LIMIT").slice(1, -1);
  remaining -= Buffer.byteLength(encoded);
  stdout += encoded;
});
const rpc = vm.newFunction("rpc", request => {
  if (!request) fail("RPC_LIMIT");
  send(kind.request, boundedString(request, rpcLimit, "RPC_LIMIT"));
  return vm.newString(receive(kind.reply, rpcLimit));
});
const bootstrap = vm.unwrapResult(vm.evalCode(`
  ((log, rpc) => {
    const { stringify, parse } = JSON;
    const call = (method, args) => {
      // Reject obviously oversized strings before allocating the JSON envelope.
      for (let i = 0; i < args.length; i++) {
        if (typeof args[i] === "string" && args[i].length >= ${rpcLimit}) rpc();
      }
      return parse(rpc(stringify({method, args})));
    };
    globalThis.sdk = Object.freeze({
      workspaces: (...args) => call("workspaces", args),
      help: (...args) => call("help", args),
    });
    const print = (...args) => log(stringify(args.join(" ") + "\\n"));
    globalThis.console = Object.freeze({log: print, warn: print, error: print});
    const AsyncFunction = (async function(){}).constructor;
    return async source => stringify((await new AsyncFunction(source)()) ?? null) ?? "null";
  })
`));
const evaluate = vm.unwrapResult(vm.callFunction(bootstrap, vm.undefined, log, rpc));
const result = vm.callFunction(evaluate, vm.undefined, vm.newString(code));
if (result.error) fail("SCRIPT_ERROR");
while (runtime.hasPendingJob()) {
  const jobs = runtime.executePendingJobs(1);
  if (jobs.error) fail("SCRIPT_ERROR");
}
const state = vm.getPromiseState(result.value);
if (state.type === "rejected") {
  fail(vm.getString(state.error).includes("out of memory") ? "MEMORY_LIMIT" : "SCRIPT_ERROR");
}
if (state.type !== "fulfilled") fail("SCRIPT_ERROR");
const json = boundedString(state.value, remaining, "OUTPUT_LIMIT");
send(kind.result, '{"result":' + json + ',"stdout":"' + stdout + '"}');
process.exit(0);
