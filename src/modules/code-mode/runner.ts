// Single-use process. No HTTP, SQLite, token or session state lives here.
import { opendirSync, readFileSync, readSync, writeSync } from "node:fs";
import quickjs from "@jitl/quickjs-wasmfile-release-sync";
import { newQuickJSWASMModuleFromVariant, newVariant, type QuickJSHandle } from "quickjs-emscripten-core";
import { frame, headerSize, kind } from "./protocol.ts";
import { outputLimit, rpcLimit, sourceLimit } from "../../shared/limits.ts";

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
const methods = receive(kind.methods, 4096);
const code = receive(kind.source, sourceLimit);
// The Emscripten allocator alone does not reliably account for multiple
// ArrayBuffers. Cap *all* linear memory, including QuickJS and its stack.
const memoryLimit = 32 * 1024 * 1024;
const pages = memoryLimit / 65536;
// Emscripten uses Memory.grow when malloc runs out of space. The memory
// is already at its hard maximum: terminate rather than throw into guest JS.
class FixedHeap extends WebAssembly.Memory {
  override grow(): never { fail("MEMORY_LIMIT"); }
}
const wasmMemory = new FixedHeap({ initial: pages, maximum: pages });
// NodeNext sees the CJS default wrapper; native ESM supplies the variant directly.
const variant = "default" in quickjs ? quickjs.default : quickjs;
const engine = await newQuickJSWASMModuleFromVariant(newVariant(variant, { wasmMemory }));
const runtime = engine.newRuntime();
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
  if (!line) fail("OUTPUT_LIMIT");
  const encoded = boundedString(line, remaining + 2, "OUTPUT_LIMIT").slice(1, -1);
  remaining -= Buffer.byteLength(encoded);
  stdout += encoded;
  return vm.undefined;
});
const rpc = vm.newFunction("rpc", request => {
  if (!request) fail("RPC_LIMIT");
  send(kind.request, boundedString(request, rpcLimit, "RPC_LIMIT"));
  return vm.newString(receive(kind.reply, rpcLimit));
});
// Capture intrinsics before user code. Only inspect branded errors; even
// their prototype chains may contain proxies with hostile getPrototypeOf traps.
const describe = vm.unwrapResult(vm.evalCode(`
  (() => {
    const {isError} = Error;
    const {getOwnPropertyDescriptor, getPrototypeOf, hasOwn, create} = Object;
    const types = [TypeError, ReferenceError, SyntaxError, RangeError, URIError, EvalError, Error]
      .map(t => [t.prototype,t.name]);
    // QuickJS has no isProxy intrinsic. Record proxies from both creation
    // paths so subclass detection can stop before crossing a guest trap.
    const proxies = new WeakSet();
    const record = WeakSet.prototype.add.bind(proxies);
    const isProxy = WeakSet.prototype.has.bind(proxies);
    const {construct,apply} = Reflect;
    Proxy.revocable = new Proxy(Proxy.revocable, {
      __proto__: null,
      apply(target,receiver,args) {
        const pair = apply(target,receiver,args);
        record(pair.proxy);
        return pair;
      }
    });
    globalThis.Proxy = new Proxy(Proxy, {
      __proto__: null,
      construct(target,args,newTarget) {
        const proxy = construct(target,args,newTarget);
        record(proxy);
        return proxy;
      }
    });
    function errorName(e) {
      for (let proto = getPrototypeOf(e); proto && !isProxy(proto); proto = getPrototypeOf(proto)) {
        for (let i=0; i<types.length; i++) if (types[i][0] === proto) return types[i][1];
      }
      return "Error";
    }
    const slice = Function.prototype.call.bind(String.prototype.slice);
    const string = String, stringify = JSON.stringify;
    function data(e,key,max) {
      const d = getOwnPropertyDescriptor(e,key);
      return d && hasOwn(d,"value") && typeof d.value === "string" ? slice(d.value,0,max) : "";
    }
    return e => {
      const info = create(null);
      if (isError(e)) {
        info.name = errorName(e);
        info.message = data(e,"message",1024);
        info.stack = data(e,"stack",8192);
      } else {
        info.name = "Thrown";
        info.message = e !== null && (typeof e === "object" || typeof e === "function")
          ? "[Object]" : slice(string(e),0,1024);
      }
      return stringify(info);
    };
  })()
`));

