import Foundation
import StudioCore

/// The JavaScript behind ChromeController: one JXA program that osascript runs, and the page
/// scripts that program hands to Chrome's `execute`. Every script answers with a JSON string.
/// Keep these sources plain ASCII; arguments go in as ASCII-only JSON (see `asciiJSON`).
enum ChromeScripts {
    struct EvalScripts {
        /// Runs the expression as code inside a function, so page CSP (no 'unsafe-eval') can't block it.
        let direct: String
        /// Fallback for statements (`let x = 1; x`), which don't parse as an expression.
        let viaEval: String
        /// Reads a settled promise result from `window.__lizardEval`.
        let poll: String
        /// Forgets a result nobody will read any more.
        let cancel: String
    }

    /// JSON with every non-ASCII UTF-16 unit written as \uXXXX. osascript may not read its
    /// script as UTF-8, and JSON stays valid JavaScript this way (U+2028 included).
    static func asciiJSON(_ value: JSONValue) -> String {
        let text = value.jsonText()
        let hex = Array("0123456789abcdef".utf8)
        var bytes: [UInt8] = []
        bytes.reserveCapacity(text.utf8.count)
        for unit in text.utf16 {
            if unit < 0x80 {
                bytes.append(UInt8(unit))
            } else {
                bytes.append(contentsOf: [0x5C, 0x75, hex[Int(unit >> 12)], hex[Int((unit >> 8) & 0xF)],
                                          hex[Int((unit >> 4) & 0xF)], hex[Int(unit & 0xF)]])
            }
        }
        return String(decoding: bytes, as: UTF8.self)
    }

    /// A page script: `body` runs with its arguments in `A` and the shared helpers in scope, and
    /// returns `{ok: true, data}` or `{ok: false, error}`. Exceptions become `{ok: false, error}`.
    static func page(_ body: String, args: JSONValue) -> String {
        "JSON.stringify((function () {\nvar A = " + asciiJSON(args) + ";\n" + pageHelpers
            + "\ntry {\n" + body + "\n} catch (e) {\nreturn { ok: false, error: String((e && e.message) || e) };\n}\n})())"
    }

