// The cloud's WebSocket to the sandbox's bridge (src/cloud.js, cloudPort): a handshake nobody
// answers is dropped after OPEN_MS, not left to Chrome's 4-minute limit (2026-12-06).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

function load() {
  const store = {
    studioCloudAuth: { accessToken: "t" },
    studioCloud: { size: "big", sandboxId: "sb1", projectId: "p1", bridgeKey: "k1", host: { hostname: "sb1-8789.example", token: "x" } },
  };
  const statuses = [];
  const chrome = {
    storage: {
      local: {
        get: (keys, cb) => cb(Object.fromEntries((Array.isArray(keys) ? keys : [keys]).filter((k) => k in store).map((k) => [k, store[k]]))),
        set: (v, cb) => { Object.assign(store, v); cb && cb(); },
        remove: (k, cb) => { delete store[k]; cb && cb(); },
      },
      session: { set: (v) => statuses.push(v.studioCloudStatus) },
      onChanged: { addListener() {} },
    },
    runtime: { lastError: undefined },
    tabs: { onUpdated: { addListener() {} }, onRemoved: { addListener() {} } },
  };
  // Timers of a second or more wait for the test to fire them; shorter ones run.
  const timers = new Map();
  let nextTimer = 1;
  const fakeSetTimeout = (fn, ms = 0) => {
    if (ms < 1000) return setTimeout(fn, ms);
    const id = `t${nextTimer++}`;
    timers.set(id, { fn, ms });
    return id;
  };
  const fakeClearTimeout = (id) => { if (timers.has(id)) timers.delete(id); else clearTimeout(id); };
  const sockets = [];
  class FakeSocket {
    constructor(url) { this.url = url; this.readyState = 0; this.sent = []; this.closedByUs = false; sockets.push(this); }
    send(m) { this.sent.push(JSON.parse(m)); }
    close() {
      this.closedByUs = true;
      const wasOpen = this.readyState === 1;
      this.readyState = 3;
      setTimeout(() => this.onclose?.({ code: wasOpen ? 1000 : 1006, reason: "" }), 0);
    }
    answer() { this.readyState = 1; this.onopen?.(); }
  }
  const calls = [];
  const fetch = async (url, { method }) => {
    const path = new URL(url).pathname;
    calls.push(`${method} ${path}`);
    let body = {};
    if (path === "/api/sandboxes/sb1") body = { id: "sb1", status: "running", exposedPorts: [8789] };
    else if (path === "/api/sandboxes/sb1/exec") body = { exitCode: 0, stdout: "@@KEY@@k2\n@@HOST@@1.0.81\n" };
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
  };
  const ctx = { chrome, console, URL, URLSearchParams, TextEncoder, crypto, btoa, AbortSignal, fetch, WebSocket: FakeSocket,
    setTimeout: fakeSetTimeout, clearTimeout: fakeClearTimeout, setInterval: () => 0, clearInterval() {} };
  ctx.globalThis = ctx;
  vm.runInNewContext(readFileSync(new URL("../../src/cloud.js", import.meta.url), "utf8"), ctx);
  return { cloud: ctx.StudioCloud, timers, sockets, calls, statuses };
}
const until = async (ok) => { for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 1)); assert.ok(ok()); };
// The deadline on a socket that is still opening: the one long timer set after it was made.
const deadline = (timers) => [...timers].find(([, t]) => t.ms >= 5000 && t.ms <= 30000);

test("a bridge that never answers the handshake is dropped in seconds, set up again, then retried", async () => {
  const { cloud, timers, sockets, calls, statuses } = load();
  await cloud.ready;
  const port = cloud._test.cloudPort();
  let gone = null;
  port.onDisconnect.addListener((p) => { gone = p.error; });

  await until(() => sockets.length === 1);
  assert.match(sockets[0].url, /^wss:\/\/sb1-8789\.example\/studio\?k=k1&/);
  const [id1, first] = deadline(timers);
  assert.ok(first.ms <= 30000, "no waiting for Chrome's 4 minutes");
  timers.delete(id1);
  first.fn();
  assert.equal(sockets[0].closedByUs, true);

  // The first try failing sets the bridge up again (a new key) and connects once more.
  await until(() => sockets.length === 2);
  assert.ok(calls.includes("POST /api/sandboxes/sb1/exec"));
  assert.match(sockets[1].url, /\?k=k2&/);
  const [id2, second] = deadline(timers);
  timers.delete(id2);
  second.fn();

  // Still nothing: the port closes quietly and the composite retries (status "reconnecting").
  await until(() => gone !== null);
  assert.equal(gone, "Can't reach the Studio bridge.");
  assert.equal(statuses.at(-1).phase, "reconnecting");
});

test("a bridge that answers in time keeps its connection when the deadline would have passed", async () => {
  const { cloud, timers, sockets, statuses } = load();
  await cloud.ready;
  const port = cloud._test.cloudPort();
  let gone = null;
  port.onDisconnect.addListener((p) => { gone = p.error; });

  await until(() => sockets.length === 1);
  sockets[0].answer();
  assert.equal(deadline(timers), undefined, "the deadline is cleared on open");
  assert.equal(statuses.at(-1).phase, "connected");
  assert.deepEqual(sockets[0].sent.map((m) => m.type), ["cloudHello", "cloudConfig"]);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(sockets[0].closedByUs, false);
  assert.equal(gone, null);
});
