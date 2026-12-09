// The bridge lists the sandbox's past conversations (cloudSessions), for a client with no record
// of them: another browser, or the Mac app on the same cloud (2026-12-09).
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const freePort = () => new Promise((resolve) => {
  const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const lines = (...objs) => objs.map((o) => JSON.stringify(o)).join("\n") + "\n";

test("cloudSessions: Claude sessions and Codex rollouts, newest first, titled by the first real prompt",
  { skip: process.platform !== "linux" || typeof WebSocket !== "function" }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "studio-sessions-"));
  const home = join(dir, "home");
  const project = join(home, ".claude", "projects", "-workspace-app");
  mkdirSync(project, { recursive: true });
  // The panel's open-tabs context is not the user's words; neither is a /usage prompt.
  writeFileSync(join(project, "s-old.jsonl"), lines(
    { type: "user", cwd: "/workspace/app", isMeta: true, message: { content: "<command-name>/usage</command-name>" } },
    { type: "user", cwd: "/workspace/app", message: { content: [{ type: "text", text: "​​​[Open browser tabs]\n→ x\n‌‌‌\nFix the login page" }] } },
  ));
  writeFileSync(join(project, "s-new.jsonl"), lines({ type: "user", cwd: "/workspace/app", message: { content: "Add a dark mode" } }));
  // A subagent's file is not a chat.
  writeFileSync(join(project, "agent-1.jsonl"), lines({ type: "user", isSidechain: true, cwd: "/workspace/app", message: { content: "sub" } }));
  utimesSync(join(project, "s-old.jsonl"), new Date(1e12), new Date(1e12));
  const rollouts = join(home, ".codex", "sessions", "2026", "12", "09");
  mkdirSync(rollouts, { recursive: true });
  writeFileSync(join(rollouts, "rollout-2026-12-09T10-00-00-t1.jsonl"), lines(
    { type: "session_meta", payload: { id: "thread-1", cwd: "/workspace/site" } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>x</environment_context>" }] } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Make the hero bigger" }] } },
  ));
  utimesSync(join(rollouts, "rollout-2026-12-09T10-00-00-t1.jsonl"), new Date(1.5e12), new Date(1.5e12));
  mkdirSync(join(dir, "hostdir"));
  mkdirSync(join(dir, "studio", "state"), { recursive: true });
  writeFileSync(join(dir, "studio", "state", "bridge-key"), "test-key");
  const port = await freePort();
  const bridge = spawn(process.execPath, [new URL("../../src/host/cloud-bridge.mjs", import.meta.url).pathname], {
    env: { ...process.env, HOME: home, CODEX_HOME: join(home, ".codex"), LIZARD_STUDIO_BRIDGE_PORT: String(port),
      LIZARD_STUDIO_HOST_DIR: join(dir, "hostdir"), LIZARD_STUDIO_CLOUD_DIR: join(dir, "studio") },
    stdio: "ignore",
  });
  t.after(() => { bridge.kill(); rmSync(dir, { recursive: true, force: true }); });
  const connect = async (query = "") => {
    for (let i = 0; i < 50; i++) {
      const ws = await new Promise((resolve) => {
        const s = new WebSocket(`ws://127.0.0.1:${port}/studio?k=test-key${query}`);
        s.onopen = () => resolve(s);
        s.onerror = () => resolve(null);
      });
      if (ws) return ws;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.fail("the bridge took no connection");
  };
  const ask = (ws, msg, type) => new Promise((resolve) => {
    ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === type) resolve(m); };
    ws.send(JSON.stringify(msg));
  });
  let ws = await connect();
  assert.equal((await ask(ws, { type: "cloudHello" }, "cloudHello")).shared, false, "no Lizard Bot on this cloud yet");
  const answer = await ask(ws, { type: "cloudSessions", reqId: "r1" }, "cloudSessions");
  ws.close();
  // Once Lizard Bot has used the cloud, the browser hears so and adds the chats made there.
  ws = await connect("&client=mac");
  assert.equal((await ask(ws, { type: "cloudHello", client: "mac" }, "cloudHello")).shared, true);
  ws.close();
  ws = await connect();
  const hello = await ask(ws, { type: "cloudHello" }, "cloudHello");
  ws.close();
  assert.equal(hello.shared, true);
  assert.equal(hello.bridgeVersion, 7);
  assert.equal(answer.reqId, "r1");
  assert.deepEqual(answer.sessions.map((s) => [s.agent, s.sessionId, s.cwd, s.title]), [
    ["claude", "s-new", "/workspace/app", "Add a dark mode"],
    ["codex", "thread-1", "/workspace/site", "Make the hero bigger"],
    ["claude", "s-old", "/workspace/app", "Fix the login page"],
  ]);
});