    /// Scripts for `eval`. JXA's `execute` doesn't await promises, so a promise result is parked in
    /// `window.__lizardEval[key]` and polled. Helper names start with __lz so the expression's free
    /// variables still reach page globals.
    static func eval(_ expression: String, key: String) -> EvalScripts {
        var code = expression.trimmingCharacters(in: .whitespacesAndNewlines)
        while code.hasSuffix(";") {
            code = String(code.dropLast()).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        let k = asciiJSON(.string(key))
        let head = "JSON.stringify((function () {\nvar __lzK = " + k + ";\n" + evalSupport + "\nvar __lzV;\ntry {\n"
        let tail = "\n} catch (e) {\nreturn { done: true, data: { error: __lzMsg(e) } };\n}\nreturn __lzSettle(__lzV);\n})())"
        return EvalScripts(
            direct: head + "__lzV = (function () { return (\n" + code + "\n); }).call(window);" + tail,
            viaEval: head + "__lzV = (0, eval)(" + asciiJSON(.string(expression)) + ");" + tail,
            poll: "JSON.stringify((function () {\nvar S = window.__lizardEval, K = " + k + ";\n"
                + "if (!S || !S[K]) return { gone: true };\nif (S[K].pending) return { waiting: true };\n"
                + "var r = S[K];\ndelete S[K];\nreturn { done: true, data: r };\n})())",
            cancel: "(function () { var S = window.__lizardEval; if (S) delete S[" + k + "]; return \"\"; })()"
        )
    }

    static let selection = #"JSON.stringify({ ok: true, data: { selection: String(window.getSelection ? window.getSelection() : "").trim().slice(0, 4000) } })"#

    static let viewport = #"JSON.stringify({ ok: true, data: { w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio } })"#

    // MARK: - JXA program

    /// Swift prepends `var P = {...};` with `op`, `app` and the op's arguments.
    static let jxa = #"""
function run() {
  var out;
  try {
    out = main(P);
  } catch (e) {
    out = { ok: false, jxa: true, error: String((e && e.message) || e), errorNumber: (e && e.errorNumber) || 0 };
  }
  return asciiJSON(out);
}

// osascript's output encoding is not guaranteed, so answer in plain ASCII.
function asciiJSON(value) {
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, function (c) {
    return "\\u" + ("000" + c.charCodeAt(0).toString(16)).slice(-4);
  });
}

function main(P) {
  var app = Application(P.app);
  // Only tab_open may start the browser: Swift launches it, then waits here for it to come up.
  if (!app.running() && P.op === "open" && P.waitMs) {
    var until = Date.now() + P.waitMs;
    while (!app.running() && Date.now() < until) delay(0.2);
  }
  if (!app.running()) return { ok: false, code: "not_running" };
  if (P.op === "tabs") return listTabs(app);
  if (P.op === "open") return openTab(app, P);
  var t = resolveTab(app, P);
  if (!t.ok) return t;
  var r = OPS[P.op](app, t, P);
  r.tabId = t.id;
  return r;
}

function listTabs(app) {
  var wins = app.windows(), tabs = [], activeTabId = null;
  for (var i = 0; i < wins.length; i++) {
    var w = wins[i];
    try {
      var wid = w.id(), ids = w.tabs.id(), titles = w.tabs.title(), urls = w.tabs.url();
      var active = w.activeTabIndex() - 1;
      for (var k = 0; k < ids.length; k++) {
        tabs.push({ tabId: ids[k], windowId: wid, title: titles[k] || "", url: urls[k] || "",
          active: k === active, pinned: false, audible: false });
      }
      if (i === 0 && active >= 0 && active < ids.length) activeTabId = ids[active];
    } catch (e) {
      // The window closed while we read it.
    }
  }
  return { ok: true, data: { activeTabId: activeTabId, tabs: tabs } };
}

function openTab(app, P) {
  var wins = app.windows();
  // A browser that just started may still be opening or restoring its windows.
  var until = Date.now() + (P.waitMs || 0);
  while (!wins.length && Date.now() < until) { delay(0.2); wins = app.windows(); }
  var w, id;
  if (!wins.length) {
    app.Window().make();
    w = app.windows()[0];
    if (!w) return { ok: false, error: "Could not open a " + P.app + " window." };
    var first = w.activeTab();
    first.url = P.url;
    id = first.id();
  } else {
    w = wins[0];
    var previous = w.activeTabIndex(), before = w.tabs.id();
    w.tabs.push(app.Tab({ url: P.url }));
    var after = w.tabs.id(), index = -1;
    for (var k = after.length - 1; k >= 0; k--) {
      if (before.indexOf(after[k]) < 0) { index = k; break; }
    }
    if (index < 0) return { ok: false, error: P.app + " did not open the tab." };
    id = after[index];
    // A new tab becomes active; put the user's tab back unless asked not to.
    if (P.active) { if (w.activeTabIndex() !== index + 1) w.activeTabIndex = index + 1; }
    else if (w.activeTabIndex() !== previous) w.activeTabIndex = previous;
  }
  return { ok: true, data: { tabId: id, windowId: w.id(), url: P.url } };
}

// An explicit tabId must exist; otherwise the chat's pinned tab, else the front window's active tab.
function resolveTab(app, P) {
  if (P.tabId != null) return findTab(app, P.tabId) || { ok: false, code: "no_tab" };
  if (P.pinnedTabId != null) {
    var pinned = findTab(app, P.pinnedTabId);
    if (pinned) return pinned;
  }
  var wins = app.windows();
  if (!wins.length) return { ok: false, code: "no_active_tab" };
  var w = wins[0], ids = w.tabs.id(), i = w.activeTabIndex() - 1;
  if (i < 0 || i >= ids.length) return { ok: false, code: "no_active_tab" };
  return { ok: true, win: w, id: ids[i], tab: w.tabs.byId(ids[i]) };
}

function findTab(app, id) {
  var wins = app.windows();
  for (var i = 0; i < wins.length; i++) {
    var ids;
    try { ids = wins[i].tabs.id(); } catch (e) { continue; }
    if (ids.indexOf(id) >= 0) return { ok: true, win: wins[i], id: id, tab: wins[i].tabs.byId(id) };
  }
  return null;
}

// Makes the tab its window's active tab; true when that changed anything.
function selectTab(t) {
  var i = t.win.tabs.id().indexOf(t.id) + 1;
  if (i < 1 || t.win.activeTabIndex() === i) return false;
  t.win.activeTabIndex = i;
  return true;
}

// Runs a page script. null when the page gave no string back: the script did not parse, or the
// page is gone, crashed or closed to scripts.
function page(tab, js) {
  var raw = tab.execute({ javascript: js });
  if (typeof raw !== "string") return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}

function loading(tab) {
  try { return tab.loading(); } catch (e) { if (e.errorNumber === -1728) throw e; return true; }
}

// Waits for a navigation to start (it can lag a moment behind setting the URL), then to finish.
function waitLoad(tab, ms) {
  var start = Date.now();
  while (Date.now() - start < 600 && !loading(tab)) delay(0.05);
  while (Date.now() - start < ms) {
    if (!loading(tab)) return true;
    delay(0.1);
  }
  return false;
}

function rect(b) {
  if (Array.isArray(b)) return { x: b[0], y: b[1], width: b[2] - b[0], height: b[3] - b[1] };
  return { x: b.x, y: b.y, width: b.width, height: b.height };
}

var OPS = {
  page: function (app, t, P) {
    return page(t.tab, P.js) || { ok: false, code: "no_answer" };
  },
  // url and title come from Chrome itself, so info works even with page JavaScript turned off.
  info: function (app, t, P) {
    var selection = "";
    try {
      var r = page(t.tab, P.js);
      if (r && r.ok) selection = r.data.selection || "";
    } catch (e) {}
    return { ok: true, data: { url: t.tab.url() || "", title: t.tab.title() || "", selection: selection } };
  },
  eval: function (app, t, P) {
    var r = page(t.tab, P.js) || page(t.tab, P.jsEval);
    if (!r) return { ok: false, code: "no_answer" };
    if (r.done) return { ok: true, data: r.data };
    var until = Date.now() + P.waitMs;
    while (Date.now() < until) {
      delay(0.1);
      var p = null;
      try { p = page(t.tab, P.poll); } catch (e) { if (e.errorNumber === -1728) throw e; }
      if (p && p.gone) return { ok: false, code: "context_destroyed" };
      if (p && p.done) return { ok: true, data: p.data };
    }
    try { t.tab.execute({ javascript: P.cancel }); } catch (e) {}
    return { ok: false, code: "eval_timeout" };
  },
  navigate: function (app, t, P) {
    t.tab.url = P.url;
    waitLoad(t.tab, P.waitMs);
    return { ok: true, data: { url: t.tab.url() || P.url, title: t.tab.title() || "" } };
  },
  reload: function (app, t, P) {
    if (P.hard) t.tab.execute({ javascript: "location.reload(); 0" });
    else t.tab.reload();
    waitLoad(t.tab, P.waitMs);
    return { ok: true, data: { url: t.tab.url() || "", title: t.tab.title() || "" } };
  },
  activate: function (app, t) {
    try { if (t.win.minimized()) t.win.minimized = false; } catch (e) {}
    selectTab(t);
    t.win.index = 1;
    app.activate();
    return { ok: true, data: { activated: true, tabId: t.id, title: t.tab.title() || "", url: t.tab.url() || "" } };
  },
  close: function (app, t) {
    t.tab.close();
    return { ok: true, data: { closed: true, tabId: t.id } };
  },
  // Screenshot step one: show the tab in its window and report where that window is.
  shot: function (app, t) {
    var minimized = false;
    try { minimized = t.win.minimized(); } catch (e) {}
    if (minimized) return { ok: false, code: "minimized" };
    var changed = selectTab(t), bundleId = "";
    try { bundleId = app.id(); } catch (e) {}
    return { ok: true, data: { bounds: rect(t.win.bounds()), changed: changed, title: t.tab.title() || "", bundleId: bundleId } };
  }
};
"""#

    // MARK: - Page scripts

    private static let pageHelpers = #"""
var ATTR = "data-lizard-ref";
var FOCUSABLE = "a[href],area[href],button,input,select,textarea,summary,iframe,[tabindex],[contenteditable]:not([contenteditable=false])";
var TEXT_TYPES = { text: 1, search: 1, email: 1, url: 1, tel: 1, password: 1, number: 1, date: 1, "datetime-local": 1, month: 1, week: 1, time: 1 };

function clean(s) { return String(s == null ? "" : s).replace(/\s+/g, " ").trim(); }
function clip(s, n) { s = clean(s); return s.length > n ? s.slice(0, n - 1) + "\u2026" : s; }
function textOf(node) { return node ? String(node.innerText !== undefined ? node.innerText : node.textContent || "") : ""; }

// Open shadow roots, so refs, selectors and snapshots reach into web components.
function shadowRoots() {
  var out = [], queue = [document];
  while (queue.length) {
    var all = queue.shift().querySelectorAll("*");
    for (var i = 0; i < all.length; i++) {
      if (all[i].shadowRoot) { out.push(all[i].shadowRoot); queue.push(all[i].shadowRoot); }
    }
  }
  return out;
}
function qsDeep(selector) {
  var el = document.querySelector(selector);
  if (el) return el;
  var roots = shadowRoots();
  for (var i = 0; i < roots.length && !el; i++) el = roots[i].querySelector(selector);
  return el;
}
function deepActive() {
  var el = document.activeElement;
  while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
  return el && el !== document.body && el !== document.documentElement ? el : null;
}
function deepPoint(x, y) {
  var el = document.elementFromPoint(x, y);
  while (el && el.shadowRoot) {
    var inner = el.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === el) break;
    el = inner;
  }
  return el;
}
// The element named by A.ref, A.selector or A.x/A.y; null when none was given.
function target() {
  var el;
  if (A.ref) {
    el = qsDeep("[" + ATTR + "=\"" + A.ref + "\"]");
    if (!el) throw new Error("No element for ref @" + A.ref + " \u2014 take a new browser_snapshot.");
    return el;
  }
  if (A.selector) {
    el = qsDeep(A.selector);
    if (!el) throw new Error("No element matches " + A.selector);
    return el;
  }
  if (typeof A.x === "number" && typeof A.y === "number") {
    el = deepPoint(A.x, A.y);
    if (!el) throw new Error("No element at x " + A.x + ", y " + A.y + " (viewport CSS pixels).");
    return el;
  }
  return null;
}

