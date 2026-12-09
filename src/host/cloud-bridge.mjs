#!/usr/bin/env node
// Lizard Studio cloud bridge. Runs inside the user's Studio sandbox on Lizard and links
// the extension's service worker to the Studio host that runs there:
//
//   Chrome worker --wss /studio-->  this bridge  --unix socket-->  router.mjs daemon
//                                                                   (claude-host, codex-host)
//
// The daemon speaks Chrome's native-messaging framing (4-byte LE length + JSON) and serves
// one browser at a time; the bridge holds that link and lends it to the extension. Every
// message passes through unchanged, `browser` requests included: the extension runs them
// in the user's own Chrome and answers with `browserResult`, exactly as over native
// messaging. A newer connection takes over; the old one is closed with code 4009.
//
// The bridge also looks after the sandbox: it pauses it after a stretch with no turn, no
// shell command and no extension connected, keeps a "pause, never delete" lifetime two
// hours ahead (onTimeout "pause") so a hung box still stops, and records when each chat's
// turn ended so the extension can mark chats that finished while it was away.
//
// The port is reachable only through Lizard's port exposure (which checks its access
// token), and every connection also needs the bridge key kept on the volume.
//
// Node built-ins only, no dependencies.

import { createServer } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { spawn } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, statfsSync, writeFileSync, writeSync, openSync, readSync, closeSync } from "node:fs";
import { cpus, freemem, homedir, loadavg, totalmem } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";

// 2: answers cloudPing with cloudPong, so the extension can tell a dead connection (a deleted
// or crashed sandbox whose proxy never closed the socket) from a quiet one.
// 3: answers cloudStats with the sandbox's CPU, memory and disk (the panel's usage popover).
// 4: takes a chat moved in from the user's computer (cloudUploadStart/Part, cloudMoveIn).
// 5: takes moved chats up to 6 GB packed (5 GB of files, which footage hardly shrinks).
// 6: knows Lizard Bot, the Mac app (client "mac"); answers its `mac_*` ops itself
//    when the browser holds the bridge instead.
// 7: lists the sandbox's past chats (cloudSessions); cloudHello says `shared` once Lizard Bot has
//    used this cloud, so the browser adds the chats made there to its history too.
export const BRIDGE_VERSION = 7;
const PORT = Number(process.env.LIZARD_STUDIO_BRIDGE_PORT || 8789);
const HOST_DIR = process.env.LIZARD_STUDIO_HOST_DIR || dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = process.env.LIZARD_STUDIO_CLOUD_DIR || (existsSync("/workspace") ? "/workspace/.studio" : join(homedir(), ".lizard-studio-cloud"));
const STATE_DIR = join(STUDIO_DIR, "state");
const DAEMON_SOCKET = join(HOST_DIR, "router-cloud.sock");
const LOG_FILE = join(STATE_DIR, "bridge.log");
const WINDOW_ID = 1;
const HOUR = 3600_000;
const LIFETIME_MS = 2 * HOUR;
const FILE_CHUNK = 512 * 1024;
const FILE_MAX = 1024 * 1024 * 1024;

mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });

function log(...args) {
  try { appendFileSync(LOG_FILE, `${new Date().toISOString()} ${args.join(" ")}\n`); } catch {}
}

function readJson(path, fallback) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return fallback; }
}
function writeJson(path, value) {
  try {
    const tmp = path + ".tmp";
    writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
    renameSync(tmp, path);
  } catch (e) { log("write failed", path, e.message); }
}

// config.json: { sandboxId, api, idleMinutes } written by cloud-setup.sh and the extension.
function config() {
  const c = readJson(join(STATE_DIR, "config.json"), {});
  return {
    sandboxId: typeof c.sandboxId === "string" ? c.sandboxId : "",
    api: typeof c.api === "string" && /^https:\/\//.test(c.api) ? c.api.replace(/\/$/, "") : "https://lizard.build",
    idleMinutes: Number.isFinite(c.idleMinutes) && c.idleMinutes >= 0 ? c.idleMinutes : 30,
    sharedWithMac: c.sharedWithMac === true,
  };
}
function setConfig(patch) {
  writeJson(join(STATE_DIR, "config.json"), { ...readJson(join(STATE_DIR, "config.json"), {}), ...patch });
}

function bridgeKey() {
  try { return readFileSync(join(STATE_DIR, "bridge-key"), "utf8").trim(); } catch { return ""; }
}
function keyMatches(given) {
  const want = bridgeKey();
  if (!want || typeof given !== "string" || given.length !== want.length) return false;
  return timingSafeEqual(Buffer.from(given), Buffer.from(want));
}

// ---- Lizard API, as this sandbox ---------------------------------------------------