function scriptError(value: QuickJSHandle): never {
  const result = vm.callFunction(describe, vm.undefined, value);
  if (result.error) fail("SCRIPT_ERROR");
  const {name,message,stack} = JSON.parse(vm.getString(result.value));
  let text = "";
  for (const c of message.toWellFormed()) {
    if (Buffer.byteLength(text) + Buffer.byteLength(c) > 1024) break;
    text += c;
  }
  const info: Record<string, unknown> = {name,message:text};
  let frames = "";
  // AsyncFunction inserts two lines before the body. Rebuild frames from
  // coordinates only, never forwarding arbitrary stack text or host paths.
  const lines = code.split(/\r\n?|\n|\u2028|\u2029/);
  for (const frame of stack?.split("\n") ?? []) {
    const match = /^    at (?:.* \()?<input>:(\d{1,8}):(\d{1,8})\)?$/.exec(frame);
    if (!match) continue;
    const line = Number(match[1])-2, column = Number(match[2]);
    const source = lines[line-1];
    if (source === undefined || !column || column > Buffer.byteLength(source)+1) continue;
    const location = "    at <input>:" + line + ":" + column + "\n";
    if (frames.length + location.length > 4096) break;
    if (!frames) Object.assign(info,{line,column});
    frames += location;
  }
  if (frames) info.stack = frames;
  send(kind.diagnostic, JSON.stringify(info));
  process.exit(1);
}

