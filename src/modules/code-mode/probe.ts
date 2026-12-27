// Single-use sandbox. Only a source map enters; no SDK bridge or database.
import quickjs from "@jitl/quickjs-wasmfile-release-sync";
import { newQuickJSWASMModuleFromVariant, newVariant, type QuickJSHandle } from "quickjs-emscripten-core";
import { clip } from "../../infrastructure/audit.ts";
import { checkIsolation } from "./sandbox.ts";
import { awaitError, moduleLoader } from "./modules.ts";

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
  function stringProp(value: QuickJSHandle, key: string) {
    return vm.getProp(value,key).consume(h => vm.typeof(h) === "string" ? vm.getString(h) : "");
  }
  try {
    const load = moduleLoader(vm,(_,path) => sources.get(path));
    const result = load("probe",name);
    if ("error" in result) return result.error.consume(error => {
      if (interrupted) return {error:"TIMEOUT"};
      const message = stringProp(error,"message");
      if (message === awaitError) return {error:"TOP_LEVEL_AWAIT"};
      if (/out of memory/i.test(message)) return {error:"MEMORY_LIMIT"};
      if (stringProp(error,"name") === "SyntaxError") return {error:"SYNTAX_ERROR"};
      return {error:"LOAD_ERROR"};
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
        return {exports,summary:summary(stringProp(ns,"description")) ?? summary(fallback)};
      } finally { keys.dispose(); }
    });
  } catch {
    return {error:interrupted ? "TIMEOUT" : "LOAD_ERROR"};
  } finally {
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
