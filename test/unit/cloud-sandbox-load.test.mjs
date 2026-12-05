// The sandbox's load in the usage popover: the bridge reads it (cloud-bridge.mjs, cloudStats)
// and the panel asks for it only while the cloud is connected (cloud-panel.js).
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";

function loadPanel(phase) {
  const noop = () => {};
  const timers = [];
  const chrome = {
    storage: {
      local: { get: (_k, cb) => cb({ studioCloudAuth: { accessToken: "t" } }), set: (_v, cb) => cb && cb(), remove: (_k, cb) => cb && cb() },
      session: { get: (_k, cb) => cb({ studioCloudStatus: { phase } }) },
      onChanged: { addListener: noop },
    },
    runtime: { lastError: undefined },
  };
  const ctx = { chrome, console, Date, Promise, Map, Set, Math, clearTimeout: noop,
    setTimeout: (fn) => { timers.push(fn); return timers.length; } };
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.runInNewContext(readFileSync(new URL("../../src/panel/cloud-panel.js", import.meta.url), "utf8"), ctx);
  const sent = [];
  ctx.StudioCloudPanel.bind({ post: (msg) => { sent.push(msg); return true; } });
  return { panel: ctx.StudioCloudPanel, sent, timers };
}

test("the panel asks a connected cloud for its load, once at a time, and keeps the answer", async () => {
  const { panel, sent } = loadPanel("connected");
  await panel.ready;
  assert.deepEqual({ ...panel.sandboxLoad() }, {});
  let changes = 0;
  panel.askSandboxLoad(() => changes++);
  panel.askSandboxLoad(() => changes++);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, "cloudStats");
  assert.equal(sent[0].where, "cloud");
  assert.equal(panel.onHostMessage({ type: "cloudStats", reqId: sent[0].reqId, cores: 4, cpu: 7, load: 0.2,
    mem: { used: 1, total: 2, pct: 50 }, disk: null }), true);
  assert.equal(changes, 1);
  assert.equal(panel.sandboxLoad().load.cpu, 7);
  panel.askSandboxLoad(() => changes++);
  assert.equal(sent.length, 2);
});

test("a paused cloud is never asked, so the popover does not wake it", async () => {
  const { panel, sent } = loadPanel("paused");
  await panel.ready;
  let changes = 0;
  panel.askSandboxLoad(() => changes++);
  assert.equal(sent.length, 0);
  assert.equal(changes, 1);
  assert.equal(panel.sandboxLoad().note, "Paused");
});

test("a bridge older than v3 never answers: the popover says so instead of loading for good", async () => {
  const { panel, sent, timers } = loadPanel("connected");
  await panel.ready;
  let changes = 0;
  panel.askSandboxLoad(() => changes++);
  assert.equal(sent.length, 1);
  timers.at(-1)();
  assert.equal(changes, 1);
  assert.equal(panel.sandboxLoad().note, "Load unavailable");
  // A late answer to the dropped request changes nothing; the next ask goes out again.
  panel.onHostMessage({ type: "cloudStats", reqId: sent[0].reqId, cores: 4, cpu: 7 });
  assert.equal(panel.sandboxLoad().note, "Load unavailable");
  panel.askSandboxLoad(() => changes++);
  assert.equal(sent.length, 2);
});

const freePort = () => new Promise((resolve) => {
  const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

test("the bridge answers cloudStats with CPU, memory and disk", { skip: process.platform !== "linux" || typeof WebSocket !== "function" }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "studio-bridge-"));
  mkdirSync(join(dir, "host"));
  mkdirSync(join(dir, "studio", "state"), { recursive: true });
  writeFileSync(join(dir, "studio", "state", "bridge-key"), "test-key");
  const port = await freePort();
  // No config.json, so no sandbox id: the bridge never calls Lizard. No router.mjs: no daemon.
  const bridge = spawn(process.execPath, [new URL("../../src/host/cloud-bridge.mjs", import.meta.url).pathname], {
    env: { ...process.env, LIZARD_STUDIO_BRIDGE_PORT: String(port), LIZARD_STUDIO_HOST_DIR: join(dir, "host"),
      LIZARD_STUDIO_CLOUD_DIR: join(dir, "studio") },
    stdio: "ignore",
  });
  t.after(() => { bridge.kill(); rmSync(dir, { recursive: true, force: true }); });
  let ws = null;
  for (let i = 0; i < 50 && !ws; i++) {
    ws = await new Promise((resolve) => {
      const s = new WebSocket(`ws://127.0.0.1:${port}/studio?k=test-key`);
      s.onopen = () => resolve(s);
      s.onerror = () => resolve(null);
    });
    if (!ws) await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(ws, "the bridge took the connection");
  const answer = await new Promise((resolve) => {
    ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "cloudStats") resolve(m); };
    ws.send(JSON.stringify({ type: "cloudStats", reqId: "r1", where: "cloud" }));
  });
  ws.close();
  assert.equal(answer.reqId, "r1");
  assert.ok(answer.cores >= 1);
  assert.ok(answer.cpu >= 0 && answer.cpu <= 100);
  assert.ok(answer.load >= 0);
  assert.ok(answer.mem.used > 0 && answer.mem.used < answer.mem.total);
  assert.ok(answer.mem.pct >= 0 && answer.mem.pct <= 100);
  assert.ok(answer.disk.total > 0 && answer.disk.pct >= 0 && answer.disk.pct <= 100);
});
