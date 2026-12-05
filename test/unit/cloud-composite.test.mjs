// The two-host port (src/cloud.js): chats on this computer and in the cloud side by side.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

function fakePort(name) {
  const msgL = [], discL = [];
  const port = {
    name, sent: [], closed: false,
    postMessage(m) { port.sent.push(m); },
    disconnect() { port.closed = true; },
    onMessage: { addListener: (fn) => msgL.push(fn) },
    onDisconnect: { addListener: (fn) => discL.push(fn) },
    receive(m) { for (const fn of msgL) fn(m); },
    drop(error) { port.error = error; for (const fn of discL) fn(port); },
  };
  return port;
}

function load({ tabs = [], oldCloud = null } = {}) {
  const store = { studioCloudAuth: { accessToken: "t" }, rkChatV2: { tabs } };
  if (oldCloud) store.rkChatV2Cloud = oldCloud;
  const chrome = {
    storage: {
      local: {
        get: (keys, cb) => cb(Object.fromEntries((Array.isArray(keys) ? keys : [keys]).filter((k) => k in store).map((k) => [k, store[k]]))),
        set: (v, cb) => { Object.assign(store, v); cb && cb(); },
        remove: (k, cb) => { delete store[k]; cb && cb(); },
      },
      session: { set() {} },
      onChanged: { addListener() {} },
    },
    runtime: { lastError: undefined },
    tabs: { onUpdated: { addListener() {} }, onRemoved: { addListener() {} } },
  };
  const ctx = { chrome, console, URL, URLSearchParams, TextEncoder, setTimeout, clearTimeout, setInterval, clearInterval, crypto, btoa };
  ctx.globalThis = ctx;
  vm.runInNewContext(readFileSync(new URL("../../src/cloud.js", import.meta.url), "utf8"), ctx);
  return { cloud: ctx.StudioCloud, store };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

async function open(opts) {
  const { cloud, store } = load(opts);
  await cloud.ready;
  const local = fakePort("local");
  const clouds = [];
  const port = cloud._test.compositePort({ makeLocal: () => local, makeCloud: () => { const c = fakePort("cloud"); clouds.push(c); return c; } });
  const got = [];
  port.onMessage.addListener((m) => got.push(m));
  await tick();
  return { cloud, store, port, local, clouds, got };
}

test("a chat's messages go to the host it runs on; the cloud connects only when asked", async () => {
  const { port, local, clouds } = await open();
  port.postMessage({ type: "runtimeAttach", windowId: 1 });
  port.postMessage({ type: "start", id: "a", where: "local" });
  assert.equal(clouds.length, 0, "no cloud chat yet: the sandbox is not woken");
  port.postMessage({ type: "start", id: "b", where: "cloud" });
  assert.equal(clouds.length, 1);
  assert.deepEqual(clouds[0].sent.map((m) => m.type), ["runtimeAttach", "start"], "the cloud gets the attach first");
  port.postMessage({ type: "prompt", id: "b", text: "hi" });
  port.postMessage({ type: "prompt", id: "a", text: "yo" });
  assert.deepEqual(local.sent.map((m) => m.type + ":" + (m.id || "")), ["runtimeAttach:", "start:a", "prompt:a"]);
  assert.deepEqual(clouds[0].sent.map((m) => m.type + ":" + (m.id || "")), ["runtimeAttach:", "start:b", "prompt:b"]);
});

test("cloud chats from earlier connect the cloud at once, and their ids route there", async () => {
  const { port, clouds } = await open({ tabs: [{ id: "old", where: "cloud" }, { id: "here" }] });
  assert.equal(clouds.length, 1);
  port.postMessage({ type: "loadTranscript", id: "old" });
  assert.equal(clouds[0].sent.at(-1).id, "old");
});

test("a browser request is answered on the host that asked", async () => {
  const { port, local, clouds, got } = await open();
  port.postMessage({ type: "start", id: "b", where: "cloud" });
  clouds[0].receive({ type: "browser", bid: 7, op: "snapshot" });
  assert.equal(got.at(-1).where, "cloud");
  port.postMessage({ type: "browserResult", bid: 7, ok: true });
  assert.equal(clouds[0].sent.at(-1).type, "browserResult");
  assert.ok(!local.sent.some((m) => m.type === "browserResult"));
});

test("with the helper here, the cloud's host-level messages stay out and its replay is marked", async () => {
  const { port, local, clouds, got } = await open();
  local.receive({ type: "ready", version: 46 });
  port.postMessage({ type: "start", id: "b", where: "cloud" });
  clouds[0].receive({ type: "ready", version: 46 });
  clouds[0].receive({ type: "event", id: "b", data: { type: "result" } });
  clouds[0].receive({ type: "daemonRestoreDone" });
  clouds[0].receive({ type: "event", id: "b", data: { type: "assistant" } });
  assert.deepEqual(got.map((m) => m.type + (m.where ? "@" + m.where : "") + (m.replaying ? "*" : "")),
    ["ready@local", "event@cloud*", "cloudRestoreDone@cloud", "event@cloud"]);
});

test("no helper here: the cloud is the host, and the panel is told at once", async () => {
  const { local, clouds, got } = await open();
  local.drop("Specified native messaging host not found.");
  assert.equal(clouds.length, 1);
  assert.deepEqual({ ...got[0] }, { type: "hostPlaces", local: false, cloud: true });
  clouds[0].receive({ type: "ready", version: 46 });
  clouds[0].receive({ type: "daemonRestoreDone" });
  assert.deepEqual(got.slice(1).map((m) => m.type), ["ready", "daemonRestoreDone"]);
});

test("the helper going after it was up closes the port, as before; the cloud dropping does not", async () => {
  const { port, local, clouds, got } = await open();
  let closed = 0;
  port.onDisconnect.addListener(() => closed++);
  local.receive({ type: "ready", version: 46 });
  port.postMessage({ type: "start", id: "b", where: "cloud" });
  clouds[0].drop("bridge closed");
  assert.equal(closed, 0);
  assert.ok(got.some((m) => m.type === "exit" && m.id === "b"), "the cloud chat ends, to restart on its next prompt");
  local.drop("helper restarted");
  assert.equal(closed, 1);
});

test("cloud chats from the old separate list join the one list; empty ones stay behind", async () => {
  const { cloud, store } = load({ tabs: [{ id: "here", title: "Local" }], oldCloud: { tabs: [{ id: "c1", title: "Cloud work", sessionId: "s1" }, { id: "c2", title: "New chat" }, { id: "c3", draft: "half a thought" }] } });
  await cloud.ready;
  assert.equal(store.rkChatV2Cloud, undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(store.rkChatV2.tabs.map((t) => t.id + ":" + (t.where || "local")))), ["here:local", "c1:cloud", "c3:cloud"]);
});