function isTextField(el) {
  if (!el || !el.tagName) return false;
  if (el.tagName === "TEXTAREA") return true;
  if (el.tagName === "INPUT") return !!TEXT_TYPES[(el.type || "text").toLowerCase()];
  return !!el.isContentEditable;
}
function fieldValue(el) { return el.isContentEditable ? el.innerText : el.value; }
// The prototype's setter, not el.value: React and friends track the instance property and would
// otherwise miss the change.
function setNativeValue(el, value) {
  var proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype
    : el.tagName === "SELECT" ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  var desc = Object.getOwnPropertyDescriptor(proto, "value");
  if (desc && desc.set) desc.set.call(el, value); else el.value = value;
}
function fire(el, type) { el.dispatchEvent(new Event(type, { bubbles: true })); }
function fireInput(el, data, inputType) {
  var ev;
  try { ev = new InputEvent("input", { bubbles: true, composed: true, data: data, inputType: inputType || "insertText" }); }
  catch (e) { ev = new Event("input", { bubbles: true, composed: true }); }
  el.dispatchEvent(ev);
}
function caretToEnd(el) {
  try {
    if (el.isContentEditable) {
      var range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      var sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    } else if (typeof el.setSelectionRange === "function" && typeof el.value === "string") {
      el.setSelectionRange(el.value.length, el.value.length);
    }
  } catch (e) {}
}
// Inserts at the caret. execCommand behaves like real typing (undo stack, beforeinput, editors),
// so it goes first, but only when the caret is in this element.
function insertText(el, text) {
  if (!text) return;
  var active = deepActive(), before = fieldValue(el), ok = false;
  if (active && (active === el || active.contains(el) || el.contains(active))) {
    try { ok = document.execCommand("insertText", false, text); } catch (e) {}
    if (ok && fieldValue(el) !== before) return;
  }
  if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
    var v = String(el.value), start = null, end = null;
    try { start = el.selectionStart; end = el.selectionEnd; } catch (e) {}
    if (start == null || end == null) { start = v.length; end = v.length; }
    setNativeValue(el, v.slice(0, start) + text + v.slice(end));
    try { el.setSelectionRange(start + text.length, start + text.length); } catch (e) {}
    fireInput(el, text, "insertText");
    return;
  }
  if (el.isContentEditable) {
    var sel = window.getSelection(), node = document.createTextNode(text);
    if (sel && sel.rangeCount && el.contains(sel.anchorNode)) {
      var range = sel.getRangeAt(0);
      range.deleteContents();
      range.insertNode(node);
      range.setStartAfter(node);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
    } else {
      el.appendChild(node);
    }
    fireInput(el, text, "insertText");
    return;
  }
  if (!ok) throw new Error("Can't type into this element: it is not a text field. Target an input, textarea or contenteditable element.");
}
function keyEvent(el, type, k, mods) {
  var code = type === "keypress" ? k.charCode : k.keyCode;
  var init = { key: k.key, code: k.code, keyCode: code, which: code, charCode: type === "keypress" ? k.charCode : 0,
    bubbles: true, cancelable: true, composed: true, view: window,
    altKey: !!mods.alt, ctrlKey: !!mods.ctrl, metaKey: !!mods.meta, shiftKey: !!mods.shift };
  var ev = new KeyboardEvent(type, init);
  if (ev.keyCode !== code) {
    // Older engines ignore the legacy codes in the init dictionary; many pages still read them.
    try {
      Object.defineProperty(ev, "keyCode", { get: function () { return code; } });
      Object.defineProperty(ev, "which", { get: function () { return code; } });
      Object.defineProperty(ev, "charCode", { get: function () { return init.charCode; } });
    } catch (e) {}
  }
  return el.dispatchEvent(ev);
}
// What Enter in a form field does: click the default button, or submit when there is none.
function implicitSubmit(form) {
  var els = form.elements;
  for (var i = 0; i < els.length; i++) {
    var e = els[i], t = (e.type || "").toLowerCase();
    if ((e.tagName === "BUTTON" && t === "submit") || (e.tagName === "INPUT" && (t === "submit" || t === "image"))) {
      if (!e.disabled) e.click();
      return;
    }
  }
  if (typeof form.requestSubmit === "function") form.requestSubmit(); else form.submit();
}
"""#

    static let dom = #"""
