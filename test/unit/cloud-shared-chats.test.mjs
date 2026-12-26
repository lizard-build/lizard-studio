// A host several apps use at once (Lizard Crew's: the Mac app and phones) says `shared`: each app
// adds the chats made on the others to its history (cloudSessions), once each (2026-12-09).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const flush = () => new Promise((r) => setTimeout(r, 5));
function runtime({ shared = true, prefs = {}, seen } = {}) {
  const storage = { rkChatV2: { tabs: [], history: [], ...prefs }, ...(seen ? { studioCloudSessionsSeen: seen } : {}) };
  const native = [];
  const port = () => {
    const listeners = [];
    return { sent: [], postMessage(m) { this.sent.push(structuredClone(m)); },
      onMessage: { addListener: (fn) => listeners.push(fn) }, onDisconnect: { addListener() {} },
      emit: (m) => listeners.forEach((fn) => fn(structuredClone(m))) };
  };
  const chrome = {
    runtime: { id: "test", getURL: (p) => "chrome-extension://test/" + p, getPlatformInfo: (cb) => cb({}), onMessage: { addListener() {} } },
    storage: { local: {
      get: (keys, cb) => cb(structuredClone(Object.fromEntries((Array.isArray(keys) ? keys : [keys]).filter((k) => k in storage).map((k) => [k, storage[k]])))),
      set: (v, cb) => { Object.assign(storage, structuredClone(v)); cb?.(); },
    } },
  };
  const ctx = { chrome, console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, Date };
  ctx.globalThis = ctx;
  ctx.StudioCloud = { ready: Promise.resolve(), storeKey: () => "rkChatV2", finishedWhileAway: () => [], syncsChats: (hello) => shared && !!hello,
    connectHost() { const p = port(); native.push(p); return p; } };
  vm.runInNewContext(readFileSync(new URL("../../src/prefs-sync.js", import.meta.url), "utf8"), ctx);
  vm.runInNewContext(readFileSync(new URL("../../src/session-runtime.js", import.meta.url), "utf8"), ctx);
  const sessions = ctx.createStudioSessions({ chrome, prefsStore: ctx.StudioPrefsSync.createStore(chrome), activity() {},
    createBrowser: () => ({ detachAllCdp() {}, async handleBrowserOp() {} }) });
  const panel = port();
  panel.name = "studio-session";
  panel.sender = { id: "test", url: "chrome-extension://test/src/panel/panel.html" };
  sessions.connect(panel);
  panel.emit({ type: "attach", windowId: 1 });
  return { storage, host: () => native[0] };
}
const list = [
  { agent: "claude", sessionId: "s-open", cwd: "/workspace", title: "Open here", updatedAt: 500 },
  { agent: "claude", sessionId: "s-old", cwd: "/workspace", title: "Closed here", updatedAt: 400 },
  { agent: "codex", sessionId: "t-new", cwd: "/workspace/site", title: "Made in the other app", updatedAt: 300 },
  { agent: "claude", sessionId: "s-removed", cwd: "/workspace", title: "Removed by the user", updatedAt: 200 },
];

test("a shared cloud's hello asks for its chats; the new ones join the history once", async () => {
  const r = runtime({ prefs: { tabs: [{ id: "a", sessionId: "s-open" }], history: [{ id: "b", sessionId: "s-old", title: "Closed here", ts: 100 }] },
    seen: ["s-removed"] });
  await flush();
  r.host().emit({ type: "cloudHello", bridgeVersion: 7, shared: true, where: "cloud" });
  const ask = r.host().sent.find((m) => m.type === "cloudSessions");
  assert.ok(ask, "asked for the cloud's chats");
  assert.equal(ask.where, "cloud");
  r.host().emit({ type: "cloudSessions", reqId: ask.reqId, sessions: list, where: "cloud" });
  await flush();
  const history = r.storage.rkChatV2.history;
  assert.deepEqual(history.map((h) => [h.sessionId, h.ts]), [["s-old", 400], ["t-new", 300]],
    "the open tab and the removed chat are left out; the closed one moves up");
  assert.deepEqual(history[1], { id: "cloud-t-new", title: "Made in the other app", where: "cloud", cwd: "/workspace/site", harness: "codex", sessionId: "t-new", ts: 300 });
  assert.deepEqual(new Set(r.storage.studioCloudSessionsSeen), new Set(["s-open", "s-old", "t-new", "s-removed"]));
  // The user removes it from the menu; the next hello does not bring it back.
  r.storage.rkChatV2.history = history.filter((h) => h.sessionId !== "t-new");
  r.host().emit({ type: "cloudSessions", reqId: "again", sessions: list, where: "cloud" });
  await flush();
  assert.deepEqual(r.storage.rkChatV2.history.map((h) => h.sessionId), ["s-old"]);
});

test("a cloud only this app uses is not asked", async () => {
  const r = runtime({ shared: false });
  await flush();
  r.host().emit({ type: "cloudHello", bridgeVersion: 7, where: "cloud" });
  assert.equal(r.host().sent.some((m) => m.type === "cloudSessions"), false);
});
