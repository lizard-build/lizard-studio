// Another app runs its own cloud with cloud.js (Lizard Crew, the Mac app, 2026-12-09):
// globalThis.__STUDIO_CLOUD__ names its project, volume, image and bridge. And an OAuth sign-in
// that Lizard refuses a session key (SESSION_REQUIRED) still creates the sandbox, without it.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

function load(config, { sessionRequired = false } = {}) {
  const store = { studioCloudAuth: { accessToken: "t" }, studioCloud: { size: "small", user: { id: "u1" } } };
  const chrome = {
    storage: {
      local: {
        get: (keys, cb) => cb(Object.fromEntries((Array.isArray(keys) ? keys : [keys]).filter((k) => k in store).map((k) => [k, store[k]]))),
        set: (v, cb) => { Object.assign(store, v); cb && cb(); },
        remove: (k, cb) => { delete store[k]; cb && cb(); },
      },
      session: { set() {}, get: (k, cb) => cb({}), remove: (k, cb) => cb && cb() },
      onChanged: { addListener() {} },
    },
    runtime: { lastError: undefined },
    tabs: { onUpdated: { addListener() {} }, onRemoved: { addListener() {} } },
  };
  const calls = [];
  const fetch = async (url, { method, body }) => {
    const u = new URL(url);
    const sent = body ? JSON.parse(body) : undefined;
    calls.push({ method, path: u.pathname, body: sent });
    const reply = (status, data) => ({ ok: status < 400, status, json: async () => data, text: async () => JSON.stringify(data) });
    if (method === "GET" && u.pathname === "/api/workspaces") return reply(200, []);
    if (method === "POST" && u.pathname === "/api/workspaces") return reply(200, { id: "w1", slug: "w" });
    if (method === "GET" && u.pathname === "/api/projects") return reply(200, []);
    if (method === "POST" && u.pathname === "/api/projects") return reply(200, { id: "p1", slug: "p" });
    if (u.pathname === "/api/projects/p1/volumes") return reply(200, { id: "v1", sizeGb: 50 });
    if (method === "POST" && u.pathname === "/api/sandboxes") {
      if (sessionRequired && sent.withSessionKey) return reply(403, { code: "SESSION_REQUIRED", error: "Sign in with a session" });
      return reply(200, { id: "sb1", status: "running" });
    }
    if (u.pathname === "/api/sandboxes/sb1") return reply(200, { id: "sb1", status: "running", exposedPorts: [] });
    if (u.pathname === "/api/sandboxes/sb1/exec") return reply(200, { exitCode: 0, stdout: "@@KEY@@k1\n@@HOST@@0.2.0\n" });
    if (u.pathname.startsWith("/api/sandboxes/sb1/expose/")) return reply(200, { hostname: "sb1-8790.example", accessToken: "pt" });
    return reply(200, {});
  };
  const ctx = { chrome, console, URL, URLSearchParams, TextEncoder, crypto, btoa, AbortSignal, fetch, WebSocket: class {},
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, __STUDIO_CLOUD__: config };
  ctx.globalThis = ctx;
  vm.runInNewContext(readFileSync(new URL("../../src/cloud.js", import.meta.url), "utf8"), ctx);
  return { cloud: ctx.StudioCloud, calls, store };
}

test("another app's cloud: its project, volume, image, metadata and bridge address", async () => {
  const config = {
    name: "Lizard Crew", volume: "bot-data", bridgePort: 8790, bridgePath: "/bot", client: "mac", hostLabel: "Lizard Crew host",
    metadata: { lizardBot: "host" }, image: async () => ({ snapshotId: "snap-1" }),
    setupScript: async (id) => `echo setup ${id}`,
  };
  const { cloud, calls } = load(config);
  const url = await cloud._test.ensure({});
  assert.equal(url, "wss://sb1-8790.example/bot?k=k1&lizard_token=pt&client=mac");
  const create = calls.find((c) => c.method === "POST" && c.path === "/api/sandboxes");
  assert.equal(create.body.snapshotId, "snap-1");
  assert.equal(create.body.template, undefined);
  assert.equal(create.body.volumeName, "bot-data");
  assert.deepEqual(create.body.metadata, { lizardBot: "host" });
  assert.equal(calls.find((c) => c.path === "/api/workspaces" && c.method === "POST").body.name, "Lizard Crew");
  assert.ok(calls.some((c) => c.path === "/api/sandboxes/sb1/expose/8790"));
  assert.deepEqual(calls.find((c) => c.path === "/api/sandboxes/sb1/exec").body.cmd, ["bash", "-c", "echo setup sb1"]);
});

test("Lizard Studio itself keeps its names when nothing is set", async () => {
  const { cloud, calls } = load(undefined);
  const url = await cloud._test.ensure({});
  assert.match(url, /^wss:\/\/sb1-8790\.example\/studio\?k=k1&lizard_token=pt$/);
  const create = calls.find((c) => c.method === "POST" && c.path === "/api/sandboxes");
  assert.equal(create.body.template, "claude");
  assert.equal(create.body.volumeName, "studio-data");
  assert.deepEqual(create.body.metadata, { lizardStudio: "host" });
});

test("a sign-in Lizard gives no session key still creates the sandbox, without one", async () => {
  const { cloud, calls } = load(undefined, { sessionRequired: true });
  await cloud._test.ensure({});
  const creates = calls.filter((c) => c.method === "POST" && c.path === "/api/sandboxes");
  assert.equal(creates.length, 2);
  assert.equal(creates[0].body.withSessionKey, true);
  assert.equal("withSessionKey" in creates[1].body, false);
});