var root = null;
if (A.selector) {
  root = qsDeep(A.selector);
  if (!root) throw new Error("No element matches " + A.selector);
}
var out = { url: location.href, title: document.title || "", format: A.format };
if (A.format === "html") {
  var html = (root || document.documentElement).outerHTML || "";
  out.content = html.slice(0, 60000);
  out.truncated = html.length > 60000;
} else {
  var text = textOf(root || document.body || document.documentElement)
    .replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  out.content = text.slice(0, 14000);
  out.truncated = text.length > 14000;
}
return { ok: true, data: out };
"""#

    /// Walks the rendered DOM (and open shadow roots) instead of the accessibility tree, which
    /// AppleScript can't reach. Refs live in the page as data-lizard-ref, so a navigation clears them.
    static let snapshot = #"""
var interactiveOnly = A.interactiveOnly !== false, MAX = 400, lines = [], count = 0;
function set(words) { var o = {}; words.split(" ").forEach(function (w) { o[w] = true; }); return o; }
var INTERACTIVE = set("button link textbox searchbox checkbox radio combobox menuitem menuitemcheckbox menuitemradio tab switch slider option listbox spinbutton treeitem");
var FIELD = set("textbox searchbox checkbox radio combobox switch slider listbox spinbutton");
var NO_CONTENT_NAME = set("textbox searchbox combobox listbox slider spinbutton");
var CHECKABLE = set("checkbox radio switch menuitemcheckbox menuitemradio");
var NO_VALUE = set("checkbox radio button submit reset image file hidden color");
var SKIP = set("SCRIPT STYLE NOSCRIPT TEMPLATE HEAD META LINK TITLE BASE");
var TEXT_TAGS = set("P LI TD TH DT DD FIGCAPTION BLOCKQUOTE CAPTION LEGEND PRE");
var QUIET_TAGS = set("LABEL SELECT TEXTAREA");