test("with cloud chats, this computer's restore waits for the cloud's, so the first snapshot has both", async () => {
  const { local, clouds, got } = await open({ tabs: [{ id: "c", where: "cloud" }] });
  local.receive({ type: "daemonSnapshot", sessions: [] });
  local.receive({ type: "daemonRestoreDone" });
  assert.ok(!got.some((m) => m.type === "daemonRestoreDone"), "held until the cloud restores");
  clouds[0].receive({ type: "daemonSnapshot", sessions: [{ id: "c", running: true }] });
  clouds[0].receive({ type: "daemonRestoreDone" });
  const types = got.map((m) => m.type + "@" + m.where);
  assert.deepEqual(types, ["daemonSnapshot@local", "daemonSnapshot@cloud", "daemonRestoreDone@local"]);
  assert.ok(!got.some((m) => m.type === "cloudRestoreDone"), "no late hand-over: it was in the snapshot");
});

test("without cloud chats, this computer's restore is not held", async () => {
  const { local, got } = await open();
  local.receive({ type: "daemonRestoreDone" });
  assert.equal(got.at(-1).type, "daemonRestoreDone");
});

test("a cloud that drops before restoring releases this computer's restore", async () => {
  const { local, clouds, got } = await open({ tabs: [{ id: "c", where: "cloud" }] });
  local.receive({ type: "daemonRestoreDone" });
  clouds[0].drop("needs a size");
  assert.ok(got.some((m) => m.type === "daemonRestoreDone" && m.where === "local"));
});

test("an answer to a request during the cloud's restore is not taken for a replay", async () => {
  const { local, port, clouds, got } = await open();
  local.receive({ type: "ready", version: 46 });
  port.postMessage({ type: "loadTranscript", id: "c", where: "cloud", paged: true, requestId: "r1" });
  clouds[0].receive({ type: "daemonSnapshot", sessions: [] });
  clouds[0].receive({ type: "transcript", id: "c", requestId: "r1", paged: true, events: [], done: true });
  clouds[0].receive({ type: "event", id: "c", data: { type: "assistant" } });
  const page = got.find((m) => m.type === "transcript");
  assert.equal(page.replaying, undefined);
  assert.equal(got.find((m) => m.type === "event").replaying, true);
});
