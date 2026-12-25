import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const base = ["infrastructure", "shared"];
const workspace = ["modules/access", "modules/workspace", ...base];
const allowed: Record<string, string[]> = {
  "cli.ts": ["app", "modules/access", "infrastructure"],
  app: ["modules/code-mode", "modules/search", "modules/publications", ...workspace, "web/ui.ts"],
  web: [],
  "modules/access": base,
  "modules/workspace": ["modules/access", ...base],
  "modules/search": workspace,
  "modules/publications": workspace,
  "modules/code-mode": ["modules/search", "modules/publications", ...workspace],
  infrastructure: ["shared"],
  shared: [],
};

function group(file: string) {
  return file.split("/").slice(0, file.startsWith("modules/") ? 2 : 1).join("/");
}

function check(files: Record<string, string>) {
  const graph = new Map<string, Set<string>>();
  const forbidden: string[] = [];
  for (const [file, source] of Object.entries(files)) {
    const from = group(file);
    const targets = allowed[from];
    assert.ok(targets, `unmapped source: ${file}`);
    for (const {fileName} of ts.preProcessFile(source, true, true).importedFiles) {
      if (!fileName.startsWith(".")) continue;
      const path = posix.join(posix.dirname(file), fileName);
      const to = group(path);
      if (from === to) continue;
      if (!graph.has(from)) graph.set(from, new Set());
      graph.get(from)!.add(to);
      if (!targets.includes(to === "web" ? path : to)) forbidden.push(`${file} → ${path}`);
      if (to.startsWith("modules/")) {
        assert.equal(path, to + "/index.ts", `private import: ${file} → ${path}`);
      }
    }
  }

  const done = new Set<string>();
  function visit(name: string, stack: string[]) {
    if (done.has(name)) return;
    const chain = [...stack, name];
    assert.ok(!stack.includes(name), "dependency cycle: " + chain.join(" → "));
    for (const next of graph.get(name) ?? []) visit(next, chain);
    done.add(name);
  }
  for (const name of graph.keys()) visit(name, []);
  assert.equal(forbidden.length, 0, "forbidden dependency: " + forbidden.join(", "));
}

test("source dependencies respect module interfaces and the architecture map", () => {
  const root = fileURLToPath(new URL("../src/", import.meta.url));
  const sources: Record<string, string> = {};
  for (const file of globSync("**/*.ts", { cwd: root })) {
    sources[file.replaceAll("\\", "/")] = readFileSync(root + file, "utf8");
  }
  for (const name of Object.keys(allowed)) {
    if (name.startsWith("modules/")) assert.ok(sources[name + "/index.ts"], name);
  }
  check(sources);
});

test("dependencies follow the architecture map even through public exports", () => {
  assert.throws(() => check({
    "modules/workspace/files.ts": 'import { search } from "../search/index.ts";',
  }), /forbidden dependency/);
  assert.throws(() => check({
    "app/http.ts": 'import "../web/browser.ts";',
  }), /forbidden dependency/);
});

test("cycles across groups are detected even when different files form the edges", () => {
  assert.throws(() => check({
    "modules/search/search.ts": 'import "../workspace/index.ts";',
    "modules/workspace/files.ts": 'import "../search/index.ts";',
  }), /dependency cycle/);
});

test("external callers cannot bypass module entry points", () => {
  for (const source of [
    'import type { Snapshot } from "../modules/workspace/staging.ts";',
    'export { search } from "../modules/search/search.ts";',
    'void import("../modules/access/../access/rules.ts");',
  ]) {
    assert.throws(() => check({ "app/http.ts": source }), /private import/);
  }
});