function roleOf(el) {
  var explicit = clean(el.getAttribute("role")).toLowerCase().split(" ")[0];
  if (explicit && explicit !== "none" && explicit !== "presentation" && explicit !== "generic") return explicit;
  switch (el.tagName) {
    case "A": case "AREA": return el.hasAttribute("href") ? "link" : "";
    case "BUTTON": case "SUMMARY": return "button";
    case "SELECT": return el.multiple || el.size > 1 ? "listbox" : "combobox";
    case "TEXTAREA": return "textbox";
    case "OPTION": return "option";
    case "IMG": return el.getAttribute("alt") === "" ? "" : "img";
    case "H1": case "H2": case "H3": case "H4": case "H5": case "H6": return "heading";
    case "INPUT":
      var t = (el.type || "text").toLowerCase();
      if (t === "hidden") return "";
      if (t === "checkbox") return el.hasAttribute("switch") ? "switch" : "checkbox";
      if (t === "radio") return "radio";
      if (t === "range") return "slider";
      if (t === "number") return "spinbutton";
      if (t === "search") return "searchbox";
      if (t === "button" || t === "submit" || t === "reset" || t === "image" || t === "file" || t === "color") return "button";
      return el.getAttribute("list") ? "combobox" : "textbox";
  }
  if (el.isContentEditable && !(el.parentElement && el.parentElement.isContentEditable)) return "textbox";
  return "";
}
function byIds(el, ids) {
  var root = el.getRootNode ? el.getRootNode() : document;
  return ids.split(/\s+/).map(function (id) {
    var n = (root.getElementById && root.getElementById(id)) || document.getElementById(id);
    return n ? textOf(n) : "";
  }).join(" ");
}
// Accessible name, roughly as Chrome computes it: aria-label, aria-labelledby, <label>,
// placeholder, alt, then the content (buttons, links), then title.
function nameOf(el, role) {
  var tag = el.tagName, type = (el.type || "").toLowerCase();
  var s = clean(el.getAttribute("aria-label"));
  if (!s && el.getAttribute("aria-labelledby")) s = clean(byIds(el, el.getAttribute("aria-labelledby")));
  if (!s && tag === "INPUT" && (type === "button" || type === "submit" || type === "reset")) {
    s = clean(el.value) || (type === "submit" ? "Submit" : type === "reset" ? "Reset" : "");
  }
  if (!s && el.labels && el.labels.length) s = clean(Array.prototype.map.call(el.labels, textOf).join(" "));
  if (!s) s = clean(el.getAttribute("placeholder") || el.getAttribute("aria-placeholder"));
  if (!s && (tag === "IMG" || tag === "AREA" || (tag === "INPUT" && type === "image"))) s = clean(el.getAttribute("alt"));
  if (!s && !NO_CONTENT_NAME[role] && tag !== "INPUT" && tag !== "SELECT" && tag !== "TEXTAREA") {
    s = clean(textOf(el));
    if (!s) {
      // Icon-only controls: borrow a label from inside.
      var inner = el.querySelector("img[alt], [aria-label], svg title");
      if (inner) s = clean(inner.getAttribute("alt") || inner.getAttribute("aria-label") || inner.textContent);
    }
  }
  if (!s) s = clean(el.getAttribute("title"));
  return clip(s, 80);
}
function valueOf(el, role) {
  var tag = el.tagName, type = (el.type || "").toLowerCase();
  if (tag === "SELECT") return clip(Array.prototype.map.call(el.selectedOptions || [], function (o) { return o.text; }).join(", "), 80);
  if (tag === "TEXTAREA" || (tag === "INPUT" && !NO_VALUE[type])) {
    var v = String(el.value || "");
    if (!v) return "";
    if (type === "password") return new Array(Math.min(v.length, 12) + 1).join("\u2022");
    return v.length > 80 ? v.slice(0, 79) + "\u2026" : v;
  }
  if (role === "textbox" && el.isContentEditable) return clip(textOf(el), 80);
  if (role === "slider" || role === "spinbutton") return clean(el.getAttribute("aria-valuetext") || el.getAttribute("aria-valuenow"));
  return "";
}
function flags(el, role) {
  var f = "", ac = el.getAttribute("aria-checked");
  if (CHECKABLE[role]) {
    if (el.indeterminate === true || ac === "mixed") f += " [mixed]";
    else if (el.checked === true || ac === "true") f += " [checked]";
  }
  if ((role === "tab" || role === "option" || role === "treeitem") &&
      (el.getAttribute("aria-selected") === "true" || (el.tagName === "OPTION" && el.selected))) f += " [selected]";
  if (el.getAttribute("aria-expanded") === "true") f += " [expanded]";
  if (el.disabled === true || el.getAttribute("aria-disabled") === "true") f += " [disabled]";
  return f;
}
function hiddenForAT(el) { return !!(el.closest && el.closest("[aria-hidden=true],[inert]")); }
function shown(el) {
  var r = el.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return false;
  if (typeof el.checkVisibility === "function") return el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  var cs = getComputedStyle(el);
  return cs.visibility !== "hidden" && cs.visibility !== "collapse" && cs.opacity !== "0";
}
// Custom checkboxes often hide the real input and show its label instead.
function viaLabel(el) { return !!(el.labels && Array.prototype.some.call(el.labels, shown)); }
function ownText(el) {
  for (var c = el.firstChild; c; c = c.nextSibling) if (c.nodeType === 3 && /\S/.test(c.nodeValue)) return true;
  return false;
}
function isTextBlock(el) {
  if (!ownText(el) || (el.tagName === "LABEL" && el.control)) return false;  // a label's text already names its control
  return !!TEXT_TAGS[el.tagName] || textOf(el).length <= 300;
}
function add(el, text) {
  count++;
  el.setAttribute(ATTR, "e" + count);
  lines.push("@e" + count + " " + text);
}
// Lists el when it belongs in the snapshot; true when it did. `quiet` = inside something already
// listed, whose text covers this element's.
function visit(el, quiet) {
  var role = roleOf(el);
  if (INTERACTIVE[role]) {
    if (hiddenForAT(el) || !(shown(el) || viaLabel(el))) return false;
    var name = nameOf(el, role), href = role === "link" && typeof el.href === "string" ? el.href : "";
    if (!name && !FIELD[role] && !href) return false;
    var line = role + (name ? " " + JSON.stringify(name) : "");
    var value = valueOf(el, role);
    if (value) line += " = " + JSON.stringify(value);
    line += flags(el, role);
    if (href) line += " -> " + (href.length > 200 ? href.slice(0, 199) + "\u2026" : href);
    add(el, line);
    return true;
  }
  if (interactiveOnly || quiet || hiddenForAT(el) || !shown(el)) return false;
  if (role === "heading") {
    var heading = clip(textOf(el), 120);
    if (!heading) return false;
    var level = /^H[1-6]$/.test(el.tagName) ? el.tagName.charAt(1) : el.getAttribute("aria-level");
    add(el, "heading " + JSON.stringify(heading) + (level ? " [level=" + level + "]" : ""));
    return true;
  }
  if (role === "img") {
    var alt = nameOf(el, role);
    if (!alt) return false;
    add(el, "img " + JSON.stringify(alt));
    return true;
  }
  if (!isTextBlock(el)) return false;
  var text = clip(textOf(el), 120);
  if (!text) return false;
  add(el, "text " + JSON.stringify(text));
  return true;
}
function walk(parent, quiet) {
  for (var el = parent.firstElementChild; el && lines.length < MAX; el = el.nextElementSibling) {
    if (SKIP[el.tagName]) continue;
    var boxed = el.getClientRects().length > 0;
    // No box means display:none (or a closed <details>), so nothing inside renders either.
    if (!boxed && getComputedStyle(el).display !== "contents") continue;
    var listed = boxed && visit(el, quiet);
    var q = quiet || listed || !!QUIET_TAGS[el.tagName];
    if (el.shadowRoot) walk(el.shadowRoot, q);
    if (el.tagName.toLowerCase() !== "svg") walk(el, q);
  }
}

