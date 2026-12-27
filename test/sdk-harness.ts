import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { initWithAgent, serve, tempDir } from "./harness.ts";

export async function sdkServer(t: TestContext, env: NodeJS.ProcessEnv = {}) {
  const dir = tempDir(t);
  const { adminToken: admin, agentToken: agent } = initWithAgent(dir);
  let server = await serve(t, dir, env);
  function api(route: string, method = "GET", data?: unknown, token = admin, signal?: AbortSignal) {
    return fetch(server.url + "/api/" + route, {
      method, signal, headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
  }
  async function start(token = admin) {
    const response = await api("start", "POST", {}, token);
    assert.equal(response.status, 200);
    const preview = await response.json();
    const { session_id, base_rev } = preview;
    async function run(code: string, error?: string, signal?: AbortSignal) {
      const response = await api("run", "POST", { session_id, code }, token, signal);
      const body = await response.json();
      if (error) {
        assert.equal(body.error, error, JSON.stringify(body).slice(0, 300));
        return body;
      }
      assert.equal(response.status, 200, JSON.stringify(body).slice(0, 300));
      return body.result;
    }
    return { session_id, base_rev, run, preview };
  }
  async function restart() {
    await server.stop();
    server = await serve(t, dir, env);
  }
  return { admin, agent, api, start, restart, dir, stop: () => server.stop(), get url(): string { return server.url; } };
}
