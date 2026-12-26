import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { initWithAgent, serve, tempDir } from "./harness.ts";

test("installed agent CLI only exposes start, run, push and pull", async t => {
  const dir = tempDir(t);
  const { agentToken } = initWithAgent(dir);
  const { url } = await serve(t, dir);
  const home = tempDir(t);
  const env = { HOME: home, PATH: `${home}:${process.env.PATH}`, INF8N_URL: url, INF8N_TOKEN: agentToken };
  // Emulate the GitHub archive locally so the installer exercises its actual file list.
  const root = join(home, "inf8n-main");
  execFileSync("mkdir", [root]);
  execFileSync("cp", ["-R", "src", "package.json", "LICENSE", root]);
  writeFileSync(join(home, "curl"), '#!/bin/sh\ntar -czf "$4" -C "$HOME" inf8n-main\n', { mode: 0o700 });
  execFileSync("sh", ["install.sh"], { env });
  const cli = join(home, ".local/bin/inf8n");
  function invoke(...args: string[]) {
    return JSON.parse(execFileSync(cli, args, { env, encoding: "utf8" }));
  }
  for (const command of ["login", "token", "workspace", "init", "serve"]) {
    assert.equal(spawnSync(cli, [command], { env }).status, 1);
  }
  const source = join(home, "source.md");
  const copy = join(home, "copy.md");
  writeFileSync(source, "agent note");
  assert.equal(invoke("push", "default", source, "note.md", "--mime", "text/markdown").version, 1);
  const { session_id } = invoke("start", "--task", "review");
  assert.equal(invoke("run", session_id, 'return sdk.read("default", "note.md")').result, "agent note");
  const failed = spawnSync(cli, ["run", session_id, `throw new Error("leak " + ${JSON.stringify(agentToken)})`], { env, encoding: "utf8" });
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /SCRIPT_ERROR.*Error.*\[redacted\]/);
  assert.ok(!failed.stderr.includes(agentToken));
  invoke("pull", "default", "note.md", copy);
  assert.equal(readFileSync(copy, "utf8"), "agent note");
});