// Drop the previous snapshot's refs everywhere first, so a stale ref can never match.
[document].concat(shadowRoots()).forEach(function (root) {
  var old = root.querySelectorAll("[" + ATTR + "]");
  for (var i = 0; i < old.length; i++) old[i].removeAttribute(ATTR);
});
walk(document.body || document.documentElement, false);

var notes = [];
if (!lines.length) {
  notes.push(interactiveOnly
    ? "No labelled interactive elements found; try interactiveOnly:false or browser_dom."
    : "No visible content found; try browser_dom.");
} else {
  notes.push("Refs (@eN) stay valid until the next browser_snapshot or a navigation of this tab. Use them with browser_click, browser_type and browser_fill, passing the same tabId.");
}
if (lines.length >= MAX) notes.push("Stopped at " + MAX + " elements; use browser_dom with a selector for the rest.");
if (document.querySelector("iframe")) notes.push("Content inside iframes is not included.");
return { ok: true, data: { note: notes.join(" "), elements: lines.join("\n") } };
"""#

    /// Synthetic (untrusted) mouse events: pages see them, and click still runs the browser's own
    /// action (follow a link, toggle a checkbox, submit), but focus has to be set by hand.
    static let click = #"""
var el = target();
var x = A.x, y = A.y;
if (A.ref || A.selector) {
  try { el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); }
  catch (e) { el.scrollIntoView({ block: "center", inline: "center" }); }
  var r = el.getBoundingClientRect();
  if (r.width <= 0 && r.height <= 0) throw new Error("That element has no size on the page (it may be hidden). Take a new browser_snapshot.");
  x = r.left + r.width / 2;
  y = r.top + r.height / 2;
}
var base = { bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y,
  screenX: x + (window.screenX || 0), screenY: y + (window.screenY || 0), button: 0 };
function send(type, buttons, detail) {
  var init = Object.assign({}, base, { buttons: buttons, detail: detail });
  var ev = type.indexOf("pointer") === 0 && typeof PointerEvent === "function"
    ? new PointerEvent(type, Object.assign({ pointerId: 1, pointerType: "mouse", isPrimary: true }, init))
    : new MouseEvent(type, init);
  return el.dispatchEvent(ev);
}
send("pointerover", 0, 0);
send("mouseover", 0, 0);
send("pointermove", 0, 0);
send("mousemove", 0, 0);
var rounds = A.double ? 2 : 1, focused = false, clicked = true;
for (var i = 1; i <= rounds; i++) {
  send("pointerdown", 1, i);
  var down = send("mousedown", 1, i);
  if (down && !focused) {
    focused = true;
    var f = el.closest ? el.closest(FOCUSABLE) : null;
    if (f && !f.disabled && typeof f.focus === "function") { try { f.focus({ preventScroll: true }); } catch (e) {} }
  }
  send("pointerup", 0, i);
  send("mouseup", 0, i);
  clicked = send("click", 0, i) && clicked;
}
if (A.double) send("dblclick", 0, 2);
// Options in an open list box don't select themselves on a synthetic click.
if (clicked && el.tagName === "OPTION" && !el.disabled) {
  var select = el.closest("select");
  if (select) {
    if (select.multiple) el.selected = !el.selected; else select.selectedIndex = el.index;
    fire(select, "input");
    fire(select, "change");
  }
}
return { ok: true, data: { clicked: true, x: Math.round(x), y: Math.round(y) } };
"""#

    static let typeText = #"""
var el = (A.ref || A.selector) ? target() : deepActive();
if (!el) throw new Error("Nothing is focused to type into. Pass ref (from browser_snapshot) or selector.");
if (A.ref || A.selector) {
  if (el.tagName === "LABEL" && el.control) el = el.control;
  else if (!isTextField(el) && el.querySelectorAll) {
    var inner = el.querySelectorAll("input,textarea,[contenteditable]");
    for (var i = 0; i < inner.length; i++) if (isTextField(inner[i])) { el = inner[i]; break; }
  }
  if (deepActive() !== el) {
    try { el.focus(); } catch (e) {}
    caretToEnd(el);
  }
}
insertText(el, A.text);
if (A.submit) {
  // Synthetic keys don't submit forms by themselves; do what Enter would.
  var k = { key: "Enter", code: "Enter", keyCode: 13, charCode: 13 }, none = {};
  var t = deepActive() || el;
  var go = keyEvent(t, "keydown", k, none);
  if (go) go = keyEvent(t, "keypress", k, none);
  if (go) {
    var form = t.form || (t.closest && t.closest("form"));
    if (form) implicitSubmit(form);
  }
  keyEvent(t, "keyup", k, none);
}
return { ok: true, data: { typed: A.text.length } };
"""#

    static let fill = #"""
