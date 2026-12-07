// Moving a chat from this computer to the cloud: the host packs the chat's folder and session
// (claude-host.mjs, exportChat), the bridge unpacks them (cloud-bridge.mjs, cloudMoveIn).
import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync, createWriteStream, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync,
  readlinkSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync,
} from "node:fs";
import { lstat, open, readdir, readlink, realpath } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { createGzip } from "node:zlib";
import vm from "node:vm";

const source = readFileSync(new URL("../../src/host/claude-host.mjs", import.meta.url), "utf8");
const cut = (from, to) => source.slice(source.indexOf(from), source.indexOf(to, source.indexOf(from)));

// The host's move section, run against a home folder of the test's own.
function loadHost(home, transcript) {
  const sent = [];
  const scope = {
    execFile, CHILD_ENV: process.env, join, dirname, basename, relative, sep, isAbsolute, existsSync, mkdirSync, statSync,
    rmSync, openSync, readSync, closeSync, createGzip, createWriteStream, lstatAsync: lstat, readdirAsync: readdir,
    readlinkAsync: readlink, realpathAsync: realpath, openFileHandle: open, tmpdir, homedir: () => home, randomBytes,
    Buffer, Promise, Set, Map, Math, Date, JSON, setTimeout, clearTimeout, process: { env: {}, pid: process.pid, on() {} },
    log() {}, send: (m) => sent.push(JSON.parse(JSON.stringify(m))), findTranscript: () => transcript,
  };
  vm.createContext(scope);
  vm.runInContext(cut("// ---- moving a chat to the cloud", "// ---- transcript replay"), scope);
  return { scope, sent };
}

// Packs a chat and reads the archive back the way the panel does, chunk by chunk.
async function pack(home, transcript, msg) {
  const { scope, sent } = loadHost(home, transcript);
  await scope.exportChat({ requestId: "r1", ...msg });
  const result = sent.filter((m) => m.type === "chatExport").at(-1);
  if (!result.ok) return { result };
  const parts = [];
  for (let offset = 0; ; ) {
    scope.exportChatRead({ requestId: "r1", offset });
    const chunk = sent.at(-1);
    assert.equal(chunk.type, "chatExportChunk");
    parts.push(Buffer.from(chunk.data, "base64"));
    offset += chunk.n;
    if (chunk.done) break;
  }
  scope.dropChatExport("r1");
  const archive = Buffer.concat(parts);
  assert.equal(archive.length, result.size);
  return { result, archive };
}

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
const line = (o) => JSON.stringify(o);

const freePort = () => new Promise((resolve) => {
  const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
async function startBridge(t, dir) {
  mkdirSync(join(dir, "host"));
  mkdirSync(join(dir, "studio", "state"), { recursive: true });
  mkdirSync(join(dir, "workspace"));
  mkdirSync(join(dir, "cloud-home"));
  writeFileSync(join(dir, "studio", "state", "bridge-key"), "test-key");
  const port = await freePort();
  const env = { ...process.env, LIZARD_STUDIO_BRIDGE_PORT: String(port), LIZARD_STUDIO_HOST_DIR: join(dir, "host"),
    LIZARD_STUDIO_CLOUD_DIR: join(dir, "studio"), LIZARD_STUDIO_WORKSPACE: join(dir, "workspace"), HOME: join(dir, "cloud-home") };
  delete env.CODEX_HOME;
  const bridge = spawn(process.execPath, [new URL("../../src/host/cloud-bridge.mjs", import.meta.url).pathname], { env, stdio: "ignore" });
  t.after(() => bridge.kill());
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
  t.after(() => ws.close());
  const waiting = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); waiting.get(m.reqId)?.(m); };
  let n = 0;
  const ask = (msg) => new Promise((resolve) => { const reqId = "q" + ++n; waiting.set(reqId, resolve); ws.send(JSON.stringify({ ...msg, reqId, where: "cloud" })); });
  return { ask, workspace: join(dir, "workspace"), home: join(dir, "cloud-home") };
}
async function upload(ask, archive, bytes) {
  const start = await ask({ type: "cloudUploadStart", size: archive.length, bytes });
  assert.equal(start.ok, true, start.error);
  for (let offset = 0; offset < archive.length; offset += 200_000) {
    const part = await ask({ type: "cloudUploadPart", uploadId: start.uploadId, offset, data: archive.subarray(offset, offset + 200_000).toString("base64") });
    assert.equal(part.ok, true, part.error);
  }
  return ask({ type: "cloudMoveIn", uploadId: start.uploadId });
}

