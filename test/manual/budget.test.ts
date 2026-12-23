import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { sdkServer } from "../sdk-harness.ts";

test("the public start manual stays within 500 o200k_base tokens",async t=>{
  const {api} = await sdkServer(t);
  const {manual} = await (await api("start","POST",{})).json();
  assert.ok(manual);
  const tokens = Number(execFileSync("uv",[
    "run","--no-project","--with","tiktoken==0.14.0","python","-c",
    'import sys,tiktoken; print(len(tiktoken.get_encoding("o200k_base").encode(sys.stdin.read())))',
  ],{input:manual,encoding:"utf8",timeout:60000}));
  t.diagnostic("start manual: "+tokens+" tokens");
  assert.ok(tokens>0 && tokens<=500);
});