const bootstrap = vm.unwrapResult(vm.evalCode(`
  ((log, rpc) => {
    const { stringify, parse } = JSON;
    const at = Function.prototype.call.bind(String.prototype.charCodeAt);
    const asString = String;
    // Getters may log while the result is being encoded. Both producers
    // must debit the same budget, including nested calls.
    const output = {left: ${remaining}};
    const isArray = Array.isArray;
    const {keys, create, defineProperty} = Object;
    const {apply} = Reflect;
    const join = Function.prototype.call.bind(Array.prototype.join);
    const Stack = WeakSet;
    const seen = Function.prototype.call.bind(Stack.prototype.has);
    const enter = Function.prototype.call.bind(Stack.prototype.add);
    const leave = Function.prototype.call.bind(Stack.prototype.delete);
    const boxed = Type => Function.prototype[Symbol.hasInstance].bind(Type);
    const stringObject = boxed(String), numberObject = boxed(Number);
    const booleanObject = boxed(Boolean), bigintObject = boxed(BigInt);
    const bool = Function.prototype.call.bind(Boolean.prototype.valueOf);
    const Invalid = TypeError;

    // Charge a quoted string without allocating an escaped copy. QuickJS uses
    // UTF-16 code units; JSON escapes lone surrogates, quotes and controls.
    function stringBytes(text, left, overflow) {
      left -= text.length + 2;
      if (left < 0) overflow();
      for (let i = 0; i < text.length; i++) {
        const c = at(text, i);
        if (c === 34 || c === 92) left--;
        else if (c < 32) left -= (c >= 8 && c <= 13 && c !== 11) ? 1 : 5;
        else if (c >= 0xd800 && c <= 0xdfff) {
          const next = at(text, i+1);
          if (c <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) { left -= 2; i++; }
          else left -= 5;
        } else if (c >= 0x800) left -= 2;
        else if (c >= 0x80) left--;
        if (left < 0) overflow();
      }
      return left;
    }

    // QuickJS can exhaust its heap growing one contiguous stringify buffer
    // before reaching the RPC limit. Keep bounded chunks instead; call user
    // getters/toJSON only once and let JSON.stringify escape each scalar.
    function encode(value, budget, overflow) {
      const active = new Stack();
      let chunk = "";
      const chunks = create(null);
      chunks.length = 0;
      function emit(text) {
        if (budget.left < 0) overflow();
        chunk += text;
        if (chunk.length >= 8192) {
          chunks[chunks.length++] = chunk;
          chunk = "";
        }
      }
      function quoted(text) {
        budget.left = stringBytes(text, budget.left, overflow);
        emit(stringify(text));
      }
      function visit(holder, key, member, comma) {
        let part = holder[key];
        if (part !== null && (typeof part === "object" || typeof part === "function" || typeof part === "bigint")) {
          const convert = part.toJSON;
          if (typeof convert === "function") part = apply(convert, part, [key]);
        }
        if (part !== null && typeof part === "object" && !isArray(part)) {
          if (stringObject(part)) part = asString(part);
          else if (numberObject(part)) part = +part;
          else if (booleanObject(part)) part = bool(part);
          else if (bigintObject(part)) throw new Invalid();
        }
        const type = typeof part;
        if (type === "undefined" || type === "function" || type === "symbol") {
          if (member) return false;
          part = null;
        }
        if (comma) { budget.left--; emit(","); }
        if (member) { budget.left--; quoted(key); emit(":"); }
        if (typeof part === "string") quoted(part);
        else if (part === null || typeof part !== "object") {
          if (typeof part === "bigint") throw new Invalid();
          const text = stringify(part);
          budget.left -= text.length;
          emit(text);
        } else {
          if (seen(active,part)) throw new Invalid();
          enter(active,part);
          try {
            budget.left -= 2;
            if (isArray(part)) {
              emit("[");
              const length = part.length;
              for (let i=0; i<length; i++) visit(part, asString(i), false, i>0);
              emit("]");
            } else {
              emit("{");
              const names = keys(part);
              let any = false;
              for (let i=0; i<names.length; i++) {
                if (visit(part, names[i], true, any)) any = true;
              }
              emit("}");
            }
          } finally { leave(active,part); }
        }
        return true;
      }
      visit({"":value}, "", false, false);
      if (!chunks.length) return chunk;
      chunks[chunks.length++] = chunk;
      return join(chunks, "");
    }
    // JSON turns undefined array entries into null. Preserve an explicitly
    // omitted argument without altering arity or knowing SDK signatures.
    const call = (method, args) => {
      const undefinedAt = [];
      for (let i = 0; i < args.length; i++) {
        if (args[i] === undefined) defineProperty(undefinedAt, undefinedAt.length, {__proto__:null, value:i});
      }
      const request = undefinedAt.length ? {method, args, undefinedAt} : {method, args};
      return parse(rpc(encode(request, {left:${rpcLimit}}, rpc)));
    };
    const sdk = create(null);
    for (const method of ${methods}) sdk[method] = (...args) => call(method, args);
    globalThis.sdk = Object.freeze(sdk);
    function printText(text) {
      // stdout is already quoted in the response envelope.
      output.left = stringBytes(text,output.left+2,log);
      log(stringify(text));
    }
    const print = (...args) => {
      for (let i = 0; i < args.length; i++) {
        if (i) printText(" ");
        printText(asString(args[i]));
      }
      printText("\\n");
    };
    globalThis.console = Object.freeze({log: print, warn: print, error: print});
    const AsyncFunction = (async function(){}).constructor;
    return async source => encode((await new AsyncFunction(source)()) ?? null, output, log);
  })
`));
const evaluate = vm.unwrapResult(vm.callFunction(bootstrap, vm.undefined, log, rpc));
const result = vm.callFunction(evaluate, vm.undefined, vm.newString(code));
if (result.error) scriptError(result.error);
while (runtime.hasPendingJob()) {
  const jobs = runtime.executePendingJobs(1);
  if (jobs.error) scriptError(jobs.error);
}
const state = vm.getPromiseState(result.value);
if (state.type === "rejected") scriptError(state.error);
if (state.type !== "fulfilled") fail("SCRIPT_ERROR");
const json = boundedString(state.value, remaining, "OUTPUT_LIMIT");
send(kind.result, '{"result":' + json + ',"stdout":"' + stdout + '"}');
process.exit(0);