const bridgeReady = process.platform === "linux" && typeof WebSocket === "function";

test("a git repository and its Claude session move to the cloud and resume from the new folder", { skip: !bridgeReady }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "studio-move-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "laptop", "My App");
  mkdirSync(join(repo, "src", "deep"), { recursive: true });
  git(dir, "init", "-q", "-b", "feature/move", repo);
  writeFileSync(join(repo, ".gitignore"), "node_modules/\ndist/\n.env\n");
  writeFileSync(join(repo, "a.txt"), "a\n");
  writeFileSync(join(repo, "run.sh"), "#!/bin/sh\necho hi\n", { mode: 0o755 });
  writeFileSync(join(repo, "src", "b.js"), "export {}\n");
  const long = join(repo, "src", "deep", "папка-" + "x".repeat(90), "файл.txt");
  mkdirSync(dirname(long), { recursive: true });
  writeFileSync(long, "long\n");
  symlinkSync("a.txt", join(repo, "link"));
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "first");
  git(repo, "pack-refs", "--all"); // refs/heads is left empty: the copy must keep the folder
  // Not committed: an edit, a new file, and what .gitignore leaves out.
  writeFileSync(join(repo, "a.txt"), "a, edited\n");
  writeFileSync(join(repo, "new.txt"), "new\n");
  mkdirSync(join(repo, "node_modules", "x"), { recursive: true });
  writeFileSync(join(repo, "node_modules", "x", "index.js"), "heavy\n");
  mkdirSync(join(repo, "dist"));
  writeFileSync(join(repo, "dist", "out.js"), "built\n");
  writeFileSync(join(repo, ".env"), "SECRET=1\n");

  const home = join(dir, "laptop-home");
  const sessionId = "11111111-2222-3333-4444-555555555555";
  const projects = join(home, ".claude", "projects", join(repo, "src").replace(/[^a-zA-Z0-9]/g, "-"));
  mkdirSync(join(projects, sessionId, "subagents"), { recursive: true });
  const transcript = join(projects, sessionId + ".jsonl");
  const lines = [
    line({ type: "summary" }),
    line({ type: "user", cwd: join(repo, "src"), message: { content: "hi" } }),
    line({ type: "assistant", cwd: join(repo, "src", "deep"), message: { content: [{ type: "text", text: `see ${repo}/a.txt` }] } }),
    "not json, kept as it is",
    line({ type: "user", cwd: "/somewhere/else", message: { content: "x" } }),
  ];
  writeFileSync(transcript, lines.join("\n") + "\n");
  writeFileSync(join(projects, sessionId, "subagents", "agent-1.jsonl"), line({ cwd: join(repo, "src"), type: "user" }) + "\n");
  mkdirSync(join(projects, "memory"));
  writeFileSync(join(projects, "memory", "MEMORY.md"), "- the pricing table uses cents\n");

  const { result, archive } = await pack(home, transcript, { agent: "claude", sessionId, cwd: join(repo, "src") });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.git, true);
  assert.equal(result.name, "My App");
  const listing = execFileSync("tar", ["-tzf", "-"], { input: archive, encoding: "utf8" }).split("\n");
  assert.ok(listing.includes("project/new.txt"));
  assert.ok(listing.includes("project/.env"));
  assert.ok(listing.includes("project/.git/refs/heads/"));
  assert.ok(!listing.some((n) => n.includes("node_modules") || n.includes("dist/")), "git-ignored files stay behind");

  const { ask, workspace, home: cloudHome } = await startBridge(t, dir);
  const moved = await upload(ask, archive, result.bytes);
  assert.equal(moved.ok, true, moved.error);
  const dest = join(workspace, "My-App");
  assert.equal(moved.path, dest);
  assert.equal(moved.cwd, join(dest, "src"));

  // The folder: commits, the branch, edits not yet committed, modes, links, long names.
  assert.equal(git(dest, "rev-parse", "--abbrev-ref", "HEAD"), "feature/move");
  assert.equal(git(dest, "status", "--porcelain"), git(repo, "status", "--porcelain"));
  assert.equal(readFileSync(join(dest, "a.txt"), "utf8"), "a, edited\n");
  assert.equal(readFileSync(join(dest, ".env"), "utf8"), "SECRET=1\n");
  assert.equal(statSync(join(dest, "run.sh")).mode & 0o777, 0o755);
  assert.equal(readlinkSync(join(dest, "link")), "a.txt");
  assert.equal(readFileSync(join(dest, relative(repo, long)), "utf8"), "long\n");
  assert.equal(existsSync(join(dest, "node_modules")), false);

  // The session: where Claude Code looks for it from the new folder, pointing at it.
  const cloudProjects = join(cloudHome, ".claude", "projects", moved.cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  const placed = readFileSync(join(cloudProjects, sessionId + ".jsonl"), "utf8").split("\n");
  assert.equal(placed.length, lines.length + 1, "one line for one");
  assert.equal(JSON.parse(placed[1]).cwd, join(dest, "src"));
  assert.equal(JSON.parse(placed[2]).cwd, join(dest, "src", "deep"));
  assert.match(placed[2], /see .*laptop\/My App\/a\.txt/, "only cwd fields change");
  assert.equal(placed[3], "not json, kept as it is");
  assert.equal(JSON.parse(placed[4]).cwd, "/somewhere/else");
  const sub = readFileSync(join(cloudProjects, sessionId, "subagents", "agent-1.jsonl"), "utf8");
  assert.equal(JSON.parse(sub.split("\n")[0]).cwd, join(dest, "src"));
  assert.equal(readFileSync(join(cloudProjects, "memory", "MEMORY.md"), "utf8"), "- the pricing table uses cents\n", "the folder's memory came along");

  // The same chat moved again lands next to the first copy, not over it.
  const again = await upload(ask, archive, result.bytes);
  assert.equal(again.path, join(workspace, "My-App-2"));
});