// The sandbox's own key (created with withSessionKey): scoped to the Studio project, gone
// with the sandbox. It may pause its own sandbox and set its lifetime; nothing else is used.
function sessionKey() {
  const c = readJson(join(homedir(), ".lizard", "config.json"), {});
  return c?.credentials?.accessToken || "";
}
async function lizard(method, path, body) {
  const key = sessionKey();
  const { api } = config();
  if (!key) throw new Error("no sandbox session key");
  const res = await fetch(api + path, {
    method,
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text.slice(0, 200)}`);
  try { return JSON.parse(text); } catch { return {}; }
}

let lifetimeAt = 0;
async function keepLifetime() {
  const { sandboxId } = config();
  if (!sandboxId) return;
  try {
    await lizard("POST", `/api/sandboxes/${sandboxId}/timeout`, { timeoutMs: LIFETIME_MS, onTimeout: "pause" });
    lifetimeAt = Date.now();
  } catch (e) { log("lifetime not set:", e.message); }
}
setInterval(() => { if (Date.now() - lifetimeAt > HOUR) keepLifetime(); }, 60_000).unref();
setTimeout(keepLifetime, 5_000).unref();

let pausing = false;
async function pauseSelf(why) {
  const { sandboxId } = config();
  if (!sandboxId || pausing) return;
  pausing = true;
  saveChats();
  log("pausing the sandbox:", why);
  try { await lizard("POST", `/api/sandboxes/${sandboxId}/pause`, {}); }
  catch (e) { log("pause failed:", e.message); pausing = false; }
}

// ---- the daemon link ------------------------------------------------------------

let link = null;
let dialing = false;
let launchedAt = 0;
let attachesSent = 0;
let snapshotsSeen = 0;
let replaying = false;

function startDaemon() {
  if (!existsSync(join(HOST_DIR, "router.mjs"))) { log("no router.mjs in", HOST_DIR); return; }
  launchedAt = Date.now();
  const child = spawn(process.execPath, [join(HOST_DIR, "router.mjs")], {
    cwd: existsSync("/workspace") ? "/workspace" : homedir(),
    detached: true,
    stdio: "ignore",
    env: {
      ...process.env,
      HOME: homedir(), SHELL: process.env.SHELL || "/bin/bash", IS_SANDBOX: "1",
      LIZARD_STUDIO_CLOUD: "1",
      LIZARD_STUDIO_ROUTER_DAEMON: "1", LIZARD_STUDIO_ROUTER_SOCKET: DAEMON_SOCKET,
    },
  });
  child.unref();
  log("started host daemon pid", child.pid);
}

function dial(attempt = 0) {
  if (link || (dialing && attempt === 0)) return;
  dialing = true;
  const sock = net.createConnection(DAEMON_SOCKET);
  sock.once("connect", () => {
    dialing = false;
    link = sock;
    log("daemon link up");
    sock.on("data", frameReader(fromDaemon));
    sock.on("error", () => {});
    sock.on("close", () => {
      if (link !== sock) return;
      link = null;
      log("daemon link closed");
      // A restarted host has new state; the extension attaches again.
      peer?.close(1012, "Studio host restarted");
      setTimeout(() => dial(), 300);
    });
    attachesSent = 0;
    snapshotsSeen = 0;
    replaying = true;
    toDaemon(JSON.stringify({ type: "runtimeAttach", windowId: WINDOW_ID }));
    if (peer) for (const text of peer.pending.splice(0)) toDaemon(text, peer);
  });
  sock.once("error", () => {
    sock.destroy();
    if (Date.now() - launchedAt > 15000) startDaemon();
    if (attempt > 300) { dialing = false; log("could not reach the host daemon"); return; }
    setTimeout(() => dial(attempt + 1), attempt < 20 ? 150 : 1000);
  });
}

function frame(text) {
  const body = Buffer.from(text, "utf8");
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  return Buffer.concat([head, body]);
}
function frameReader(onFrame) {
  let chunks = [];
  let size = 0;
  return (chunk) => {
    chunks.push(chunk);
    size += chunk.length;
    while (size >= 4) {
      const buf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
      chunks = [buf];
      const len = buf.readUInt32LE(0);
      if (len > 64 * 1024 * 1024) throw new Error("bad frame length " + len);
      if (buf.length < 4 + len) return;
      onFrame(buf.subarray(4, 4 + len).toString("utf8"));
      const rest = buf.subarray(4 + len);
      chunks = rest.length ? [rest] : [];
      size = rest.length;
    }
  };
}

function toDaemon(text, from = null) {
  if (!link) return false;
  link.write(frame(text));
  if (text.includes('"runtimeAttach"')) {
    attachesSent++;
    if (from) from.waitFor = attachesSent;
  }
  return true;
}

// ---- what is going on: turns, questions, shell commands ------------------------------

const chats = new Map(); // id -> { running, waiting:Set, lastResultAt, failed }
const shells = new Set(); // composer shell commands still running (execId)
let lastActivityAt = Date.now();
let peerGoneAt = Date.now();

function chatState(id) {
  let c = chats.get(id);
  if (!c) { c = { running: false, waiting: new Set(), lastResultAt: 0, failed: false }; chats.set(id, c); }
  return c;
}

function track(msg, fromPeer) {
  if (!msg || typeof msg !== "object") return;
  if (!fromPeer && msg.type === "daemonSnapshot") {
    for (const s of msg.sessions || []) {
      if (!s?.id) continue;
      const c = chatState(String(s.id));
      c.running = !!s.running;
      c.failed = !!s.failed;
    }
    return;
  }
  if (!fromPeer && msg.type === "bashStart" && msg.execId != null) { shells.add(msg.execId); lastActivityAt = Date.now(); }
  if (!fromPeer && msg.type === "bashExit") { shells.delete(msg.execId); lastActivityAt = Date.now(); }
  if (msg.id == null) return;
  const id = String(msg.id);
  if (fromPeer) {
    if (msg.type === "prompt") { const c = chatState(id); c.running = true; c.failed = false; lastActivityAt = Date.now(); }
    else if (msg.type === "permissionResult") chats.get(id)?.waiting.delete(msg.requestId);
    else if (msg.type === "close" || msg.type === "stop") chats.delete(id);
    return;
  }
  const c = chatState(id);
  switch (msg.type) {
    case "turnStarted": c.running = true; c.failed = false; lastActivityAt = Date.now(); break;
    case "permission": c.waiting.add(msg.requestId); break;
    case "permissionCancel": c.waiting.delete(msg.requestId); break;
    case "interrupted":
    case "exit":
      c.running = false; c.waiting.clear(); c.failed = true; lastActivityAt = Date.now(); break;
    case "event":
      if (msg.data?.type === "result") {
        c.running = false; c.waiting.clear(); c.failed = !!msg.data.is_error;
        // The daemon's replay to our own attach repeats answers from before we started.
        if (!replaying) { c.lastResultAt = Date.now(); saveChats(); }
        lastActivityAt = Date.now();
      } else if (c.running) lastActivityAt = Date.now();
      break;
  }
}

function chatsView() {
  const out = {};
  for (const [id, c] of chats) out[id] = { running: c.running, waiting: c.waiting.size > 0, lastResultAt: c.lastResultAt, failed: c.failed };
  return out;
}
function saveChats() {
  writeJson(join(STATE_DIR, "chats.json"), { at: Date.now(), chats: chatsView() });
}
// Results from before a restart (pause, crash) stay known.
for (const [id, c] of Object.entries(readJson(join(STATE_DIR, "chats.json"), {}).chats || {})) {
  chats.set(id, { running: false, waiting: new Set(), lastResultAt: Number(c.lastResultAt) || 0, failed: !!c.failed });
}

// Pause after `idleMinutes` with nothing running and nobody connected. A turn that waits
// for an answer nobody can give is stopped first; its question stays in the chat.
setInterval(() => {
  const { idleMinutes } = config();
  if (!idleMinutes || peer || pausing) return;
  const now = Date.now();
  const idleFor = now - Math.max(peerGoneAt, lastActivityAt);
  if (idleFor < idleMinutes * 60_000) return;
  const stuck = [...chats.entries()].filter(([, c]) => c.running && c.waiting.size);
  for (const [id] of stuck) {
    log("stopping a turn that waits for an answer:", id);
    toDaemon(JSON.stringify({ type: "interrupt", id }));
  }
  if (shells.size || [...chats.values()].some((c) => c.running && !c.waiting.size)) return;
  pauseSelf(`idle for ${Math.round(idleFor / 60000)} min`);
}, 30_000).unref();

// ---- messages from the daemon ---------------------------------------------------

function fromDaemon(text) {
  let msg = null;
  try { msg = JSON.parse(text); } catch {}
  if (msg) {
    if (msg.type === "browser" && typeof msg.bid === "number" && !(peer && peer.attached)) {
      toDaemon(JSON.stringify({ type: "browserResult", bid: msg.bid, ok: false,
        error: "Browser disconnected: the user's browser is not connected to Lizard Studio right now (the laptop may be asleep). Continue with work that does not need the browser and say what you could not check." }));
      return;
    }
    if (msg.type === "browser" && typeof msg.bid === "number" && String(msg.op).startsWith("mac_") && peer.client !== "mac") {
      toDaemon(JSON.stringify({ type: "browserResult", bid: msg.bid, ok: false,
        error: "The user's Mac is not connected: the Mac tools work only while Lizard Bot, the Mac app, holds the cloud (now the browser extension does). Continue without the Mac and say what you could not do." }));
      return;
    }
    if (msg.type === "daemonSnapshot") snapshotsSeen++;
    if (msg.type === "daemonRestoreDone") replaying = false;
    track(msg, false);
  }
  if (peer && snapshotsSeen >= peer.waitFor) peer.send(text);
}

// ---- files the extension downloads --------------------------------------------------

function sendFile(p, msg) {
  const reqId = msg.reqId;
  const reply = (extra) => p.send(JSON.stringify({ type: "cloudFile", reqId, ...extra }));
  try {
    const path = resolve(String(msg.path || ""));
    const st = statSync(path);
    if (!st.isFile()) return reply({ done: true, error: "Not a file" });
    if (st.size > FILE_MAX) return reply({ done: true, error: "The file is larger than 1 GB" });
    const fd = openSync(path, "r");
    let offset = 0, seq = 0;
    const buf = Buffer.alloc(FILE_CHUNK);
    const step = () => {
      if (!p.open) { closeSync(fd); return; }
      const n = readSync(fd, buf, 0, FILE_CHUNK, offset);
      offset += n;
      const done = n === 0 || offset >= st.size;
      reply({ seq: seq++, data: buf.subarray(0, n).toString("base64"), done, size: st.size, name: basename(path) });
      if (done) closeSync(fd);
      else setImmediate(step);
    };
    step();
  } catch (e) {
    reply({ done: true, error: e.code === "ENOENT" ? "No such file in the cloud" : e.message });
  }
}

// ---- folders in /workspace (the cloud's folder picker) --------------------------------

const WORKSPACE = process.env.LIZARD_STUDIO_WORKSPACE || (existsSync("/workspace") ? "/workspace" : homedir());
function listDirs() {
  try {
    return readdirSync(WORKSPACE, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith(".") && d.name !== "lost+found")
      .map((d) => ({ name: d.name, path: join(WORKSPACE, d.name), git: existsSync(join(WORKSPACE, d.name, ".git")) }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch { return []; }
}
function makeDir(name) {
  const clean = String(name || "").trim();
  if (!/^[A-Za-z0-9._-][A-Za-z0-9 ._-]{0,99}$/.test(clean) || clean === "." || clean === "..") return { ok: false, error: "Use letters, digits, dots, dashes and underscores." };
  const path = join(WORKSPACE, clean);
  try { mkdirSync(path, { recursive: true }); return { ok: true, path }; }
  catch (e) { return { ok: false, error: e.message }; }
}
function cloneRepo(url, done) {
  const u = String(url || "").trim();
  if (!/^(https:\/\/|git@)[^\s]+$/.test(u)) { done({ ok: false, error: "Paste an https:// or git@ repository URL." }); return; }
  const name = basename(u.replace(/\.git$/, "").replace(/\/+$/, "")).replace(/[^A-Za-z0-9._-]/g, "-") || "repo";
  let path = join(WORKSPACE, name);
  for (let i = 2; existsSync(path); i++) path = join(WORKSPACE, `${name}-${i}`);
  const child = spawn("git", ["clone", "--", u, path], { cwd: WORKSPACE, stdio: ["ignore", "ignore", "pipe"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  let err = "";
  child.stderr.on("data", (d) => { err = (err + d).slice(-2000); });
  const timer = setTimeout(() => child.kill("SIGKILL"), 10 * 60_000);
  child.on("error", (e) => { clearTimeout(timer); done({ ok: false, error: e.message }); });
  child.on("exit", (code) => {
    clearTimeout(timer);
    done(code === 0 ? { ok: true, path } : { ok: false, error: err.trim().split("\n").slice(-2).join(" ") || `git exited with code ${code}` });
  });
}

// ---- a chat moved in from the user's computer -------------------------------------------
//
// The helper on the user's computer packs a chat's folder and saved session into one .tar.gz
// (claude-host.mjs, exportChat); the panel sends it here in chunks (cloudUploadStart, then
// cloudUploadPart). cloudMoveIn unpacks it: the folder becomes /workspace/<name> (<name>-2, …
// when the name is taken), and the session goes where the agent looks for it, its working
// folder rewritten to the new place, so the chat resumes here.

const INCOMING = join(STUDIO_DIR, "incoming");
const UPLOAD_MAX = 6 * 1024 * 1024 * 1024;
// An upload with no new part for this long was abandoned.
const UPLOAD_KEEP_MS = HOUR;
const uploads = new Map(); // uploadId -> { path, fd, size, received, timer }
rmSync(INCOMING, { recursive: true, force: true }); // uploads cut off by a restart
mkdirSync(INCOMING, { recursive: true, mode: 0o700 });

function uploadStart(msg) {
  const size = Number(msg.size), bytes = Number(msg.bytes) || 0;
  if (!Number.isSafeInteger(size) || size <= 0 || size > UPLOAD_MAX) return { ok: false, error: "The packed chat is over 6 GB, too big to move." };
  try {
    const s = statfsSync(WORKSPACE);
    // Room for the archive, what it unpacks to and some to spare.
    if (s.bavail * s.bsize < size + bytes + 256 * 1024 * 1024) return { ok: false, error: "The cloud's disk is too full for this folder." };
  } catch {}
  const uploadId = createHash("sha256").update(String(Math.random()) + Date.now()).digest("hex").slice(0, 16);
  const path = join(INCOMING, uploadId + ".tar.gz");
  try {
    const fd = openSync(path, "w", 0o600);
    const timer = setTimeout(() => uploadDrop(uploadId), UPLOAD_KEEP_MS);
    timer.unref();
    uploads.set(uploadId, { path, fd, size, received: 0, timer });
    return { ok: true, uploadId };
  } catch (e) { return { ok: false, error: e.message }; }
}
function uploadPart(msg) {
  const u = uploads.get(String(msg.uploadId || ""));
  if (!u || u.fd == null) return { ok: false, error: "No such upload in the cloud." };
  const offset = Number(msg.offset);
  const data = Buffer.from(String(msg.data || ""), "base64");
  if (!Number.isSafeInteger(offset) || offset < 0 || offset + data.length > u.size) return { ok: false, error: "The upload went past its size." };
  try { writeSync(u.fd, data, 0, data.length, offset); }
  catch (e) { return { ok: false, error: e.code === "ENOSPC" ? "The cloud's disk is full." : e.message }; }
  u.received += data.length;
  clearTimeout(u.timer);
  u.timer = setTimeout(() => uploadDrop(String(msg.uploadId)), UPLOAD_KEEP_MS);
  u.timer.unref();
  return { ok: true, offset };
}
function uploadDrop(uploadId) {
  const u = uploads.get(uploadId);
  if (!u) return;
  uploads.delete(uploadId);
  clearTimeout(u.timer);
  if (u.fd != null) try { closeSync(u.fd); } catch {}
  rmSync(u.path, { force: true });
  rmSync(u.path + ".d", { recursive: true, force: true });
}

// A folder's or file's new home; a rename where it can, a copy across disks.
function moveTo(from, to) {
  mkdirSync(dirname(to), { recursive: true });
  try { renameSync(from, to); }
  catch (e) {
    if (e.code !== "EXDEV") throw e;
    cpSync(from, to, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
    rmSync(from, { recursive: true, force: true });
  }
}

// The session's `cwd` fields name the folder on the user's computer (or one under it, after a
// `cd`): point them at the new place. Lines stay one for one, so history cursors still hold.
function rewriteCwd(text, roots, dest) {
  const sorted = [...roots].sort((a, b) => b.length - a.length);
  const to = (v) => {
    for (const r of sorted) {
      if (v === r) return dest;
      if (v.startsWith(r + "/") || v.startsWith(r + "\\")) return dest + "/" + v.slice(r.length + 1).replace(/\\/g, "/");
    }
    return v;
  };
  return text.split("\n").map((line) => {
    if (!line.includes('"cwd"')) return line;
    let o;
    try { o = JSON.parse(line); } catch { return line; }
    let changed = false;
    const walk = (v) => {
      if (!v || typeof v !== "object") return;
      for (const k of Object.keys(v)) {
        if (k === "cwd" && typeof v[k] === "string") {
          const next = to(v[k]);
          if (next !== v[k]) { v[k] = next; changed = true; }
        } else walk(v[k]);
      }
    };
    walk(o);
    return changed ? JSON.stringify(o) : line;
  }).join("\n");
}
function rewriteTree(path, roots, dest) {
  const st = statSync(path);
  if (st.isDirectory()) { for (const n of readdirSync(path)) rewriteTree(join(path, n), roots, dest); return; }
  if (path.endsWith(".jsonl")) writeFileSync(path, rewriteCwd(readFileSync(path, "utf8"), roots, dest), { mode: st.mode & 0o777 });
}

function moveIn(msg, done) {
  const uploadId = String(msg.uploadId || "");
  const u = uploads.get(uploadId);
  if (!u || u.fd == null) { done({ ok: false, error: "No such upload in the cloud." }); return; }
  if (u.received < u.size) { done({ ok: false, error: "The upload isn't complete." }); return; }
  closeSync(u.fd);
  u.fd = null;
  const staging = u.path + ".d";
  mkdirSync(staging, { recursive: true, mode: 0o700 });
  const child = spawn("tar", ["-xzf", u.path, "-C", staging, "--no-same-owner"], { stdio: ["ignore", "ignore", "pipe"] });
  let err = "";
  child.stderr.on("data", (d) => { err = (err + d).slice(-2000); });
  child.on("error", (e) => { uploadDrop(uploadId); done({ ok: false, error: e.message }); });
  child.on("exit", (code) => {
    let result;
    try {
      if (code !== 0) throw new Error(err.trim().split("\n").slice(-2).join(" ") || `tar exited with code ${code}`);
      result = placeMove(staging);
    } catch (e) {
      log("move in failed:", e.message);
      result = { ok: false, error: e.message };
    }
    uploadDrop(uploadId);
    done(result);
  });
}

function placeMove(staging) {
  const m = readJson(join(staging, "studio-move.json"), null);
  if (!m || m.v !== 1) throw new Error("This upload isn't a moved chat.");
  const rel = String(m.cwdRel || "");
  const sessionId = String(m.sessionId || "");
  if (rel.split("/").some((p) => p === ".." || p === ".")) throw new Error("Bad folder in the moved chat.");
  if (!/^[A-Za-z0-9-]{8,80}$/.test(sessionId)) throw new Error("Bad session in the moved chat.");
  const roots = (Array.isArray(m.roots) ? m.roots : []).filter((r) => typeof r === "string" && r.length > 1);
  const name = String(m.name || "").replace(/[^A-Za-z0-9._-]/g, "-").replace(/^[.-]+/, "").slice(0, 80) || "project";
  let dest = join(WORKSPACE, name);
  for (let i = 2; existsSync(dest); i++) dest = join(WORKSPACE, `${name}-${i}`);
  const cwd = rel ? join(dest, rel) : dest;
  const session = join(staging, "session");
  if (m.session?.kind === "codex") {
    const path = String(m.session.path || "");
    if (!/^\d{4}\/\d{2}\/\d{2}\/rollout-[\w.-]+\.jsonl$/.test(path) || !path.endsWith(`-${sessionId}.jsonl`)) throw new Error("Bad Codex session in the moved chat.");
    const file = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "sessions", path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, rewriteCwd(readFileSync(join(session, path), "utf8"), roots, dest), { mode: 0o600 });
  } else {
    // Claude Code looks for <id>.jsonl in the folder named after the working directory.
    const dir = join(homedir(), ".claude", "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, sessionId + ".jsonl"), rewriteCwd(readFileSync(join(session, sessionId + ".jsonl"), "utf8"), roots, dest), { mode: 0o600 });
    const extra = join(session, sessionId);
    if (existsSync(extra)) {
      rmSync(join(dir, sessionId), { recursive: true, force: true });
      moveTo(extra, join(dir, sessionId));
      rewriteTree(join(dir, sessionId), roots, dest);
    }
    // The folder's auto memory comes along, unless the cloud already keeps one for it.
    if (existsSync(join(session, "memory")) && !existsSync(join(dir, "memory"))) moveTo(join(session, "memory"), join(dir, "memory"));
  }
  // The folder last: a session that can't be placed leaves no half-moved folder behind.
  const project = join(staging, "project");
  if (existsSync(project)) moveTo(project, dest);
  mkdirSync(cwd, { recursive: true });
  log("moved in:", dest, "session", sessionId);
  return { ok: true, path: dest, cwd };
}

// ---- the sandbox's load (the panel's usage popover) -----------------------------------
//
// The sandbox is its own VM, so /proc speaks for it alone. CPU is the busy share since the
// last reading; with no reading in the last 30 s, over a half-second pause.

let cpuLast = null, cpuPct = null;
function cpuTimes() {
  try {
    // user nice system idle iowait irq softirq steal
    const t = readFileSync("/proc/stat", "utf8").split("\n", 1)[0].trim().split(/\s+/).slice(1, 9).map(Number);
    return { idle: t[3] + t[4], total: t.reduce((a, b) => a + b, 0), at: Date.now() };
  } catch { return null; }
}
async function cpuBusy() {
  let now = cpuTimes();
  if (!now) return null;
  if (!cpuLast || now.at - cpuLast.at > 30_000) {
    cpuLast = now;
    await new Promise((r) => setTimeout(r, 500));
    now = cpuTimes();
  } else if (now.at - cpuLast.at < 1000 && cpuPct != null) return cpuPct; // another window just asked
  const total = now.total - cpuLast.total;
  if (total > 0) cpuPct = Math.round(100 * Math.min(1, Math.max(0, 1 - (now.idle - cpuLast.idle) / total)));
  cpuLast = now;
  return cpuPct;
}
// In use: MemTotal - MemAvailable, so the page cache the kernel gives back counts as free.
function memory() {
  let total = totalmem(), free = freemem();
  try {
    const info = readFileSync("/proc/meminfo", "utf8");
    const kb = (key) => Number(new RegExp(`^${key}:\\s+(\\d+)`, "m").exec(info)?.[1]) * 1024;
    if (kb("MemTotal") && kb("MemAvailable") >= 0) { total = kb("MemTotal"); free = kb("MemAvailable"); }
  } catch {}
  return { used: total - free, total, pct: Math.round((100 * (total - free)) / total) };
}
// Like df: the share is of what a user can fill, so blocks kept for root do not count.
function disk() {
  try {
    const s = statfsSync(WORKSPACE);
    const used = (s.blocks - s.bfree) * s.bsize, avail = s.bavail * s.bsize;
    return { path: WORKSPACE, used, total: s.blocks * s.bsize, pct: used + avail ? Math.round((100 * used) / (used + avail)) : 0 };
  } catch { return null; }
}
// ---- past chats -------------------------------------------------------------------
// Every conversation this sandbox's agents keep on disk, newest first, for a client that has no
// record of them (another browser, the Mac app on the same cloud): Claude Code's session files
// and Codex's rollouts. Only each file's head is read: its folder, and its first real prompt as
// the title. The client shows them in its history; opening one reads the transcript as usual.
const SESSIONS_MAX = 300;
const HEAD_BYTES = 64 * 1024;
function readHead(file) {
  let fd = null;
  try {
    fd = openSync(file, "r");
    const buf = Buffer.alloc(HEAD_BYTES);
    const n = readSync(fd, buf, 0, HEAD_BYTES, 0);
    const text = buf.subarray(0, n).toString("utf8");
    // A line cut at the buffer's end is not JSON: drop it.
    return (n === HEAD_BYTES ? text.slice(0, text.lastIndexOf("\n")) : text).split("\n");
  } catch { return []; }
  finally { if (fd != null) try { closeSync(fd); } catch {} }
}
// The panel wraps context it adds to a prompt (open tabs, selections) in these marks (chat.js
// CTX_MARK_START / CTX_MARK_END): not the user's words.
const CTX_MARK_RE = /\u200b\u200b\u200b[\s\S]*?\u200c\u200c\u200c\n*/g;
function promptTitle(text) {
  const t = String(text || "").replace(CTX_MARK_RE, " ").replace(/<([a-z][a-z_-]*)>[\s\S]*?<\/\1>/g, " ").replace(/\s+/g, " ").trim();
  if (!t || /^\/(usage|usage-credits|extra-usage|clear|compact)\b/.test(t) || t.startsWith("Caveat:")) return "";
  return t.length > 80 ? t.slice(0, 79).trimEnd() + "…" : t;
}
function claudeSessions(out) {
  const root = join(homedir(), ".claude", "projects");
  let dirs = [];
  try { dirs = readdirSync(root); } catch { return; }
  for (const dir of dirs) {
    let files = [];
    try { files = readdirSync(join(root, dir)).filter((f) => f.endsWith(".jsonl")); } catch { continue; }
    for (const f of files) {
      const file = join(root, dir, f);
      let st;
      try { st = statSync(file); } catch { continue; }
      if (!st.isFile() || st.size === 0) continue;
      let cwd = "", title = "", sidechain = false;
      for (const line of readHead(file)) {
        let o;
        try { o = JSON.parse(line); } catch { continue; }
        if (o.isSidechain) { sidechain = true; break; }
        if (!cwd && typeof o.cwd === "string") cwd = o.cwd;
        if (!title && o.type === "user" && !o.isMeta) {
          const c = o.message?.content;
          title = promptTitle(typeof c === "string" ? c : Array.isArray(c) ? c.filter((b) => b?.type === "text").map((b) => b.text).join(" ") : "");
        }
        if (cwd && title) break;
      }
      if (sidechain || !title || !cwd) continue;
      out.push({ agent: "claude", sessionId: f.slice(0, -6), cwd, title, updatedAt: Math.round(st.mtimeMs) });
    }
  }
}
function codexSessions(out) {
  const root = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "sessions");
  const walk = (dir, depth) => {
    let names = [];
    try { names = readdirSync(dir); } catch { return; }
    for (const name of names) {
      const path = join(dir, name);
      if (depth < 3) { walk(path, depth + 1); continue; }
      if (!/^rollout-.*\.jsonl$/.test(name)) continue;
      let st;
      try { st = statSync(path); } catch { continue; }
      let id = "", cwd = "", title = "";
      for (const line of readHead(path)) {
        let o;
        try { o = JSON.parse(line); } catch { continue; }
        const p = o.payload || {};
        if (o.type === "session_meta") { id = p.id || id; cwd = p.cwd || cwd; }
        if (!title && o.type === "response_item" && p.type === "message" && p.role === "user") {
          title = promptTitle((p.content || []).filter((b) => b?.type === "input_text").map((b) => b.text).join(" "));
        }
        if (id && cwd && title) break;
      }
      if (id && cwd && title) out.push({ agent: "codex", sessionId: id, cwd, title, updatedAt: Math.round(st.mtimeMs) });
    }
  };
  walk(root, 0);
}
function listSessions() {
  const out = [];
  claudeSessions(out);
  codexSessions(out);
  out.sort((a, b) => b.updatedAt - a.updatedAt);
  return out.slice(0, SESSIONS_MAX);
}

async function sandboxLoad() {
  return { cores: cpus().length, cpu: await cpuBusy(), load: loadavg()[0], mem: memory(), disk: disk() };
}

// ---- WebSocket server (RFC 6455, what Chrome uses) ----------------------------------

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

class Socket {
  constructor(socket) {
    this.socket = socket;
    this.open = true;
    this.buf = Buffer.alloc(0);
    this.parts = [];
    this.partOp = 0;
    this.onmessage = () => {};
    this.onclose = () => {};
    socket.setNoDelay(true);
    socket.on("data", (d) => this.read(d));
    socket.on("error", () => {});
    socket.on("close", () => this.finish());
    this.pinger = setInterval(() => this.raw(0x9, Buffer.alloc(0)), 25000);
  }
  read(d) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    for (;;) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0], b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0, op = b0 & 0x0f, masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f, off = 2;
      if (len === 126) { if (this.buf.length < 4) return; len = this.buf.readUInt16BE(2); off = 4; }
      else if (len === 127) {
        if (this.buf.length < 10) return;
        len = Number(this.buf.readBigUInt64BE(2)); off = 10;
        if (len > 256 * 1024 * 1024) { this.close(1009, "too big"); return; }
      }
      const need = off + (masked ? 4 : 0) + len;
      if (this.buf.length < need) return;
      let payload = this.buf.subarray(off + (masked ? 4 : 0), need);
      if (masked) {
        const mask = this.buf.subarray(off, off + 4);
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      this.buf = this.buf.subarray(need);
      if (op === 0x8) { this.close(1000, ""); return; }
      if (op === 0x9) { this.raw(0xa, payload); continue; }
      if (op === 0xa) continue;
      if (op === 0x1 || op === 0x2) { this.partOp = op; this.parts = [payload]; }
      else if (op === 0x0) this.parts.push(payload);
      else continue;
      if (fin) {
        const whole = Buffer.concat(this.parts);
        this.parts = [];
        if (this.partOp === 0x1) this.onmessage(whole.toString("utf8"));
      }
    }
  }
  raw(op, payload) {
    if (!this.open) return;
    const len = payload.length;
    const head = len < 126 ? Buffer.from([0x80 | op, len])
      : len < 65536 ? Buffer.from([0x80 | op, 126, len >> 8, len & 0xff])
        : (() => { const h = Buffer.alloc(10); h[0] = 0x80 | op; h[1] = 127; h.writeBigUInt64BE(BigInt(len), 2); return h; })();
    try { this.socket.write(Buffer.concat([head, payload])); } catch {}
  }
  send(text) { this.raw(0x1, Buffer.from(text, "utf8")); }
  close(code = 1000, reason = "") {
    if (!this.open) return;
    const r = Buffer.from(String(reason).slice(0, 120), "utf8");
    const p = Buffer.alloc(2 + r.length);
    p.writeUInt16BE(code, 0);
    r.copy(p, 2);
    this.raw(0x8, p);
    this.open = false;
    setTimeout(() => this.socket.destroy(), 200).unref();
    this.finish();
  }
  finish() {
    clearInterval(this.pinger);
    if (this.closed) return;
    this.closed = true;
    this.open = false;
    this.onclose();
  }
}

// ---- the extension ----------------------------------------------------------------

/** The extension's connection that currently owns the host. */
let peer = null;

function openPeer(ws, client) {
  if (peer) {
    log("taken over by a newer connection");
    peer.close(4009, client === "mac" ? "Lizard Bot opened your cloud chats"
      : peer.client === "mac" ? "Lizard Studio opened in a browser" : "Lizard Studio opened in another browser window");
  }
  const p = { ws, attached: false, client, waitFor: Infinity, pending: [], get open() { return ws.open; },
    send: (t) => ws.send(t), close: (code, why) => ws.close(code, why) };
  peer = p;
  lastActivityAt = Date.now();
  ws.onmessage = (text) => {
    if (peer !== p) return;
    let msg = null;
    try { msg = JSON.parse(text); } catch { return; }
    if (!msg || typeof msg !== "object") return;
    switch (msg.type) {
      case "cloudPing": p.send(JSON.stringify({ type: "cloudPong", at: Date.now() })); return;
      case "cloudHello":
        // Lizard Bot says so; the extension sends no client.
        if (msg.client === "mac") p.client = "mac";
        if (p.client === "mac" && !config().sharedWithMac) setConfig({ sharedWithMac: true });
        p.send(JSON.stringify({ type: "cloudHello", bridgeVersion: BRIDGE_VERSION, sandboxId: config().sandboxId,
          idleMinutes: config().idleMinutes, shared: config().sharedWithMac, chats: chatsView(), now: Date.now() }));
        return;
      case "cloudConfig":
        if (Number.isFinite(msg.idleMinutes) && msg.idleMinutes >= 0 && msg.idleMinutes <= 24 * 60) setConfig({ idleMinutes: msg.idleMinutes });
        return;
      case "cloudPauseNow":
        p.close(1000, "Pausing");
        pauseSelf("asked by the user");
        return;
      case "cloudReadFile":
        sendFile(p, msg);
        return;
      case "cloudListDirs":
        p.send(JSON.stringify({ type: "cloudDirs", reqId: msg.reqId, root: "/workspace", dirs: listDirs() }));
        return;
      case "cloudMkdir":
        p.send(JSON.stringify({ type: "cloudDone", reqId: msg.reqId, ...makeDir(msg.name) }));
        return;
      case "cloudClone":
        cloneRepo(msg.url, (result) => p.send(JSON.stringify({ type: "cloudDone", reqId: msg.reqId, ...result })));
        return;
      case "cloudUploadStart":
        p.send(JSON.stringify({ type: "cloudDone", reqId: msg.reqId, ...uploadStart(msg) }));
        return;
      case "cloudUploadPart":
        p.send(JSON.stringify({ type: "cloudDone", reqId: msg.reqId, ...uploadPart(msg) }));
        return;
      case "cloudUploadCancel":
        uploadDrop(String(msg.uploadId || ""));
        return;
      case "cloudMoveIn":
        // Unpacking a big folder takes a while: answer whichever connection holds the bridge then.
        moveIn(msg, (result) => { const to = p.open ? p : peer; to?.send(JSON.stringify({ type: "cloudDone", reqId: msg.reqId, ...result })); });
        return;
      case "cloudSessions":
        p.send(JSON.stringify({ type: "cloudSessions", reqId: msg.reqId, sessions: listSessions() }));
        return;
      case "cloudStats":
        sandboxLoad().then(
          (load) => { if (p.open) p.send(JSON.stringify({ type: "cloudStats", reqId: msg.reqId, ...load })); },
          (err) => log("load:", err?.message));
        return;
    }
    if (msg.type === "runtimeAttach") {
      p.attached = true;
      text = JSON.stringify({ ...msg, windowId: WINDOW_ID });
    }
    if (!p.attached) return;
    track(msg, true);
    if (!toDaemon(text, p)) { p.pending.push(text); dial(); }
  };
  ws.onclose = () => {
    if (peer !== p) return;
    peer = null;
    peerGoneAt = Date.now();
    saveChats();
  };
}

// ---- HTTP -----------------------------------------------------------------------

const server = createServer((req, res) => {
  const url = new URL(req.url, "http://bridge");
  if (url.pathname === "/health") {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ ok: true, bridge: BRIDGE_VERSION, linked: !!link, connected: !!peer }));
    return;
  }
  res.statusCode = 404;
  res.end("Not found");
});

server.on("upgrade", (req, socket) => {
  const url = new URL(req.url, "http://bridge");
  const key = req.headers["sec-websocket-key"];
  const fail = (code, text) => { socket.end(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); };
  if (!key || (req.headers.upgrade || "").toLowerCase() !== "websocket") return fail(400, "Bad Request");
  if (!keyMatches(url.searchParams.get("k"))) return fail(403, "Forbidden");
  if (url.pathname !== "/studio") return fail(404, "Not Found");
  const accept = createHash("sha1").update(key + GUID).digest("base64");
  socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
  // Lizard Bot says so here too (?client=mac), so a browser it takes over learns why.
  openPeer(new Socket(socket), url.searchParams.get("client") === "mac" ? "mac" : "");
  dial();
});

server.on("error", (err) => {
  log("server error", err.message);
  if (err.code === "EADDRINUSE") process.exit(0);
});

server.listen(PORT, "0.0.0.0", () => {
  log("bridge v" + BRIDGE_VERSION + " listening on", PORT);
  dial();
});

process.on("uncaughtException", (err) => log("UNCAUGHT", err?.stack || err?.message));
process.on("unhandledRejection", (err) => log("UNHANDLED", err?.stack || err?.message || String(err)));