var el = target();
if (el.tagName === "LABEL" && el.control) el = el.control;
var V = A.value, tag = el.tagName, type = (el.type || "").toLowerCase();
if (tag === "SELECT") {
  var opts = Array.prototype.slice.call(el.options), want = clean(V), opt = null, i;
  for (i = 0; i < opts.length && !opt; i++) if (opts[i].value === V) opt = opts[i];
  for (i = 0; i < opts.length && !opt; i++) if (clean(opts[i].text) === want || clean(opts[i].label) === want) opt = opts[i];
  if (!opt) {
    throw new Error("No option " + JSON.stringify(V) + " in this select. Options: " +
      opts.slice(0, 30).map(function (o) { return JSON.stringify(clean(o.text)); }).join(", "));
  }
  if (el.multiple) opt.selected = true; else el.selectedIndex = opt.index;
  fire(el, "input");
  fire(el, "change");
} else if (tag === "INPUT" && (type === "checkbox" || type === "radio")) {
  var flag = clean(V).toLowerCase();
  if (flag !== "true" && flag !== "false") throw new Error("Fill a " + type + " with \"true\" or \"false\".");
  var on = flag === "true";
  if (el.checked !== on) {
    // A click toggles it the way frameworks expect (click, input and change events).
    el.click();
    if (el.checked !== on) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "checked").set.call(el, on);
      fire(el, "input");
      fire(el, "change");
    }
  }
} else if (tag === "INPUT" || tag === "TEXTAREA") {
  if (type === "file") throw new Error("File inputs can't be filled; uploads need the Lizard Studio Chrome extension.");
  try { el.focus({ preventScroll: true }); } catch (e) {}
  setNativeValue(el, V);
  fireInput(el, V, "insertReplacementText");
  fire(el, "change");
} else if (el.isContentEditable) {
  try { el.focus({ preventScroll: true }); } catch (e) {}
  var active = deepActive(), done = false;
  if (active && (active === el || active.contains(el) || el.contains(active))) {
    try {
      var range = document.createRange();
      range.selectNodeContents(el);
      var sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      done = V ? document.execCommand("insertText", false, V) : document.execCommand("delete");
    } catch (e) {}
  }
  if (!done || clean(el.innerText) !== clean(V)) {
    el.textContent = V;
    fireInput(el, V, "insertReplacementText");
  }
} else {
  throw new Error("This element can't be filled. Target an input, textarea, select, checkbox or contenteditable element.");
}
return { ok: true, data: { filled: true } };
"""#

    /// Synthetic (untrusted) key events: pages see them, but the browser runs none of its own
    /// default actions for them, so the common ones are done by hand below (typing a character,
    /// Backspace, Enter, Tab, select-all, scrolling). Clipboard chords can't work this way.
    static let key = #"""
var NAMED = { enter: ["Enter", 13], "return": ["Enter", 13], tab: ["Tab", 9], escape: ["Escape", 27], esc: ["Escape", 27],
  backspace: ["Backspace", 8], "delete": ["Delete", 46], del: ["Delete", 46], insert: ["Insert", 45],
  arrowup: ["ArrowUp", 38], up: ["ArrowUp", 38], arrowdown: ["ArrowDown", 40], down: ["ArrowDown", 40],
  arrowleft: ["ArrowLeft", 37], left: ["ArrowLeft", 37], arrowright: ["ArrowRight", 39], right: ["ArrowRight", 39],
  home: ["Home", 36], end: ["End", 35], pageup: ["PageUp", 33], pagedown: ["PageDown", 34],
  space: [" ", 32], spacebar: [" ", 32], " ": [" ", 32] };
var PUNCT = { "-": ["Minus", 189], "=": ["Equal", 187], "[": ["BracketLeft", 219], "]": ["BracketRight", 221],
  "\\": ["Backslash", 220], ";": ["Semicolon", 186], "'": ["Quote", 222], ",": ["Comma", 188],
  ".": ["Period", 190], "/": ["Slash", 191], "`": ["Backquote", 192] };
var MODS = { alt: "alt", option: "alt", opt: "alt", control: "ctrl", ctrl: "ctrl",
  meta: "meta", cmd: "meta", command: "meta", shift: "shift" };

var combo = String(A.key), parts = combo.split("+"), main = parts.pop();
if (main === "" && parts.length && parts[parts.length - 1] === "") { parts.pop(); main = "+"; }
if (main.trim()) main = main.trim();
var mods = { alt: false, ctrl: false, meta: false, shift: false };
for (var i = 0; i < parts.length; i++) {
  var m = MODS[parts[i].trim().toLowerCase()];
  if (!m) throw new Error("Unknown modifier " + JSON.stringify(parts[i]) + " in " + JSON.stringify(combo) + ". Use Alt, Control, Meta (Cmd) or Shift.");
  mods[m] = true;
}
if (!main) throw new Error("Pass a key, for example \"Enter\" or \"Control+a\".");
var k, named = NAMED[main.toLowerCase()];
if (named) {
  k = { key: named[0], code: named[0] === " " ? "Space" : named[0], keyCode: named[1] };
} else if (/^f([1-9]|1[0-9]|2[0-4])$/i.test(main)) {
  var fn = parseInt(main.slice(1), 10);
  k = { key: "F" + fn, code: "F" + fn, keyCode: 111 + fn };
} else if (Array.from(main).length === 1) {
  var ch = main;
  if (/^[a-z]$/i.test(ch)) {
    if (mods.shift) ch = ch.toUpperCase();
    k = { key: ch, code: "Key" + ch.toUpperCase(), keyCode: ch.toUpperCase().charCodeAt(0) };
  } else if (/^[0-9]$/.test(ch)) {
    k = { key: ch, code: "Digit" + ch, keyCode: ch.charCodeAt(0) };
  } else if (PUNCT[ch]) {
    k = { key: ch, code: PUNCT[ch][0], keyCode: PUNCT[ch][1] };
  } else {
    k = { key: ch, code: "", keyCode: 0 };
  }
  k.printable = true;
} else {
  k = { key: main, code: main, keyCode: 0 };
}
if (k.key === " ") k.printable = true;
k.charCode = k.printable ? k.key.codePointAt(0) : (k.key === "Enter" ? 13 : 0);

var el = deepActive() || document.body || document.documentElement;
var chord = mods.ctrl || mods.meta || mods.alt;