test("a Codex thread moves with its rollout file", { skip: !bridgeReady }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "studio-move-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const folder = join(dir, "laptop", "notes");
  mkdirSync(join(folder, "node_modules", "x"), { recursive: true });
  writeFileSync(join(folder, "todo.md"), "- move\n");
  writeFileSync(join(folder, "node_modules", "x", "i.js"), "heavy\n");
  const home = join(dir, "laptop-home");
  const threadId = "019a0000-aaaa-bbbb-cccc-dddddddddddd";
  const rel = `2026/12/05/rollout-2026-12-05T10-00-00-${threadId}.jsonl`;
  mkdirSync(dirname(join(home, ".codex", "sessions", rel)), { recursive: true });
  writeFileSync(join(home, ".codex", "sessions", rel), [
    line({ type: "session_meta", payload: { id: threadId, cwd: folder } }),
    line({ type: "turn_context", payload: { cwd: folder, model: "m" } }),
  ].join("\n") + "\n");

  const { result, archive } = await pack(home, null, { agent: "codex", sessionId: threadId, cwd: folder });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.git, false);
  const { ask, workspace, home: cloudHome } = await startBridge(t, dir);
  const moved = await upload(ask, archive, result.bytes);
  assert.equal(moved.ok, true, moved.error);
  assert.equal(moved.cwd, join(workspace, "notes"));
  assert.equal(readFileSync(join(moved.cwd, "todo.md"), "utf8"), "- move\n");
  assert.equal(existsSync(join(moved.cwd, "node_modules")), false, "heavy folders stay behind outside git too");
  const rollout = readFileSync(join(cloudHome, ".codex", "sessions", rel), "utf8").split("\n");
  assert.equal(JSON.parse(rollout[0]).payload.cwd, moved.cwd);
  assert.equal(JSON.parse(rollout[1]).payload.cwd, moved.cwd);
});

