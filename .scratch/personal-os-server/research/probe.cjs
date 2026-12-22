// Local smoke test; fixed inputs only. Not a sandbox or production code.
const fs = require("node:fs"),
  { spawn } = require("node:child_process"),
  { createInterface } = require("node:readline"),
  assert = require("node:assert/strict");
const [engine, test] = process.argv.slice(2);
const RPC = () => {
  fs.writeSync(1, "read\n");
  let s = "",
    b = Buffer.alloc(1);
  while (fs.readSync(0, b, 0, 1, null) && b[0] !== 10) s += b.toString();
  return s;
};
const src = `const doc=JSON.parse(sdk.read());return JSON.stringify([doc?.items?.filter(x=>x>1).map(x=>x*2)??[],typeof process,typeof fetch,typeof require])`;
async function child() {
  let out;
  if (engine === "qjs") {
    const Q = await require("quickjs-emscripten").getQuickJS(),
      rt = Q.newRuntime();
    rt.setMemoryLimit(8 * 1024 * 1024);
    rt.setMaxStackSize(512 * 1024);
    const vm = rt.newContext();
    const api = vm.newObject(),
      read = vm.newFunction("read", () => vm.newString(RPC()));
    vm.setProp(api, "read", read);
    vm.setProp(vm.global, "sdk", api);
    read.dispose();
    api.dispose();
    const deadline = performance.now() + 80;
    rt.setInterruptHandler(() => performance.now() >= deadline);
    const code = {
      sdk: `(()=>{${src}})()`,
      async: `(async()=>{${src.replace("sdk.read()", "await sdk.read()")}})()`,
      timeout: "while(true){}",
      memory: "new ArrayBuffer(16*1024*1024).byteLength",
    }[test];
    try {
      const h = vm.unwrapResult(vm.evalCode(code));
      try {
        if (test === "async") {
          while (rt.hasPendingJob()) vm.unwrapResult(rt.executePendingJobs(1));
          const r = vm.getPromiseState(h);
          out = [r.type, vm.dump(r.value)];
          r.value.dispose();
        } else out = vm.dump(h);
      } finally {
        h.dispose();
      }
    } catch (e) {
      out = String(e);
    } finally {
      vm.dispose();
      rt.dispose();
    }
  } else if (engine === "ivm") {
    const ivm = require("isolated-vm"),
      iso = new ivm.Isolate({ memoryLimit: 16 }),
      cx = iso.createContextSync();
    cx.global.setSync("read", new ivm.Callback(RPC));
    try {
      out = cx.evalSync(
        test === "timeout"
          ? "while(true){}"
          : `(()=>{const sdk={read};${src}})()`,
        { timeout: 80 },
      );
    } catch (e) {
      out = String(e);
    } finally {
      iso.dispose();
    }
  } else if (test === "kill") {
    fs.writeSync(1, "ready\n");
    setInterval(() => {}, 1000);
    return;
  } else {
    out = RPC();
  }
  fs.writeSync(
    1,
    JSON.stringify({
      out,
      rss: Math.round(process.resourceUsage().maxRSS / 1024),
    }) + "\n",
  );
}
function run(eng, t) {
  return new Promise((ok, fail) => {
    const start = performance.now();
    const p = spawn(
      process.execPath,
      [...(eng === "ivm" ? ["--no-node-snapshot"] : []), __filename, eng, t],
      { env: {}, stdio: ["pipe", "pipe", "inherit"] },
    );
    let result,
      n = 0;
    const timer = setTimeout(() => p.kill("SIGKILL"), 3000);
    createInterface({ input: p.stdout }).on("line", (l) => {
      if (l === "read") {
        n++;
        p.stdin.write('{"items":[1,2,3]}\n');
      } else if (l === "ready") setTimeout(() => p.kill("SIGKILL"), 80);
      else result = JSON.parse(l);
    });
    p.on("close", (code, sig) => {
      clearTimeout(timer);
      if (t === "kill" && sig === "SIGKILL") return ok({ sig });
      if (code !== 0 || !result)
        return fail(Error(eng + " " + code + " " + sig));
      if (t === "sdk" || t === "async") {
        assert.equal(n, 1);
        if (eng !== "node")
          assert.equal(
            t === "async" ? result.out[1] : result.out,
            '[[4,6],"undefined","undefined","undefined"]',
          );
      }
      if (t === "async") assert.equal(result.out[0], "fulfilled");
      if (t === "timeout") assert.match(result.out, /interrupted|timed out/);
      if (t === "memory") assert.match(result.out, /out of memory/);
      ok({ ...result, ms: Math.round(performance.now() - start) });
    });
  });
}
async function main() {
  for (const eng of ["node", "qjs", "ivm"]) {
    try {
      let a = [];
      for (let i = 0; i < 11; i++) a.push(await run(eng, "sdk"));
      console.log(
        eng,
        "cold child 11x",
        a[0].out,
        "wall ms",
        a.map((x) => x.ms).sort((a, b) => a - b),
        "peak RSS MiB",
        a.map((x) => x.rss).sort((a, b) => a - b),
      );
      for (const t of eng === "node"
        ? ["kill"]
        : eng === "ivm"
          ? ["timeout"]
          : ["async", "timeout", "memory"])
        console.log(eng, t, await run(eng, t));
      console.log("next", await run(eng, "sdk"));
    } catch (e) {
      console.error(e);
      process.exitCode = 1;
    }
  }
}
(engine ? child() : main()).catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