function scroller(start) {
  for (var n = start; n && n !== document.body && n !== document.documentElement; n = n.parentElement) {
    var oy = getComputedStyle(n).overflowY;
    if ((oy === "auto" || oy === "scroll") && n.scrollHeight > n.clientHeight) return n;
  }
  return document.scrollingElement || document.documentElement;
}
function moveFocus(back) {
  var all = Array.prototype.filter.call(document.querySelectorAll(FOCUSABLE), function (e) {
    if (e.tabIndex < 0 || e.disabled) return false;
    var r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== "hidden";
  });
  var order = all.filter(function (e) { return e.tabIndex > 0; })
    .sort(function (a, b) { return a.tabIndex - b.tabIndex; })
    .concat(all.filter(function (e) { return e.tabIndex === 0; }));
  if (!order.length) return;
  var at = order.indexOf(el);
  var next = at < 0 ? order[back ? order.length - 1 : 0] : order[(at + (back ? -1 : 1) + order.length) % order.length];
  try { next.focus(); } catch (e) {}
  if (next.tagName === "INPUT" && isTextField(next)) { try { next.select(); } catch (e) {} }
}
function deleteText(forward) {
  var before = fieldValue(el), ok = false;
  try { ok = document.execCommand(forward ? "forwardDelete" : "delete"); } catch (e) {}
  if ((ok && fieldValue(el) !== before) || !(el.tagName === "INPUT" || el.tagName === "TEXTAREA")) return;
  var v = String(el.value), s = null, e2 = null;
  try { s = el.selectionStart; e2 = el.selectionEnd; } catch (x) {}
  if (s == null || e2 == null) { s = v.length; e2 = v.length; }
  if (s === e2) { if (forward) e2 = Math.min(v.length, e2 + 1); else s = Math.max(0, s - 1); }
  if (s === e2) return;
  setNativeValue(el, v.slice(0, s) + v.slice(e2));
  try { el.setSelectionRange(s, s); } catch (x) {}
  fireInput(el, null, forward ? "deleteContentForward" : "deleteContentBackward");
}
function defaultAction() {
  var name = k.key, tag = el.tagName, field = isTextField(el), role = el.getAttribute ? el.getAttribute("role") || "" : "";
  if (name === "Enter") {
    if (chord) return;
    if (tag === "INPUT") { if (el.form) implicitSubmit(el.form); return; }
    if (field) {
      var broke = false;
      try { broke = document.execCommand(el.isContentEditable && !mods.shift ? "insertParagraph" : "insertLineBreak"); } catch (e) {}
      if (!broke) insertText(el, "\n");
      return;
    }
    if (tag === "BUTTON" || tag === "SUMMARY" || (tag === "A" && el.href) || role === "button" || role === "link") el.click();
    return;
  }
  if (name === "Tab") { if (!chord) moveFocus(mods.shift); return; }
  if ((mods.ctrl || mods.meta) && name.toLowerCase() === "a") {
    if (field && typeof el.select === "function") el.select(); else document.execCommand("selectAll");
    return;
  }
  if (field) {
    if (chord) return;
    if (k.printable) insertText(el, k.key);
    else if (name === "Backspace" || name === "Delete") deleteText(name === "Delete");
    return;
  }
  if (name === " " && !chord && (tag === "BUTTON" || tag === "SUMMARY" ||
      (tag === "INPUT" && /^(checkbox|radio|button|submit|reset)$/.test(el.type)) ||
      /^(button|checkbox|radio|switch|menuitem|tab|option)$/.test(role))) {
    el.click();
    return;
  }
  var s = scroller(el), page = Math.max(40, window.innerHeight * 0.85), dx = 0, dy = 0;
  if (name === "PageDown" || (name === " " && !mods.shift)) dy = page;
  else if (name === "PageUp" || name === " ") dy = -page;
  else if (name === "ArrowDown") dy = 40;
  else if (name === "ArrowUp") dy = -40;
  else if (name === "ArrowRight") dx = 40;
  else if (name === "ArrowLeft") dx = -40;
  else if (name === "Home") dy = -s.scrollHeight;
  else if (name === "End") dy = s.scrollHeight;
  if (dx || dy) s.scrollBy(dx, dy);
}

var go = keyEvent(el, "keydown", k, mods);
if (go && k.charCode && !mods.ctrl && !mods.meta) go = keyEvent(el, "keypress", k, mods);
if (go) defaultAction();
keyEvent(el, "keyup", k, mods);
return { ok: true, data: { pressed: A.key } };
"""#

    private static let evalSupport = #"""
function __lzMsg(e) {
  if (e && typeof e === "object" && "message" in e) return (e.name ? e.name + ": " : "") + e.message;
  try { return "Uncaught " + String(e); } catch (x) { return "Uncaught exception"; }
}
// JSON-safe copy of a result; anything JSON can't carry becomes its String().
function __lzEnc(x) {
  if (x === undefined) return null;
  var t = typeof x;
  if (t === "function" || t === "symbol" || t === "bigint") return String(x);
  try { var s = JSON.stringify(x); return s === undefined ? String(x) : JSON.parse(s); }
  catch (e) { try { return String(x); } catch (y) { return null; } }
}
function __lzSettle(x) {
  if (!x || typeof x.then !== "function") return { done: true, data: { result: __lzEnc(x) } };
  var S = window.__lizardEval;
  if (!S) {
    S = {};
    try { Object.defineProperty(window, "__lizardEval", { value: S, configurable: true }); } catch (e) { window.__lizardEval = S; }
  }
  S[__lzK] = { pending: true };
  // A cancelled key stays gone, so a late result is dropped.
  var finish = function (r) { if (S[__lzK] && S[__lzK].pending) S[__lzK] = r; };
  try {
    Promise.resolve(x).then(function (y) { finish({ result: __lzEnc(y) }); }, function (e) { finish({ error: __lzMsg(e) }); });
  } catch (e) {
    delete S[__lzK];
    return { done: true, data: { error: __lzMsg(e) } };
  }
  return { pending: true };
}
"""#
}