test("a folder over the limit is refused before anything is packed", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "studio-move-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const folder = join(dir, "big");
  mkdirSync(folder);
  writeFileSync(join(folder, "huge.bin"), "");
  truncateSync(join(folder, "huge.bin"), 6 * 1024 ** 3); // sparse: no disk used
  const transcript = join(dir, "s.jsonl");
  writeFileSync(transcript, line({ type: "user" }) + "\n");
  const { result } = await pack(dir, transcript, { agent: "claude", sessionId: "11111111-2222-3333-4444-555555555555", cwd: folder });
  assert.equal(result.ok, false);
  assert.equal(result.error, "The folder is over 5 GB, too big to move.", "no word of git outside a repository");
});

test("a chat in the home Desktop over the limit moves alone, into an empty folder", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "studio-move-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const desktop = join(dir, "Desktop");
  mkdirSync(desktop);
  writeFileSync(join(desktop, "huge.bin"), "");
  truncateSync(join(desktop, "huge.bin"), 6 * 1024 ** 3); // sparse: no disk used
  writeFileSync(join(desktop, "note.md"), "stays here\n");
  const transcript = join(dir, "s.jsonl");
  writeFileSync(transcript, line({ type: "user", cwd: desktop }) + "\n");
  const { result, archive } = await pack(dir, transcript, { agent: "claude", sessionId: "11111111-2222-3333-4444-555555555555", cwd: desktop });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.folderLeft, true);
  assert.equal(result.files, 1, "only the session file is packed");
  const file = join(dir, "a.tar.gz");
  writeFileSync(file, archive);
  const names = execFileSync("tar", ["-tzf", file], { encoding: "utf8" }).trim().split("\n");
  assert.deepEqual(names.sort(), ["session/11111111-2222-3333-4444-555555555555.jsonl", "studio-move.json"]);
  const manifest = JSON.parse(execFileSync("tar", ["-xzOf", file, "studio-move.json"], { encoding: "utf8" }));
  assert.equal(manifest.name, "Desktop");
  assert.equal(manifest.folderLeft, true);
  // A project folder of the same size still refuses: only general folders move the chat alone.
  const project = join(dir, "Desktop", "film");
  mkdirSync(project);
  rmSync(join(desktop, "huge.bin"));
  writeFileSync(join(project, "huge.bin"), "");
  truncateSync(join(project, "huge.bin"), 6 * 1024 ** 3);
  const refused = await pack(dir, transcript, { agent: "claude", sessionId: "11111111-2222-3333-4444-555555555555", cwd: project });
  assert.equal(refused.result.ok, false);
  assert.match(refused.result.error, /too big to move/);
});

test("a move cancelled while it packs stops and leaves no archive behind", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "studio-move-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const folder = join(dir, "notes");
  mkdirSync(folder);
  writeFileSync(join(folder, "a.md"), "a\n");
  const transcript = join(dir, "s.jsonl");
  writeFileSync(transcript, line({ type: "user" }) + "\n");
  const { scope, sent } = loadHost(dir, transcript);
  const packing = scope.exportChat({ requestId: "r1", agent: "claude", sessionId: "11111111-2222-3333-4444-555555555555", cwd: folder });
  scope.dropChatExport("r1"); // the panel's Cancel
  await packing;
  const result = sent.filter((m) => m.type === "chatExport").at(-1);
  assert.equal(result.ok, false);
  assert.equal(result.error, "Cancelled.");
  scope.exportChatRead({ requestId: "r1", offset: 0 });
  assert.match(sent.at(-1).error, /gone/);
});

test("a chat with no saved history on this computer is not packed", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "studio-move-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { result } = await pack(dir, null, { agent: "claude", sessionId: "11111111-2222-3333-4444-555555555555", cwd: dir });
  assert.equal(result.ok, false);
  assert.match(result.error, /saved history/);
});

