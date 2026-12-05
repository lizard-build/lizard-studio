"use strict";
// A2UI in chat replies (https://a2ui.org, protocol v1.0, basic catalog).
//
// An agent may put a block in its reply:
//
//   <a2ui-json>
//   [ {"version":"1.0","createSurface":{...}}, {"version":"1.0","updateComponents":{...}}, ... ]
//   </a2ui-json>
//
// (a JSON array, one message object, or one message per line). render.js hands each block to
// RKA2UI.block(), which draws it with the official renderer (vendor/a2ui.js, loaded on first
// use: it is half a megabyte the panel does not need until a reply has a block). A user action
// (a button, a form) comes back as an `action` envelope; chat.js sends it to the agent as the
// next message (setActionHandler).
//
// Markdown is re-rendered many times while a reply streams and when it finishes, so a block's
// live UI is kept by its text and moved into each new render: what the user typed survives.
//
// Exposes window.RKA2UIBlocks.
(function () {
  const VENDOR = "vendor/a2ui.js";
  const live = new Map(); // block text -> { element, renderer, errors }
  const bySurface = new Map(); // surface id -> its block's entry
  const pendingSent = new Map(); // surface id -> action envelope, for a surface not drawn yet
  let vendor = null;
  let onAction = () => {};

  function loadVendor() {
    if (window.RKA2UI) return Promise.resolve(window.RKA2UI);
    if (vendor) return vendor;
    vendor = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = VENDOR;
      s.onload = () => (window.RKA2UI ? resolve(window.RKA2UI) : reject(new Error("A2UI renderer did not load")));
      s.onerror = () => { vendor = null; reject(new Error("A2UI renderer did not load")); };
      document.head.appendChild(s);
    });
    return vendor;
  }

  // The block's messages: a JSON array, one object, or JSON Lines.
  function parse(text) {
    const t = String(text || "").trim();
    if (!t) return [];
    try {
      const v = JSON.parse(t);
      if (Array.isArray(v)) return v;
      if (v && Array.isArray(v.messages)) return v.messages;
      return [v];
    } catch (_) {
      return t.split(/\n+/).map((line) => line.trim()).filter(Boolean).map((line) => JSON.parse(line));
    }
  }

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  // One block: a live UI when the block is closed, a quiet placeholder while it streams.
  function block(text, complete) {
    if (!complete) {
      const wait = el("div", "a2ui-block a2ui-pending");
      wait.append(el("span", "a2ui-spin"), el("span", null, "Building interface…"));
      return wait;
    }
    const key = String(text || "");
    const kept = live.get(key);
    if (kept) return kept.element;
    const element = el("div", "a2ui-block");
    const body = el("div", "a2ui-body");
    const errors = el("div", "a2ui-errors hidden");
    element.append(body, errors);
    const entry = { element, renderer: null, errors };
    live.set(key, entry);
    let messages;
    try { messages = parse(key); }
    catch (e) {
      showError(entry, "The interface in this reply isn't valid JSON: " + e.message);
      return element;
    }
    body.appendChild(el("div", "a2ui-loading", "Loading interface…"));
    loadVendor().then((A2UI) => {
      body.replaceChildren();
      entry.renderer = A2UI.createRenderer({
        onSurface: (id) => { entry.surfaces = entry.surfaces || new Set(); entry.surfaces.add(id); bySurface.set(id, entry); if (pendingSent.has(id)) { applySent(entry, pendingSent.get(id)); pendingSent.delete(id); } },
        onOutbound: (msg) => {
          if (msg && msg.action) onAction(element, msg);
          else if (msg && msg.error) showError(entry, msg.error.message || "The interface reported an error.");
        },
        onError: (err) => showError(entry, (err && (err.message || err.error?.message)) || "The interface reported an error."),
      });
      body.appendChild(entry.renderer.element);
      try { entry.renderer.process(messages); }
      catch (e) { showError(entry, e.message || String(e)); }
    }, (e) => {
      body.replaceChildren();
      showError(entry, e.message);
    });
    return element;
  }

  // The processor reports one problem through both of its channels: show each message once.
  function showError(entry, message) {
    const text = String(message).slice(0, 400);
    entry.shown = entry.shown || new Set();
    if (entry.shown.has(text)) return;
    entry.shown.add(text);
    entry.errors.classList.remove("hidden");
    entry.errors.appendChild(el("div", "a2ui-error", text));
  }

  // Blocks whose reply left the screen for good are dropped after a while, so the cache does
  // not grow with a long session; one still on the page stays.
  setInterval(() => {
    for (const [key, entry] of live) {
      if (entry.element.isConnected) continue;
      entry.idle = (entry.idle || 0) + 1;
      if (entry.idle > 3) { try { entry.renderer?.dispose(); } catch (_) {} live.delete(key); }
    }
    for (const entry of live.values()) if (entry.element.isConnected) entry.idle = 0;
  }, 60000);

  // ---- what was sent ------------------------------------------------------------------
  // An action the user sent shows on the interface it came from, not as a chat message:
  // "✓ Sent" and "What was sent", which unfolds the values that went (empty ones left out).
  const humanize = (key) => {
    const words = String(key).replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim().toLowerCase();
    return words ? words[0].toUpperCase() + words.slice(1) : String(key);
  };
  function sentRows(value, key, out) {
    if (value == null || value === "" || value === false) return out;
    if (Array.isArray(value)) {
      const items = value.filter((v) => v != null && v !== "" && v !== false);
      if (items.length) out.push([humanize(key), items.map((v) => (typeof v === "object" ? JSON.stringify(v) : String(v))).join(", ")]);
      return out;
    }
    if (typeof value === "object") {
      for (const [k, v] of Object.entries(value)) sentRows(v, k, out);
      return out;
    }
    out.push([humanize(key), value === true ? "Yes" : String(value)]);
    return out;
  }
  const CHECK = '<svg width="12" height="12" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true"><path d="M229.66,77.66l-128,128a8,8,0,0,1-11.32,0l-56-56a8,8,0,0,1,11.32-11.32L96,188.69,218.34,66.34a8,8,0,0,1,11.32,11.32Z"/></svg>';
  const CARET = '<svg class="a2ui-sent-caret" width="10" height="10" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true"><path d="M181.66,133.66l-80,80a8,8,0,0,1-11.32-11.32L164.69,128,90.34,53.66a8,8,0,0,1,11.32-11.32l80,80A8,8,0,0,1,181.66,133.66Z"/></svg>';
  function applySent(entry, envelope) {
    const rows = sentRows(envelope?.action?.context || {}, "", []);
    let foot = entry.element.querySelector(".a2ui-sent");
    if (!foot) {
      foot = el("div", "a2ui-sent");
      entry.element.insertBefore(foot, entry.errors);
    }
    foot.replaceChildren();
    const mark = el("span", "a2ui-sent-mark");
    mark.innerHTML = CHECK;
    mark.appendChild(document.createTextNode("Sent"));
    foot.appendChild(mark);
    if (!rows.length) return;
    const list = el("dl", "a2ui-sent-kv");
    list.hidden = true;
    for (const [k, v] of rows) list.append(el("dt", null, k), el("dd", null, v));
    const toggle = el("button", "a2ui-sent-toggle");
    toggle.type = "button";
    toggle.setAttribute("aria-expanded", "false");
    toggle.append(document.createTextNode("What was sent"));
    toggle.insertAdjacentHTML("beforeend", CARET);
    toggle.addEventListener("click", () => {
      list.hidden = !list.hidden;
      toggle.setAttribute("aria-expanded", String(!list.hidden));
      foot.classList.toggle("open", !list.hidden);
    });
    foot.append(toggle, list);
  }
  // From the live click (the block's element) or from history (the surface id alone).
  function markSent(envelope, element) {
    const id = envelope?.action?.surfaceId;
    let entry = element ? [...live.values()].find((e) => e.element === element) : null;
    if (!entry && id) entry = bySurface.get(id);
    if (entry) applySent(entry, envelope);
    else if (id) pendingSent.set(id, envelope);
  }
  // The message an action goes to the agent as, and back (history replays it).
  const ACTION_RE = /^A2UI action `([^`]*)` from surface `([^`]*)`:\n```json\n([\s\S]*)\n```\s*$/;
  function actionText(envelope) {
    const a = envelope.action || {};
    return "A2UI action `" + (a.name || "action") + "` from surface `" + (a.surfaceId || "?") + "`:\n```json\n" + JSON.stringify(envelope, null, 2) + "\n```";
  }
  function parseAction(text) {
    const m = ACTION_RE.exec(String(text || "").trim());
    if (!m) return null;
    try { return JSON.parse(m[3]); } catch (_) { return null; }
  }

  window.RKA2UIBlocks = {
    markSent,
    actionText,
    parseAction,
    block,
    parse,
    setActionHandler(fn) { onAction = typeof fn === "function" ? fn : () => {}; },
  };
})();
