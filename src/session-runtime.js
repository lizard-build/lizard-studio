"use strict";

// Native ports belong to the worker, never to a disposable panel page.
// Each window keeps its own host and browser-tool state.
globalThis.createStudioSessions = function ({ chrome, createBrowser, activity, prefsStore, resultStatus = () => {} }) {
  const runtimes = new Map();
  const deferredReplays = new WeakMap();
  const workerId = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
  let historyReadCount = 0;
  let diagnosticWrites = Promise.resolve();
  let keepAliveTimer = null;
  const KEEP_ALIVE_MS = 20000;
  function diagnose(r, event, error) {
    // Keep only transport metadata, never prompts, tool output or credentials.
    const entry = { at: Date.now(), workerId, event, windowId: r?.windowId,
      panels: r?.panels.size, sessions: r?.sessions.size,
      busy: r ? [...r.sessions.values()].filter(busy).length : 0,
      browserCalls: r?.browserCalls };
    if (error) entry.error = String(error).slice(0, 300);
    diagnosticWrites = diagnosticWrites.then(() => new Promise((resolve) => {
      chrome.storage.local.get(["studioSessionDiagnostics"], (data) => {
        void chrome.runtime.lastError;
        const previous = Array.isArray(data?.studioSessionDiagnostics) ? data.studioSessionDiagnostics : [];
        chrome.storage.local.set({ studioSessionDiagnostics: [...previous.slice(-49), entry] }, () => {
          void chrome.runtime.lastError;
          resolve();
        });
      });
    })).catch(() => {});
  }
  const panels = () => [...runtimes.values()].flatMap((r) => [...r.panels]);
  const ownerOf = (id) => [...runtimes.values()].find((r) => r.sessions.has(id));
  const stateFor = (s, panel) => ({ id: s.id, agent: s.agent, spec: s.spec, sessionId: s.sessionId,
    replayDeferred: !!deferredReplays.get(panel)?.has(s.id), waiting: s.permissions.size > 0,
    observer: s.controller !== panel, started: s.started, running: s.running, turnStartedAt: s.turnStartedAt, failed: s.failed,
    submitted: s.submitted, queue: s.queue.map((entry) => entry.ui), turnIds: [...s.turnIds],
    fromDaemon: !!s.fromDaemon });
  function startTurn(s, startedAt = Date.now()) {
    if (!s.running) s.turnStartedAt = startedAt;
    s.running = true;
  }
  function roles(s) {
    for (const panel of panels()) send(panel, { type: "sessionRole", id: s.id, observer: s.controller !== panel });
  }

  const send = (port, message) => { try { port.postMessage(message); } catch (_) {} };
  // The worker sends queued prompts only for Codex. A Claude queue is kept here
  // so every view shows it, but the view that controls the chat sends it.
  const drains = (s) => s.agent === "codex";
  const waiting = (s) => drains(s) && s.queue.length > 0 && !s.queue[0]?.held;
  const busy = (s) => s.running || s.permissions.size > 0 || drains(s) && s.queue.length > 0 || s.pendingPrompts.size > 0;
  const count = (r) => [...r.sessions.values()].filter((s) => (s.running || s.pendingPrompts.size > 0 || waiting(s)) && !s.permissions.size && !s.failed).length;
  const activeWork = () => [...runtimes.values()].some(r => r.browserCalls || [...r.sessions.values()].some(
    s => s.running || s.permissions.size || s.pendingPrompts.size || waiting(s)));
  const hasWork = () => [...runtimes.values()].some(r => r.pendingSelfUpdate || r.browserCalls || [...r.sessions.values()].some(busy));
  function flushSelfUpdates() {
    if (activeWork()) return;
    for (const r of runtimes.values()) {
      if (!r.pendingSelfUpdate) continue;
      const message = r.pendingSelfUpdate;
      r.pendingSelfUpdate = null;
      send(r.native, message);
    }
  }
  function keepAlive() {
    if (!hasWork()) return;
    // Page timers can be throttled when a tab is hidden. An extension API call
    // from the worker resets Chrome's idle timer even during a silent model wait.
    try {
      chrome.runtime.getPlatformInfo(() => {
        const error = chrome.runtime.lastError?.message;
        if (error) diagnose(null, "keepalive-error", error);
      });
    } catch (error) { diagnose(null, "keepalive-error", error.message); }
  }
  function update() {
    flushSelfUpdates();
    if (hasWork()) {
      if (keepAliveTimer === null) {
        keepAlive();
        keepAliveTimer = setInterval(keepAlive, KEEP_ALIVE_MS);
      }
    } else if (keepAliveTimer !== null) {
      clearInterval(keepAliveTimer);
      keepAliveTimer = null;
    }
    activity([...runtimes.values()].reduce((n, r) => n + count(r), 0));
  }
  diagnose(null, "worker-start");
  // The host's past chats (cloudSessions, from a host that says `shared`) that this app has no
  // record of, such as the ones made in another app on the same host: added to the history once
  // each, so one the user removes stays removed. A chat already listed moves up when used elsewhere.
  const SEEN_KEY = "studioCloudSessionsSeen";
  function addCloudSessions(list) {
    if (!prefsStore || !Array.isArray(list)) return;
    chrome.storage.local.get([SEEN_KEY], (data) => {
      const seen = new Set(Array.isArray(data?.[SEEN_KEY]) ? data[SEEN_KEY] : []);
      prefsStore.update((prefs) => {
        const history = [...(prefs.history || [])];
        const known = new Set([...(prefs.tabs || []), ...history].map((t) => t.sessionId).filter(Boolean));
        for (const s of list) {
          if (!s || typeof s.sessionId !== "string" || !s.sessionId) continue;
          const i = history.findIndex((h) => h.sessionId === s.sessionId);
          if (i >= 0) { if ((s.updatedAt || 0) > (history[i].ts || 0)) history[i] = { ...history[i], ts: s.updatedAt }; continue; }
          if (known.has(s.sessionId) || seen.has(s.sessionId)) continue;
          history.push({ id: "cloud-" + s.sessionId, title: String(s.title || ""), where: "cloud", cwd: s.cwd || null,
            harness: s.agent === "codex" ? "codex" : "claude", sessionId: s.sessionId, ts: s.updatedAt || Date.now() });
        }
        return { ...prefs, history };
      }).then(() => {
        for (const s of list) if (typeof s?.sessionId === "string" && s.sessionId) seen.add(s.sessionId);
        chrome.storage.local.set({ [SEEN_KEY]: [...seen].slice(-3000) });
      }).catch((error) => console.error("[Studio] Cloud chats", error));
    });
  }
  function remember(r) {
    // Hosts save transcripts. Persist the thread id as soon as it arrives, even
    // when the panel closed before the first reply. Do not rewrite UI drafts.
    if (prefsStore) return prefsStore.update((prefs) => {
      const tabs = [...(prefs.tabs || [])];
      for (const s of r.sessions.values()) {
        if (!s.sessionId || !s.submitted) continue;
        const index = tabs.findIndex((t) => t.id === s.id);
        if (index >= 0) tabs[index] = { ...tabs[index], sessionId: s.sessionId, queue: s.queue.map((entry) => entry.ui) };
      }
      return { ...prefs, tabs };
    }).catch((error) => console.error("[Studio] Save session", error));
    r.saving = r.saving.then(() => globalThis.StudioCloud?.ready).then(() => new Promise((resolve) => {
      const storeKey = globalThis.StudioCloud?.storeKey() || "rkChatV2";
      chrome.storage.local.get([storeKey], (data) => {
        const prefs = data?.[storeKey] || {};
        const tabs = [...(prefs.tabs || [])];
        for (const s of r.sessions.values()) {
          if (!s.sessionId || !s.submitted) continue;
          const index = tabs.findIndex((t) => t.id === s.id);
          const patch = { sessionId: s.sessionId, queue: s.queue.map((entry) => entry.ui) };
          if (index >= 0) tabs[index] = { ...tabs[index], ...patch };
          else tabs.push({ id: s.id, harness: s.agent, where: s.where || "local", cwd: s.spec.cwd, model: s.spec.model, mode: s.spec.permissionMode, ...patch });
        }
        chrome.storage.local.set({ [storeKey]: { ...prefs, tabs } }, () => { void chrome.runtime.lastError; resolve(); });
      });
    })).catch((error) => console.error("[Studio] Save session", error));
    return r.saving;
  }
  function releaseIfIdle(r) {
    clearTimeout(r.idleTimer);
    if (panels().length || [...r.sessions.values()].some(busy) || r.browserCalls) return;
    // Let trailing usage/error messages and an immediate reopen settle first.
    r.idleTimer = setTimeout(async () => {
      await remember(r);
      if (panels().length || [...r.sessions.values()].some(busy) || r.browserCalls) return;
      if (runtimes.get(r.windowId) !== r) return;
      diagnose(r, "idle-release");
      runtimes.delete(r.windowId);
      r.browser.detachAllCdp();
      r.native.disconnect();
      update();
    }, 1000);
  }
  function getSession(r, msg) {
    if (!msg.id) return null;
    let s = r.sessions.get(msg.id);
    if (!s) {
      if (!["start", "restartSession", "prompt"].includes(msg.type) &&
          !(msg.type === "backgroundQueue" && msg.entries?.length)) return null;
      s = { id: msg.id, agent: msg.agent || "claude", where: msg.where || "local", spec: {}, running: false, turnStartedAt: 0, started: false,
        submitted: false, failed: false, queue: [], sessionId: null, journal: [], pendingPrompts: new Map(), historyRequests: [], turnIds: new Set(), permissions: new Map() };
      r.sessions.set(msg.id, s);
    }
    return s;
  }
  function drain(r, s) {
    if (s.controller || s.running || s.pendingPrompts.size || s.permissions.size || s.failed || !waiting(s)) return;
    const entry = s.queue.shift();
    forward(r, entry.message);
  }
  function sendDeferredState(panel, s) {
    send(panel, { type: "backgroundSessionState", id: s.id, running: s.running,
      started: s.started, failed: s.failed, waiting: s.permissions.size > 0,
      turnStartedAt: s.turnStartedAt, submitted: s.submitted, sessionId: s.sessionId });
  }
  function receive(r, msg) {
    if (!msg || typeof msg !== "object") return;
    if (runtimes.get(r.windowId) !== r) return;
    if (msg.type === "daemonSnapshot") {
      // The cloud's bridge may connect after this computer's helper restored (cloud.js): its
      // chats join late and reach the panels with cloudRestoreDone.
      if (r.restored && msg.where !== "cloud") return;
      if (msg.where !== "cloud") r.fromDaemon = true;
      for (const state of msg.sessions || []) {
        if (!state?.id || r.sessions.has(state.id)) continue;
        const s = getSession(r, { type: "start", id: state.id, agent: state.agent, where: msg.where });
        s.spec = state.spec || {};
        s.fromDaemon = true;
        s.started = !!state.started;
        s.running = !!state.running;
        s.failed = !!state.failed;
        s.submitted = !!state.submitted;
        s.sessionId = state.sessionId || null;
        s.turnIds = new Set(state.turnIds || []);
        if (s.running) s.turnStartedAt = state.turnStartedAt || Date.now();
      }
      update();
      return;
    }
    if (msg.type === "daemonRestoreDone") {
      if (r.restored) return;
      r.restored = true;
      clearTimeout(r.restoreTimer);
      for (const [panel, options] of r.waitingPanels) restorePanel(panel, r, options);
      r.waitingPanels.clear();
      for (const [message, origin] of r.pendingMessages.splice(0)) {
        const existing = r.sessions.get(message.id);
        if (message.type === "start" && r.fromDaemon && existing?.started) {
          send(origin, { type: "sharedSession", session: stateFor(existing, origin) });
          continue;
        }
        forward(r, message, origin);
      }
      return;
    }
    if (msg.type === "hostPlaces") {
      // Which hosts serve this window (cloud.js); panels need it before any restore.
      r.hostPlaces = msg;
      for (const panel of r.panels) send(panel, msg);
      for (const [panel] of r.waitingPanels) send(panel, msg);
      return;
    }
    if (msg.type === "cloudRestoreDone") {
      // The cloud's chats as the bridge restored them, for panels already open. Not a chat a
      // panel started while the cloud woke: the panel already shows it, and a restore would
      // swap its view for an empty one (the first message gone, no session yet to reload).
      if (!r.restored) return;
      const cloudSessions = [...r.sessions.values()].filter((s) => s.where === "cloud" && !s.startedByPanel);
      if (!cloudSessions.length) return;
      for (const panel of panels()) {
        for (const s of cloudSessions) if (!s.controller) { s.controller = panel; }
        send(panel, { type: "backgroundRestoreStart", partial: true, sessions: cloudSessions.map((s) => stateFor(s, panel)) });
        for (const s of cloudSessions) replaySession(panel, s);
        send(panel, { type: "backgroundRestoreEnd" });
      }
      update();
      return;
    }
    if (msg.type === "cloudHello") {
      // Chats whose turn ended while this browser was away get the unread mark.
      for (const id of globalThis.StudioCloud?.finishedWhileAway(msg) || []) resultStatus(id, true);
      if (globalThis.StudioCloud?.syncsChats?.(msg)) send(r.native, { type: "cloudSessions", reqId: "sync-" + Date.now(), where: "cloud" });
    }
    if (msg.type === "cloudSessions") { addCloudSessions(msg.sessions); return; }
    if (msg.type === "browser" && (msg.where === "cloud" || r.native.cloud && !r.native.composite) && globalThis.StudioCloud && !globalThis.StudioCloud.browserAllowed()) {
      send(r.native, { type: "browserResult", bid: msg.bid, ok: false,
        error: "The user turned off browser access for cloud chats (Lizard Studio Settings → Cloud). Ask them to turn it on, or work without the browser." });
      return;
    }
    if (msg.type === "browser") {
      ++r.browserCalls;
      update();
      r.browser.handleBrowserOp(msg, (reply) => send(r.native, reply)).finally(() => {
        --r.browserCalls; update(); releaseIfIdle(r);
      });
      return;
    }
    if (msg.type === "transcript" && r.historyReads.has(msg.requestId)) {
      const origin = r.historyReads.get(msg.requestId);
      if (msg.done) r.historyReads.delete(msg.requestId);
      const s = r.sessions.get(msg.id);
      send(origin, s && origin !== s.controller ? { type: "sharedEvent", message: msg } : msg);
      return;
    }
    if (msg.type === "backgroundPrompt") {
      // The host's copy of the question that opened the turn, sent only while
      // it replays its journal. Panels get it from this journal on restore.
      const s = r.sessions.get(msg.id);
      if (!r.restored && s?.agent === "codex") s.journal.push(msg);
      return;
    }
    if (["ready", "agentReady", "models", "planUsage"].includes(msg.type)) r.ready.set(msg.type + (msg.agent || ""), msg);
    const s = getSession(r, msg);
    if (s) {
      if (msg.type === "started") { s.started = true; s.spec = { ...s.spec, cwd: msg.cwd || s.spec.cwd }; }
      if (msg.type === "event" && msg.data?.subtype === "init") {
        s.sessionId = msg.data.session_id || s.sessionId;
        s.started = true;
        if (!r.panels.size) remember(r);
      }
      if (msg.turnId) s.turnIds.add(msg.turnId);
      if (msg.turnId || msg.type === "event" && msg.data?.type === "result") {
        for (const request of s.historyRequests.splice(0)) send(r.native, {
          ...request, excludeTurnIds: [...new Set([...(request.excludeTurnIds || []), ...s.turnIds])],
        });
      }
      if (msg.type === "turnStarted") {
        startTurn(s, [...s.pendingPrompts.values()][0]?.startedAt);
        msg = { ...msg, turnStartedAt: s.turnStartedAt };
      }
      if (msg.type === "promptResult") {
        const pending = s.pendingPrompts.get(msg.requestId);
        if (pending) {
          s.pendingPrompts.delete(msg.requestId);
          pending.entry.accepted = !!msg.ok;
          if (msg.ok) {
            if (msg.startedTurn) startTurn(s, pending.startedAt);
            for (const panel of panels()) if (panel !== pending.origin) send(panel, { type: "sharedPrompt", message: pending.entry });
            s.queue = s.queue.filter((q) => q.ui.backgroundId !== pending.queueId || !pending.queueId);
            for (const panel of panels()) if (panel !== pending.origin) send(panel, { type: "sharedQueue", id: s.id, entries: s.queue.map((entry) => entry.ui) });
          } else {
            const queued = s.queue.find((q) => pending.queueId && q.ui.backgroundId === pending.queueId);
            if (queued) { queued.held = true; queued.ui.steerFailed = true; }
          }
        }
      }
      if (msg.type === "permission") s.permissions.set(msg.requestId, msg);
      if (msg.type === "permissionCancel") s.permissions.delete(msg.requestId);
      // Only Codex uses turn ids to separate replay from older history. Keep
      // all event bytes within this turn; never truncate a completed answer.
      if (s.agent === "codex" && ["event", "error", "promptResult"].includes(msg.type)
          && !(msg.type === "event" && msg.data?.subtype === "init")) s.journal.push(msg);
      if (msg.type === "event" && msg.data?.type === "result" || msg.type === "interrupted" || msg.type === "exit") {
        // Before daemonRestoreDone the host is replaying each chat's journal,
        // last answer included. Those answers were seen before; marking them
        // would paint every chat green after each reconnect.
        if (msg.type === "event" && r.restored && !msg.replaying) resultStatus(s.id, true);
        s.running = false;
        s.failed = !!msg.data?.is_error || msg.type === "exit" || msg.type === "interrupted";
        s.permissions.clear();
        if (msg.type === "exit") { s.started = false; s.startedByPanel = false; s.pendingPrompts.clear(); }
        if (!r.panels.size) remember(r);
      }
    }
    if (msg.type === "agentExit") {
      if (msg.agent === "claude") r.ready.delete("ready");
      r.ready.set("agentReady" + msg.agent, { type: "agentReady", agent: msg.agent, ok: false });
      // Only the chats of the host whose agent went (this computer or the cloud).
      for (const item of r.sessions.values()) if (item.agent === msg.agent && (item.where || "local") === (msg.where || "local")) {
        item.running = false; item.started = false; item.startedByPanel = false; item.failed = true; item.permissions.clear(); item.pendingPrompts.clear();
      }
    }
    // A late cloud replays its chats before cloudRestoreDone, which hands them over at once.
    for (const panel of r.restored && !msg.replaying ? (s ? panels() : r.panels) : []) {
      if (s && deferredReplays.get(panel)?.has(s.id)) {
        sendDeferredState(panel, s);
      } else send(panel, s && panel !== s.controller ? { type: "sharedEvent", message: msg } : msg);
    }
    if (s) drain(r, s);
    update(); releaseIfIdle(r);
  }
  function create(windowId) {
    const r = { windowId, panels: new Set(), sessions: new Map(), ready: new Map(), pendingSelfUpdate: null,
      restored: false, fromDaemon: false, waitingPanels: new Map(), pendingMessages: [], restoreTimer: null,
      saving: Promise.resolve(), idleTimer: null, browserCalls: 0, historyReads: new Map() };
    r.browser = createBrowser({ windowId });
    // The Studio host on this computer, or the one in the user's Lizard sandbox (cloud.js).
    r.native = globalThis.StudioCloud ? globalThis.StudioCloud.connectHost() : chrome.runtime.connectNative("com.lizard.code");
    runtimes.set(windowId, r);
    diagnose(r, "native-connected");
    r.native.onMessage.addListener((msg) => receive(r, msg));
    r.native.onDisconnect.addListener(() => {
      const reason = chrome.runtime.lastError?.message || r.native.error || "Native connection closed without an error";
      if (runtimes.get(windowId) !== r) return;
      diagnose(r, "native-disconnected", reason);
      for (const session of r.sessions.values()) for (const panel of panels()) {
        if (!r.panels.has(panel)) send(panel, { type: "sharedEvent", message: { type: "exit", id: session.id, code: 1 } });
      }
      runtimes.delete(windowId); clearTimeout(r.idleTimer); clearTimeout(r.restoreTimer);
      r.browser.detachAllCdp();
      remember(r);
      for (const panel of r.panels) { try { panel.disconnect(); } catch (_) {} }
      update();
    });
    // Older installed hosts do not know the reconnect protocol. They still
    // send ready normally; release the panel after a compatibility wait.
    r.restoreTimer = setTimeout(() => receive(r, { type: "daemonRestoreDone" }), 10000);
    send(r.native, { type: "runtimeAttach", windowId });
    return r;
  }
  function replaySession(port, s) {
    for (const msg of s.agent === "codex" ? s.journal : []) {
      if (msg.type === "backgroundPrompt" && msg.accepted === false) continue;
      send(port, { type: "backgroundReplay", message: msg });
    }
    for (const msg of s.permissions.values()) send(port, { type: "backgroundReplay", message: msg });
  }
  function attach(port, windowId, options = {}) {
    let r;
    try { r = runtimes.get(windowId) || create(windowId); }
    catch (error) { diagnose(null, "native-connect-failed", error.message); port.disconnect(); return null; }
    clearTimeout(r.idleTimer);
    r.panels.add(port);
    if (!r.restored) { r.waitingPanels.set(port, options); return r; }
    restorePanel(port, r, options);
    return r;
  }
  function restorePanel(port, r, options = {}) {
    // An ordered snapshot precedes new live messages on the same port. Replays
    // only paint the UI; no permission, prompt or browser action is repeated.
    const allSessions = [...runtimes.values()].flatMap((item) => [...item.sessions.values()]);
    deferredReplays.set(port, new Set(options.lazyReplay ? allSessions.filter(s => s.id !== options.activeId).map(s => s.id) : []));
    for (const s of allSessions) if (!s.controller && !deferredReplays.get(port).has(s.id)) s.controller = port;
    if (r.hostPlaces) send(port, r.hostPlaces);
    send(port, { type: "backgroundRestoreStart", sessions: allSessions.map((s) => stateFor(s, port)) });
    for (const msg of r.ready.values()) send(port, msg);
    for (const s of allSessions) if (!deferredReplays.get(port).has(s.id)) replaySession(port, s);
    send(port, { type: "backgroundRestoreEnd" });
  }
  function forward(r, msg, origin = null) {
    r = ownerOf(msg.id) || r;
    if (msg.type === "selfUpdate" && activeWork()) {
      r.pendingSelfUpdate = msg;
      if (origin) send(origin, { type: "selfUpdate", deferred: true });
      update();
      return;
    }
    const existing = r.sessions.get(msg.id);
    if (msg.type === "backgroundReplaySession") {
      if (!existing || !origin || !deferredReplays.get(origin)?.delete(msg.id)) return;
      if (!existing.controller) existing.controller = origin;
      // This snapshot lists one chat, not every live session. The panel must
      // not read the other chats' absence as a lost host.
      send(origin, { type: "backgroundRestoreStart", partial: true, sessions: [stateFor(existing, origin)] });
      replaySession(origin, existing);
      send(origin, { type: "backgroundRestoreEnd" });
      return;
    }
    if (msg.type === "start" && existing?.started && origin && existing.controller !== origin) {
      send(origin, { type: "sharedSession", session: stateFor(existing, origin) });
      return;
    }
    if (msg.type === "sessionClaim") {
      if (existing && origin) { existing.controller = origin; roles(existing); }
      return;
    }
    if (msg.type === "permissionResult" && existing && !existing.permissions.has(msg.requestId)) return;
    if (msg.type === "backgroundQueue" && existing?.controller && existing.controller !== origin) return;
    if (["prompt", "restartSession", "close", "stop"].includes(msg.type) || msg.type === "start" && !msg.resume) resultStatus(msg.id, false);
    const s = getSession(r, msg);
    if (s && origin && (!s.controller || ["prompt", "restartSession"].includes(msg.type))) {
      s.controller = origin;
      roles(s);
    }
    if (msg.type === "backgroundQueue" && !s) return;
    if (s) {
      if (msg.type === "backgroundQueue") {
        s.agent = msg.agent || s.agent;
        s.queue = Array.isArray(msg.entries) ? msg.entries : [];
        s.fromDaemon = false;
        for (const panel of panels()) if (panel !== origin) send(panel, { type: "sharedQueue", id: s.id, entries: s.queue.map((entry) => entry.ui) });
        update(); return;
      }
      if (msg.type === "start" || msg.type === "restartSession") {
        s.spec = { ...msg }; s.agent = msg.agent || s.agent; s.where = msg.where || s.where || "local";
        s.started = true; s.running = false; s.turnStartedAt = 0; s.failed = false; s.permissions.clear();
        s.startedByPanel = true;
        s.sessionId = msg.resume || null;
        // A resumed thread already has history, even before another prompt.
        s.submitted = !!msg.resume;
        s.journal = []; s.turnIds.clear();
        for (const panel of panels()) if (panel !== origin) send(panel, { type: "sharedSession", session: stateFor(s, panel) });
      }
      if (msg.type === "prompt") {
        if (!s.running) { s.journal = []; s.turnIds.clear(); }
        s.submitted = true; s.failed = false;
        const entry = { type: "backgroundPrompt", id: s.id, text: msg.text, images: msg.images, questionReplyId: msg.questionReplyId, accepted: !msg.promptRequestId };
        if (msg.promptRequestId) s.pendingPrompts.set(msg.promptRequestId, { entry, queueId: msg.backgroundQueueId, origin, startedAt: Date.now() });
        else startTurn(s);
        if (s.agent === "codex") s.journal.push(entry);
        if (!msg.promptRequestId) for (const panel of panels()) if (panel !== origin) send(panel, { type: "sharedPrompt", message: entry });
      }
      if (msg.type === "permissionResult") {
        s.permissions.delete(msg.requestId);
        for (const panel of panels()) if (panel !== origin) send(panel, { type: "sharedEvent", message: { type: "permissionCancel", id: s.id, requestId: msg.requestId } });
      }
      if (msg.type === "loadTranscript" && s.agent === "codex") {
        // The panel owns the exclusions for its current rendering, not a newer
        // turn that might have started since it restored the snapshot.
        if (msg.backgroundRestore && s.running && !s.turnIds.size) {
          s.historyRequests.push(msg);
          return;
        }
        msg = { ...msg, excludeTurnIds: msg.excludeTurnIds || [] };
      }
      if (msg.type === "close" || msg.type === "stop") r.sessions.delete(msg.id);
    }
    if (msg.type === "loadTranscript" && !msg.paged) {
      // Claude sends a chat's whole history back. Any other view of that chat
      // already shows it and would paint it a second time under the live
      // turn, so tag the read and answer only the view that asked.
      msg = { ...msg, requestId: "history-" + workerId + "-" + ++historyReadCount };
      r.historyReads.set(msg.requestId, origin);
    }
    send(r.native, msg);
    if (s) for (const panel of panels()) if (deferredReplays.get(panel)?.has(s.id)) sendDeferredState(panel, s);
    update(); releaseIfIdle(r);
  }
  function connect(port) {
    if (port.name !== "studio-session") return false;
    // Content scripts can also open runtime ports. Only the extension's panel
    // may read chats or send commands to a native host.
    if (port.sender?.id !== chrome.runtime.id ||
        port.sender?.url?.split(/[?#]/)[0] !== chrome.runtime.getURL("src/panel/panel.html")) {
      port.disconnect(); return true;
    }
    let r = null;
    port.onMessage.addListener((msg) => {
      if (!r) {
        if (msg?.type === "attach" && Number.isInteger(msg.windowId) && msg.windowId >= 0) {
          r = attach(port, msg.windowId, msg);
          if (r && typeof msg.previousDisconnect === "string") diagnose(r, "panel-reconnected", msg.previousDisconnect);
          if (Number.isInteger(msg.contextTabId)) r?.browser.setContextTab?.(msg.contextTabId);
        }
        return;
      }
      if (runtimes.get(r.windowId) === r && r.panels.has(port)) {
        if (!r.restored) r.pendingMessages.push([msg, port]);
        else forward(r, msg, port);
      }
    });
    port.onDisconnect.addListener(() => {
      if (!r) return;
      r.waitingPanels.delete(port);
      r.panels.delete(port);
      diagnose(r, "panel-disconnected", chrome.runtime.lastError?.message);
      for (const runtime of runtimes.values()) {
        for (const s of runtime.sessions.values()) {
          if (s.controller === port) { s.controller = panels().find(p => !deferredReplays.get(p)?.has(s.id)) || null; roles(s); }
          drain(runtime, s);
        }
        releaseIfIdle(runtime);
      }
    });
    return true;
  }
  // Drops every host connection; panels reconnect to the host the current mode names
  // (this computer or the cloud).
  function resetAll() {
    for (const r of [...runtimes.values()]) {
      runtimes.delete(r.windowId);
      clearTimeout(r.idleTimer); clearTimeout(r.restoreTimer);
      r.browser.detachAllCdp();
      remember(r);
      try { r.native.disconnect(); } catch (_) {}
      for (const panel of r.panels) { try { panel.disconnect(); } catch (_) {} }
    }
    update();
  }
  return { connect, resetAll };
};