test("the bridge refuses parts past the upload's size and uploads it doesn't know", { skip: !bridgeReady }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "studio-move-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { ask } = await startBridge(t, dir);
  const huge = await ask({ type: "cloudUploadStart", size: 7 * 1024 ** 3 });
  assert.equal(huge.ok, false);
  assert.match(huge.error, /over 6 GB/);
  const start = await ask({ type: "cloudUploadStart", size: 10 });
  assert.equal(start.ok, true);
  const over = await ask({ type: "cloudUploadPart", uploadId: start.uploadId, offset: 8, data: Buffer.from("abcd").toString("base64") });
  assert.equal(over.ok, false);
  const early = await ask({ type: "cloudMoveIn", uploadId: start.uploadId });
  assert.equal(early.ok, false);
  assert.match(early.error, /isn't complete/);
  const unknown = await ask({ type: "cloudMoveIn", uploadId: "nope" });
  assert.equal(unknown.ok, false);
});

// ---- the panel's side (cloud-panel.js moveChat) ----------------------------------------------

// cloud-panel.js against a fake helper and bridge. `bridge(msg)` answers a cloud request.
function loadPanel({ bridge, archive }) {
  const timers = [];
  const chrome = {
    storage: {
      local: { get: (_k, cb) => cb({ studioCloudAuth: { accessToken: "t" } }), set: (_v, cb) => cb && cb(), remove: (_k, cb) => cb && cb() },
      session: { get: (_k, cb) => cb({ studioCloudStatus: { phase: "connected" } }) },
      onChanged: { addListener() {} },
    },
    runtime: { lastError: undefined },
  };
  const ctx = { chrome, console, Date, Promise, Map, Set, Math, Error, clearTimeout() {},
    setTimeout: (fn) => { timers.push(fn); return timers.length; } };
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.runInNewContext(readFileSync(new URL("../../src/panel/cloud-panel.js", import.meta.url), "utf8"), ctx);
  const sent = [];
  const panel = ctx.StudioCloudPanel;
  const answer = (msg) => queueMicrotask(() => panel.onHostMessage(msg));
  panel.bind({ post: (msg) => {
    sent.push(msg);
    if (msg.where === "local" && msg.type === "exportChat") {
      answer({ type: "chatExport", requestId: msg.requestId, phase: "count", files: 3, bytes: 10 });
      answer({ type: "chatExport", requestId: msg.requestId, phase: "pack", files: 1, bytes: 4, total: 10 });
      answer({ type: "chatExport", requestId: msg.requestId, done: true, ok: true, size: archive.length, files: 3, bytes: 10, git: true });
    } else if (msg.where === "local" && msg.type === "exportChatRead") {
      const data = archive.subarray(msg.offset, msg.offset + 512 * 1024);
      answer({ type: "chatExportChunk", requestId: msg.requestId, offset: msg.offset, data: data.toString("base64"), n: data.length, done: msg.offset + data.length >= archive.length });
    } else if (msg.where === "cloud" && msg.reqId) {
      const reply = bridge(msg);
      if (reply) answer({ type: "cloudDone", reqId: msg.reqId, ...reply });
    }
    return true;
  } });
  return { panel, sent, timers };
}

test("the panel moves the packed chat to the cloud in chunks and returns its new folder", async () => {
  const archive = randomBytes(1300 * 1024);
  const got = Buffer.alloc(archive.length);
  const { panel, sent } = loadPanel({ archive, bridge: (msg) => {
    if (msg.type === "cloudUploadStart") return { ok: true, uploadId: "u1" };
    if (msg.type === "cloudUploadPart") { Buffer.from(msg.data, "base64").copy(got, msg.offset); return { ok: true }; }
    if (msg.type === "cloudMoveIn") return { ok: true, path: "/workspace/app", cwd: "/workspace/app/src" };
  } });
  await panel.ready;
  const steps = [];
  const moved = await panel.moveChat({ agent: "claude", sessionId: "s", cwd: "/Users/me/app/src" }, (p) => steps.push(p.step));
  assert.deepEqual({ path: moved.path, cwd: moved.cwd, git: moved.git }, { path: "/workspace/app", cwd: "/workspace/app/src", git: true });
  assert.ok(got.equals(archive), "every byte arrived where it belongs");
  assert.deepEqual([...new Set(steps)], ["count", "pack", "upload", "unpack"]);
  const parts = sent.filter((m) => m.type === "cloudUploadPart").map((m) => m.offset).sort((a, b) => a - b);
  assert.deepEqual(parts, [0, 512 * 1024, 1024 * 1024]);
  assert.equal(sent.filter((m) => m.type === "exportChat")[0].where, "local");
  assert.ok(sent.some((m) => m.type === "exportChatDone" && m.where === "local"), "the helper drops its copy");
  assert.ok(!sent.some((m) => m.type === "cloudUploadCancel"));
});

