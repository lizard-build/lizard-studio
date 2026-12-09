// A client with no record of the cloud's sandbox (another browser, or the Mac app on the same
// cloud) takes the host sandbox the account already has, instead of creating a second one that
// waits for the same volume (2026-12-09).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

function load({ boxes, metadata = { lizardStudio: "host" }, config = { adoptHost: true } } = {}) {
  const store = { studioCloudAuth: { accessToken: "t" }, studioCloud: { user: { id: "u1" } } };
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
  let status = boxes?.find((b) => b.id === "host-box")?.status || "running";
  const fetch = async (url, { method }) => {
    const path = new URL(url).pathname;
    calls.push(`${method} ${path}`);
    const reply = (data) => ({ ok: true, status: 200, json: async () => data, text: async () => JSON.stringify(data) });
    if (path === "/api/projects") return reply([{ id: "p0", name: "Something else", workspaceId: "w0" }, { id: "p1", name: config?.name || "Lizard Studio", workspaceId: "w1", slug: "studio", ownerId: "u1" }]);
    if (path === "/api/projects/p1/sandboxes") return reply(boxes || []);
    if (path === "/api/workspaces") return reply([{ id: "w1", slug: "lizard-studio" }]);
    if (path === "/api/sandboxes/old-box") return reply({ id: "old-box", status: "running", metadata: null });
    if (path === "/api/sandboxes/host-box") return reply({ id: "host-box", status, metadata, size: "big", exposedPorts: [] });
    if (path === "/api/sandboxes/host-box/resume") { status = "running"; return reply({}); }
    if (path === "/api/sandboxes/host-box/exec") return reply({ exitCode: 0, stdout: "@@KEY@@k9\n@@HOST@@1.0.85\n" });
    if (path.startsWith("/api/sandboxes/host-box/expose/")) return reply({ hostname: "host-box-8789.example", accessToken: "pt" });
    return reply({});
  };
  const ctx = { chrome, console, URL, URLSearchParams, TextEncoder, crypto, btoa, AbortSignal, fetch, WebSocket: class {},
    setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms, 5)), clearTimeout, setInterval: () => 0, clearInterval() {}, __STUDIO_CLOUD__: config };
  ctx.globalThis = ctx;
  vm.runInNewContext(readFileSync(new URL("../../src/cloud.js", import.meta.url), "utf8"), ctx);
  return { cloud: ctx.StudioCloud, calls, store };
}

test("a client with no record takes the account's host sandbox, paused or not, and makes none", async () => {
  const { cloud, calls, store } = load({ boxes: [{ id: "old-box", status: "running" }, { id: "host-box", status: "paused" }] });
  const url = await cloud._test.ensure({});
  assert.equal(url, "wss://host-box-8789.example/studio?k=k9&lizard_token=pt");
  assert.ok(!calls.includes("POST /api/sandboxes"));
  assert.ok(calls.includes("POST /api/sandboxes/host-box/resume"));
  assert.equal(store.studioCloud.sandboxId, "host-box");
  assert.equal(store.studioCloud.size, "big");
  assert.equal(store.studioCloud.projectId, "p1");
  assert.equal(store.studioCloud.workspaceSlug, "lizard-studio");
});

test("a sandbox without the host mark is never taken", async () => {
  const { cloud, calls } = load({ boxes: [{ id: "host-box", status: "running" }], metadata: { other: "thing" } });
  await assert.rejects(cloud._test.ensure({}), /size/i);
  assert.ok(!calls.includes("POST /api/sandboxes"));
});

test("a client whose app does not ask for it never looks for one", async () => {
  const { cloud, calls } = load({ boxes: [{ id: "host-box", status: "running" }], config: {} });
  await assert.rejects(cloud._test.ensure({}), /size/i);
  assert.ok(!calls.includes("GET /api/projects/p1/sandboxes"));
});
