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

  window.RKA2UIBlocks = {
    block,
    parse,
    setActionHandler(fn) { onAction = typeof fn === "function" ? fn : () => {}; },
  };
})();
