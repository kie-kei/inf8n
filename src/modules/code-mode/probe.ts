// Single-use sandbox. Only a source map enters; no SDK bridge or database.
import quickjs from "@jitl/quickjs-wasmfile-release-sync";
import { newQuickJSWASMModuleFromVariant, newVariant, type QuickJSHandle } from "quickjs-emscripten-core";
import { clip } from "../../infrastructure/audit.ts";
import { checkIsolation } from "./sandbox.ts";
import { moduleLoader } from "./modules.ts";

checkIsolation();
const limit = 8 * 1024 * 1024;
const pages = 32 * 1024 * 1024 / 65536;
class FixedHeap extends WebAssembly.Memory {
  override grow(): number { throw new RangeError("Memory limit"); }
}
const wasmMemory = new FixedHeap({initial:pages,maximum:pages});
const variant = "default" in quickjs ? quickjs.default : quickjs;
const engine = await newQuickJSWASMModuleFromVariant(newVariant(variant,{wasmMemory}));

function summary(text: string) {
  if (!text.trim() || /\p{Cc}/u.test(text)) return null;
  return clip(text.trim(),120);
}

function inspect(sources: Map<string,string>, name: string) {
  const runtime = engine.newRuntime();
  runtime.setMemoryLimit(limit);
  runtime.setMaxStackSize(256 * 1024);
  const deadline = performance.now()+500;
  let interrupted = false;
  runtime.setInterruptHandler(() => interrupted ||= performance.now() >= deadline);
  const vm = runtime.newContext();
  // Capture before evaluation: a module may replace globals, throw a proxy
  // or give a normal exception the same message as a runtime failure.
  const classify = vm.unwrapResult(vm.evalCode(`(() => {
    const {isError} = Error;
    const {getPrototypeOf, getOwnPropertyDescriptor} = Object;
    const internal = InternalError.prototype, syntax = SyntaxError.prototype;
    return e => {
      if (isError(e)) {
        const proto = getPrototypeOf(e);
        if (proto === syntax) return "SYNTAX_ERROR";
        if (proto === internal && getOwnPropertyDescriptor(e,"message")?.value === "out of memory")
          return "MEMORY_LIMIT";
      }
      return "LOAD_ERROR";
    };
  })()`));
  function description(ns: QuickJSHandle) {
    return vm.getProp(ns,"description").consume(h => {
      if (vm.typeof(h) !== "string") return null;
      const text = vm.getString(h);
      // The WASM string bridge stops at NUL, itself a disallowed control.
      const length = vm.getProp(h,"length").consume(n=>vm.getNumber(n));
      return text.length === length ? summary(text) : null;
    });
  }
  try {
    const load = moduleLoader(vm,(_,path) => sources.get(path));
    const result = load("probe",name);
    if ("error" in result) return result.error.consume(error => {
      if (interrupted) return {error:"TIMEOUT"};
      if (result.pending) return {error:"TOP_LEVEL_AWAIT"};
      const kind = vm.callFunction(classify,vm.undefined,error);
      if (kind.error) {
        kind.error.dispose();
        return {error:"LOAD_ERROR"};
      }
      return {error:kind.value.consume(h=>vm.getString(h))};
    });
    return result.value.consume(ns => {
      const used = runtime.computeMemoryUsage().consume(usage =>
        vm.getProp(usage,"memory_used_size").consume(h => vm.getNumber(h)));
      if (used > limit) return {error:"MEMORY_LIMIT"};
      const keys = vm.unwrapResult(vm.getOwnPropertyNames(ns,{strings:true,numbersAsStrings:true,onlyEnumerable:true}));
      try {
        const exports = keys.map(k=>vm.getString(k)).sort().slice(0,32);
        const first = sources.get(".sdk/"+name+".js")!.split(/\r\n?|\n|\u2028|\u2029/).find(line=>line.trim());
        const fallback = first?.startsWith("// @summary ") ? first.slice(12) : "";
        return {exports,summary:description(ns) ?? summary(fallback)};
      } finally { keys.dispose(); }
    });
  } catch {
    return {error:interrupted ? "TIMEOUT" : "LOAD_ERROR"};
  } finally {
    classify.dispose();
    vm.dispose();
    runtime.dispose();
  }
}

let input = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) input += chunk;
const {files,names} = JSON.parse(input);
const sources = new Map<string,string>(files);
for (const name of names) {
  process.stdout.write(JSON.stringify(inspect(sources,name))+"\n");
}
