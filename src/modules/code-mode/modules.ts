import { posix } from "node:path";
import type { QuickJSContext, QuickJSHandle } from "quickjs-emscripten-core";

const awaitError = "Top-level await is not supported in helpers";

// Use a synthetic re-export so even an entry previously imported by a sibling
// resolves through QuickJS's module registry, without running its body twice.
export function moduleLoader(vm: QuickJSContext, read: (workspace:string,path:string) => string | undefined) {
  const sources = new Map<string,string | undefined>();
  const edges = new Map<string,Set<string>>();
  const stack: {prefix:string; modules:Set<string>}[] = [];
  function active(name: string) {
    const load = stack.at(-1);
    if (!load || !name.startsWith(load.prefix)) throw Error("Import not allowed");
    return load;
  }
  vm.runtime.setModuleLoader(name => {
    const {prefix,modules} = active(name);
    if (!modules.has(name)) throw Error("Import not allowed");
    if (!sources.has(name)) sources.set(name, read(prefix.slice(4,-1),name.slice(prefix.length)));
    const source = sources.get(name);
    if (source === undefined) throw Error("Helper unavailable");
    return source;
  }, (base, specifier) => {
    const {prefix,modules} = active(base);
    if (!specifier.startsWith("./") && !specifier.startsWith("../")) throw Error("Relative imports only");
    const parts = posix.dirname(base.slice(prefix.length)).split("/");
    for (const part of specifier.split("/")) {
      if (!part) throw Error("Invalid helper path");
      if (part === "..") {
        if (parts.length === 1) throw Error("Invalid helper path");
        parts.pop();
      } else if (part !== ".") parts.push(part);
    }
    const path = parts.join("/");
    if (!path.startsWith(".sdk/") || !path.endsWith(".js")) throw Error("Invalid helper path");
    const name = prefix+path;
    // Include the transitive dependencies of modules that QuickJS already cached.
    function include(id: string) {
      if (modules.has(id)) return;
      if (modules.size >= 16) throw Error("Helper module limit");
      modules.add(id);
      for (const dep of edges.get(id) ?? []) include(dep);
    }
    include(name);
    if (!edges.has(base)) edges.set(base,new Set());
    edges.get(base)!.add(name);
    return name;
  });

  return (workspace:string, name:string): {value:QuickJSHandle} | {error:QuickJSHandle; pending?:boolean} => {
    const prefix = "ext:"+workspace+"/";
    stack.push({prefix,modules:new Set()});
    try {
      const result = vm.evalCode(`export * as ns from "./${name}.js"`, prefix+".sdk/<entry>", {type:"module"});
      if (result.error) return {error:result.error};
      return result.value.consume(handle => {
        const state = vm.getPromiseState(handle);
        if (state.type === "pending") return {error:vm.newError(awaitError),pending:true};
        if (state.type === "rejected") return {error:state.error};
        const value = vm.getProp(state.value,"ns");
        if (!state.notAPromise) state.value.dispose();
        return {value};
      });
    } finally { stack.pop(); }
  };
}