test("a part the cloud refuses stops the move and drops both copies", async () => {
  const archive = randomBytes(2000 * 1024);
  const { panel, sent } = loadPanel({ archive, bridge: (msg) => {
    if (msg.type === "cloudUploadStart") return { ok: true, uploadId: "u1" };
    if (msg.type === "cloudUploadPart") return msg.offset === 512 * 1024 ? { ok: false, error: "Disk full." } : { ok: true };
  } });
  await panel.ready;
  await assert.rejects(panel.moveChat({ agent: "claude", sessionId: "s", cwd: "/x" }), /Disk full/);
  assert.ok(!sent.some((m) => m.type === "cloudMoveIn"));
  assert.ok(sent.some((m) => m.type === "cloudUploadCancel" && m.uploadId === "u1"));
  assert.ok(sent.some((m) => m.type === "exportChatDone"));
});

test("Cancel during the upload stops it and drops both copies", async () => {
  const archive = randomBytes(20 * 512 * 1024); // 20 chunks, 6 in flight at once
  const abort = new AbortController();
  let parts = 0;
  const { panel, sent } = loadPanel({ archive, bridge: (msg) => {
    if (msg.type === "cloudUploadStart") return { ok: true, uploadId: "u1" };
    if (msg.type === "cloudUploadPart") { if (++parts === 2) abort.abort(); return { ok: true }; }
    if (msg.type === "cloudMoveIn") return { ok: true, path: "/workspace/x", cwd: "/workspace/x" };
  } });
  await panel.ready;
  await assert.rejects(panel.moveChat({ agent: "claude", sessionId: "s", cwd: "/x" }, () => {}, abort.signal), (e) => e.cancelled === true);
  await new Promise((r) => setTimeout(r, 20)); // lanes still in flight see the cancel
  assert.ok(parts < 20, `the upload stopped (${parts} of 20 parts sent)`);
  assert.ok(!sent.some((m) => m.type === "cloudMoveIn"));
  assert.ok(sent.some((m) => m.type === "cloudUploadCancel" && m.uploadId === "u1"));
  assert.ok(sent.some((m) => m.type === "exportChatDone"));
});

test("a v4 bridge refuses a big archive: the move says how to update it", async () => {
  const archive = randomBytes(1000);
  const { panel } = loadPanel({ archive, bridge: (msg) => (msg.type === "cloudUploadStart" ? { ok: false, error: "Bad upload size." } : null) });
  await panel.ready;
  await assert.rejects(panel.moveChat({ agent: "claude", sessionId: "s", cwd: "/x" }), /older Lizard Studio\. Pause it in Settings → Cloud/);
});

test("a bridge too old to take uploads never answers: the move says how to update it", async () => {
  const archive = randomBytes(1000);
  const { panel, sent, timers } = loadPanel({ archive, bridge: () => null });
  await panel.ready;
  const move = panel.moveChat({ agent: "claude", sessionId: "s", cwd: "/x" });
  for (let i = 0; i < 20 && !sent.some((m) => m.type === "cloudUploadStart"); i++) await new Promise((r) => setImmediate(r));
  timers.at(-1)(); // cloudUploadStart's wait runs out
  await assert.rejects(move, /older Lizard Studio\. Pause it in Settings → Cloud/);
});
