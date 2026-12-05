"use strict";
// Lizard Studio cloud mode, panel side (see docs/cloud-mode.md and src/cloud.js).
//
// The worker (cloud.js) holds the Lizard sign-in and the cloud's state; this file draws
// what the panel shows for it: the cloud setup screens, Settings → Cloud, the status
// chip, the cloud folder picker and file downloads. chat.js calls in here at a few
// points and falls back to the local behaviour when this file is absent.
//
// Exposes window.StudioCloudPanel.
(function () {
  const STATE_KEY = "studioCloud";
  const STATUS_KEY = "studioCloudStatus";
  const AUTH_KEY = "studioCloudAuth";
  const I = (name, size = 14) => (window.RKIconHTML ? window.RKIconHTML(name, size) : "");
  const CLOUD_SVG = (s = 14) => `<svg viewBox="0 0 256 256" fill="currentColor" width="${s}" height="${s}" aria-hidden="true"><path d="M160,40A88.09,88.09,0,0,0,81.29,88.67,64,64,0,1,0,72,216h88a88,88,0,0,0,0-176Zm0,160H72a48,48,0,0,1,0-96c1.1,0,2.2,0,3.29.11A88,88,0,0,0,72,128a8,8,0,0,0,16,0,72,72,0,1,1,72,72Z"/></svg>`;
  const SIZE_ORDER = ["small", "medium", "large", "big"];
  const TRIAL_SIZES = new Set(["small"]);
  // Why the account's plan does not allow a size (cloud.js reads it from Lizard), or "" when it
  // does. Before the plan is known, the trial keeps its old rule: Small only.
  const blockedWhy = (id) => {
    const blocked = state.plan?.blocked;
    if (blocked) return blocked[id] || "";
    return state.trial && !TRIAL_SIZES.has(id) ? "Needs Lizard Pro" : "";
  };
  const planLabel = () => state.plan?.label || (state.trial ? "Pro trial" : "");
  // Plans start on lizard.build: an OAuth app's token cannot open Checkout. `?start_pro=1` opens
  // the dashboard's Start Pro dialog (the trial, or Pro when the trial was used).
  const BILLING_URL = "https://lizard.build/profile/account-billing";
  const usd = (cents) => "$" + (cents % 100 ? (cents / 100).toFixed(2) : String(cents / 100));
  const daysLeft = (ms) => Math.max(0, Math.ceil((ms - Date.now()) / 86400000));
  // After a plan link is opened, the plan is read again every few seconds (and when the panel
  // comes back into view) until it changes, for up to 15 minutes.
  let planWatch = null;
  function watchPlan() {
    clearInterval(planWatch);
    const until = Date.now() + 15 * 60 * 1000;
    const before = state.plan?.account;
    const check = async () => {
      if (Date.now() > until) { clearInterval(planWatch); planWatch = null; return; }
      const r = await ask("refreshPlan");
      if (r?.ok && r.state) { state = { ...state, ...r.state }; rerender(); }
      if (state.plan?.account && state.plan.account !== before) { clearInterval(planWatch); planWatch = null; pickedSize = null; rerender(); }
    };
    planWatch = setInterval(check, 4000);
    document.addEventListener("visibilitychange", () => { if (!document.hidden && planWatch) check(); });
  }
  function openBilling(startPro) {
    const url = startPro ? BILLING_URL + "?start_pro=1" : BILLING_URL;
    try { chrome.tabs.create({ url }); } catch (_) { window.open(url, "_blank", "noopener"); }
    watchPlan();
    rerender();
  }

  let state = {};
  let signedIn = false;
  let status = {};
  let loadedMode = null;
  const views = new Set(); // re-render callbacks of what is on screen
  const rerender = () => { for (const fn of views) { try { fn(); } catch (e) { console.error("[Studio cloud]", e); } } };

  const ready = new Promise((resolve) => {
    try {
      chrome.storage.local.get([STATE_KEY, AUTH_KEY], (d) => {
        state = d?.[STATE_KEY] || {};
        signedIn = !!d?.[AUTH_KEY]?.accessToken;
        loadedMode = state.mode === "cloud" ? "cloud" : "local";
        chrome.storage.session?.get?.([STATUS_KEY], (s) => { status = s?.[STATUS_KEY] || {}; resolve(); });
        if (!chrome.storage.session?.get) resolve();
      });
    } catch (_) { loadedMode = "local"; resolve(); }
  });
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && changes[STATE_KEY]) {
        state = changes[STATE_KEY].newValue || {};
        // The chats on screen belong to the other mode: start over with this mode's chats.
        if (loadedMode && (state.mode === "cloud" ? "cloud" : "local") !== loadedMode) { location.reload(); return; }
        rerender();
      }
      if (area === "local" && changes[AUTH_KEY]) { signedIn = !!changes[AUTH_KEY].newValue?.accessToken; rerender(); }
      if (area === "session" && changes[STATUS_KEY]) { status = changes[STATUS_KEY].newValue || {}; rerender(); }
    });
  } catch (_) {}

  const isCloud = () => loadedMode === "cloud";
  const storeKey = () => (isCloud() ? "rkChatV2Cloud" : "rkChatV2");

  function ask(action, extra = {}) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: "studioCloud", action, ...extra }, (result) => {
          const error = chrome.runtime.lastError?.message;
          resolve(error ? { ok: false, error } : result || { ok: false, error: "No answer from Lizard Studio." });
        });
      } catch (e) { resolve({ ok: false, error: e.message }); }
    });
  }

  function h(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function button(cls, label, onClick, iconHTML) {
    const b = h("button", cls);
    b.type = "button";
    if (iconHTML) b.insertAdjacentHTML("beforeend", iconHTML);
    b.appendChild(document.createTextNode(label));
    b.addEventListener("click", onClick);
    return b;
  }
  const sizeInfo = (id) => (state.sizes || {})[id] || { label: id, cpus: "", memoryGb: "", perHour: 0 };
  const sizeSpec = (id) => { const z = sizeInfo(id); return `${z.cpus} vCPU · ${z.memoryGb} GB`; };
  const price = (id) => { const p = sizeInfo(id).perHour; return p ? `$${p >= 0.1 ? p.toFixed(2) : p.toFixed(3)}/h` : ""; };
  const dashboardURL = () => state.workspaceSlug && state.projectSlug ? `https://lizard.build/${state.workspaceSlug}/${state.projectSlug}` : "https://lizard.build";

  // ---- busy buttons and errors -----------------------------------------------------
  let lastError = "";
  async function run(action, extra, btn) {
    if (btn) { btn.disabled = true; btn.classList.add("cloud-busy"); }
    const result = await ask(action, extra);
    if (btn) { btn.disabled = false; btn.classList.remove("cloud-busy"); }
    lastError = result?.ok ? "" : result?.error || "Something went wrong.";
    if (result?.state) state = { ...state, ...result.state, sizes: result.state.sizes };
    rerender();
    return result;
  }
  // The worker's view of the cloud (sizes, sign-in), read once a view opens.
  async function refresh() {
    const r = await ask("state");
    if (r?.ok && r.state) { state = { ...state, ...r.state }; signedIn = !!r.state.signedIn; status = r.state.status || status; rerender(); }
  }

  // ---- size picker ---------------------------------------------------------------------
  function sizePicker(selected, onPick) {
    const list = h("div", "cloud-sizes");
    for (const id of SIZE_ORDER) {
      const why = blockedWhy(id);
      const locked = !!why;
      const row = h("button", "cloud-size" + (id === selected ? " selected" : "") + (locked ? " locked" : ""));
      row.type = "button";
      row.disabled = locked;
      if (locked) row.title = why;
      row.appendChild(h("span", "cloud-radio"));
      const main = h("span", "cloud-size-main");
      main.append(h("span", "cloud-size-name", sizeInfo(id).label || id), h("span", "cloud-size-spec", sizeSpec(id)));
      // A size the plan does not allow says why where its price would be.
      const side = h("span", "cloud-size-price" + (locked ? " locked" : ""));
      if (locked) side.insertAdjacentHTML("beforeend", I("lock", 12));
      side.appendChild(document.createTextNode(locked ? why : price(id)));
      row.append(main, side);
      row.addEventListener("click", () => onPick(id));
      list.appendChild(row);
    }
    return list;
  }

  // ---- setup screens (in the onboarding overlay) ---------------------------------------
  let obRoot = null;
  let pickedSize = null;
  function card(title, text, iconHTML) {
    const c = h("div", "onboarding-card cloud-ob-card");
    const logos = h("div", "onboarding-logos");
    const logo = h("span", "onboarding-logo lizard");
    logo.innerHTML = iconHTML || (window.RKLizardHTML ? window.RKLizardHTML(30) : "");
    logos.appendChild(logo);
    c.append(logos, h("h2", null, title));
    if (text) c.appendChild(h("p", null, text));
    return c;
  }
  function renderOnboarding() {
    if (!obRoot) return;
    const box = obRoot.querySelector(".cloud-ob") || obRoot.appendChild(h("div", "cloud-ob"));
    box.replaceChildren();
    const content = h("div", "cloud-ob-content");
    const actions = h("div", "cloud-ob-actions");
    box.append(content, actions);
    const useLocal = () => button("cloud-link", "Use this computer instead", (e) => run("useLocal", {}, e.currentTarget));
    const errorLine = () => { if (lastError) content.appendChild(h("div", "cloud-note err", lastError)); };
    const phase = status.phase;
    if (!signedIn) {
      content.appendChild(card("Run Studio in the cloud", "A Lizard sandbox runs Claude Code for you. It still reads, clicks and types in this browser, and keeps working while your laptop sleeps."));
      errorLine();
      actions.append(button("cloud-btn", "Sign in with Lizard", (e) => run("signIn", {}, e.currentTarget), CLOUD_SVG(16)), useLocal());
      return;
    }
    if (!state.size || phase === "chooseSize") {
      const trial = !!state.trial;
      if (!pickedSize || blockedWhy(pickedSize)) pickedSize = state.size && !blockedWhy(state.size) && !status.message ? state.size : state.defaultSize || "big";
      if (blockedWhy(pickedSize)) pickedSize = SIZE_ORDER.find((id) => !blockedWhy(id)) || "small";
      const p = state.plan || {};
      const account = p.account || (trial ? "trialing" : "active");
      const plan = planLabel();
      const noPlan = account === "none";
      const unpaid = account === "pastDue";
      content.appendChild(card(noPlan ? "Start your cloud" : "Pick a sandbox size", noPlan
        ? "Cloud chats run in a sandbox on your Lizard account. It needs a plan first."
        : "All cloud chats share one sandbox. You pay while it runs."));
      const message = unpaid ? "Your last payment didn't go through. Pay the open invoice to start sandboxes."
        : noPlan ? "" : lastError || status.message;
      if (message) content.appendChild(h("div", "cloud-note err", message));
      const picker = h("div", "cloud-size-block");
      picker.appendChild(sizePicker(pickedSize, (id) => { pickedSize = id; renderOnboarding(); }));
      // One quiet line under the list: the plan, and what to know about it.
      const foot = h("div", "cloud-size-foot");
      if (noPlan) {
        foot.textContent = p.trialEligible
          ? `Free ${p.trialDays || 7}-day Pro trial${p.trialCreditCents ? ` with ${usd(p.trialCreditCents)} in credits` : ""}. Small runs on the trial.`
          : `Pro is ${usd(p.priceCents || 1900)}/month with the same amount in credits.`;
      } else if (account === "trialing") {
        foot.append(`Pro trial${p.trialEndsAt ? ` · ${daysLeft(p.trialEndsAt)} days left` : ""} · `);
        foot.appendChild(button("cloud-inline-link", "Start Pro now", () => openBilling(true)));
        foot.append(" for every size");
      } else {
        foot.textContent = `${plan ? plan + " plan · " : ""}change it later in Settings → Cloud`;
      }
      picker.appendChild(foot);
      content.appendChild(picker);
      if (planWatch) content.appendChild(h("div", "cloud-wait-line", "Finish on lizard.build. This screen updates by itself."));
      const primary = noPlan
        ? button("cloud-btn", p.trialEligible ? "Start free trial" : `Start Pro · ${usd(p.priceCents || 1900)}/month`, () => openBilling(true))
        : unpaid
          ? button("cloud-btn", "Pay the invoice", () => { if (p.invoiceUrl) { try { chrome.tabs.create({ url: p.invoiceUrl }); } catch (_) { window.open(p.invoiceUrl, "_blank", "noopener"); } watchPlan(); } else openBilling(false); })
          : button("cloud-btn", `Create ${sizeInfo(pickedSize).label || "the"} sandbox`, (e) => run("chooseSize", { size: pickedSize }, e.currentTarget));
      actions.append(primary, useLocal());
      return;
    }
    if (phase === "takenOver" || state.takenOver) {
      content.appendChild(card("Cloud chats are open elsewhere", "Another browser window took over your cloud sandbox. Take it back to continue here."));
      actions.append(button("cloud-btn", "Take back", (e) => run("takeBack", {}, e.currentTarget)), useLocal());
      return;
    }
    if (phase === "error" || state.error) {
      const msg = status.message || state.error?.message || "The cloud did not start.";
      content.appendChild(card("Can't reach your cloud", msg));
      errorLine();
      actions.append(button("cloud-btn", "Try again", (e) => run("retry", {}, e.currentTarget)), useLocal());
      return;
    }
    if (phase === "paused") {
      content.appendChild(card("Sandbox paused", "It wakes when you open a chat. You pay only for its disk while it sleeps."));
      actions.append(button("cloud-btn", "Wake", (e) => run("retry", {}, e.currentTarget)), useLocal());
      return;
    }
    if (phase === "setup" && Array.isArray(status.steps)) {
      content.appendChild(card("Setting up your cloud", "You can close the panel. Setup keeps going."));
      const list = h("div", "cloud-steps");
      for (const s of status.steps) {
        const row = h("div", "cloud-step " + (s.state || "wait"));
        const mark = h("span", s.state === "done" ? "cloud-dot-done" : s.state === "run" ? "cloud-spin" : "cloud-dot-wait");
        if (s.state === "done") mark.innerHTML = I("check", 12);
        row.append(mark, h("span", "cloud-step-name", s.name), h("span", "cloud-step-val", s.value || ""));
        list.appendChild(row);
      }
      content.appendChild(list);
      return;
    }
    const waking = phase === "waking";
    content.appendChild(card(waking ? "Waking your sandbox" : phase === "reconnecting" ? "Reconnecting to the cloud" : "Connecting to the cloud",
      waking ? "It slept to save money. This takes a few seconds." : "Your chats run in your Lizard sandbox."));
    const spin = h("div", "cloud-wait");
    spin.append(h("span", "cloud-spin"), h("span", null, waking ? "Waking…" : "Connecting…"));
    content.appendChild(spin);
  }
  // Called by chat.js when the host is not ready. Returns true when cloud mode drew the screen.
  function showOnboarding(root) {
    obRoot = root;
    if (!isCloud()) {
      root.classList.remove("cloud-mode");
      decorateLocalOnboarding(root);
      return false;
    }
    root.classList.add("cloud-mode");
    views.add(renderOnboarding);
    refresh();
    renderOnboarding();
    return true;
  }
  function hideOnboarding() { views.delete(renderOnboarding); }
  // On this computer with no helper yet: offer the cloud next to the install steps.
  function decorateLocalOnboarding(root) {
    const content = root.querySelector(".onboarding-content");
    if (!content || content.querySelector(".cloud-offer")) return;
    const offer = h("div", "cloud-offer");
    const text = h("div", "cloud-offer-text");
    text.append(h("div", "cloud-offer-title", "Nothing to install? Run in the cloud"), h("div", "cloud-offer-sub", "A Lizard sandbox runs the agent; it still works in this browser."));
    const ic = h("span", "cloud-offer-ic");
    ic.innerHTML = CLOUD_SVG(18);
    offer.append(ic, text, button("cloud-btn small", "Sign in with Lizard", async (e) => {
      const r = await run("signIn", {}, e.currentTarget);
      if (!r?.ok && r?.error) alertNote(content, r.error);
    }));
    content.prepend(offer);
  }
  function alertNote(where, text) {
    where.querySelector(".cloud-note.err")?.remove();
    where.prepend(h("div", "cloud-note err", text));
  }

  // ---- Settings → Cloud ----------------------------------------------------------------
  let settingsBody = null;
  let deleteArmed = false;
  function renderSettings(body) {
    if (body) settingsBody = body;
    if (!settingsBody || !settingsBody.isConnected) { views.delete(renderSettings); return; }
    views.add(renderSettings);
    const body2 = settingsBody;
    body2.replaceChildren();
    const section = (title) => { const s = h("div", "settings-section"); s.appendChild(h("div", "settings-section-title", title)); body2.appendChild(s); return s; };
    const kv = (parent, key, valueNode) => {
      const row = h("div", "settings-kv");
      row.appendChild(h("span", "settings-kv-key", key));
      const val = h("span", "settings-kv-val");
      if (typeof valueNode === "string") val.textContent = valueNode; else val.appendChild(valueNode);
      row.appendChild(val);
      parent.appendChild(row);
      return row;
    };
    const toggle = (parent, name, sub, on, onChange) => {
      const list = parent.querySelector(".settings-toggle-list") || parent.appendChild(h("div", "settings-toggle-list"));
      const row = h("div", "settings-toggle-row");
      const info = h("div", "settings-toggle-info");
      info.append(h("div", "settings-toggle-name", name), h("div", "settings-toggle-sub", sub));
      const sw = h("button", "settings-switch" + (on ? " on" : ""));
      sw.type = "button";
      sw.setAttribute("role", "switch");
      sw.setAttribute("aria-checked", String(!!on));
      sw.setAttribute("aria-label", name);
      sw.appendChild(h("span", "settings-switch-knob"));
      sw.addEventListener("click", () => onChange(!on));
      row.append(info, sw);
      list.appendChild(row);
    };
    if (lastError) body2.appendChild(h("div", "cloud-note err", lastError));

    if (!signedIn) {
      const s = section("Cloud");
      s.appendChild(h("p", "cloud-sub", "Run Studio's agent in a Lizard sandbox instead of on this computer. It still reads, clicks and types in this browser, and keeps working while your laptop sleeps. Sign in or sign up with Lizard; Studio sets up the rest."));
      const row = h("div", "cloud-actions");
      row.appendChild(button("cloud-btn small", "Sign in with Lizard", (e) => run("signIn", {}, e.currentTarget), CLOUD_SVG(14)));
      s.appendChild(row);
      return;
    }

    const where = section("Where Studio runs");
    const seg = h("div", "cloud-seg");
    for (const [mode, label] of [["cloud", "Cloud"], ["local", "This computer"]]) {
      const b = button("cloud-seg-btn" + ((state.mode || "local") === mode ? " active" : ""), label, (e) => {
        if ((state.mode || "local") !== mode) run(mode === "cloud" ? "useCloud" : "useLocal", {}, e.currentTarget);
      });
      seg.appendChild(b);
    }
    where.appendChild(seg);
    where.appendChild(h("p", "cloud-sub", "Each place keeps its own chats. Switching reloads the panel."));

    const acct = section("Account");
    kv(acct, "Signed in as", state.user?.username || "Lizard account");
    const link = h("a", "cloud-a", "Lizard Studio");
    link.href = dashboardURL(); link.target = "_blank"; link.rel = "noopener noreferrer";
    link.insertAdjacentHTML("beforeend", " " + I("window-open", 12));
    kv(acct, "Workspace", link);
    if (planLabel()) kv(acct, "Plan", planLabel());

    const sb = section("Sandbox");
    const phase = status.phase;
    const statusText = phase === "connected" ? "Running" : phase === "paused" ? "Paused" : phase === "waking" ? "Waking" : phase === "setup" ? "Setting up"
      : phase === "error" ? "Error" : phase === "takenOver" ? "In another window" : state.sandboxId ? "Not connected" : "Not created yet";
    const st = h("span", "settings-kv-status");
    st.append(h("span", "settings-kv-dot" + (phase === "connected" ? " ok" : "")), document.createTextNode(statusText));
    kv(sb, "Status", st);
    const sizeSel = h("select", "cloud-select");
    for (const id of SIZE_ORDER) {
      const o = h("option", null, `${sizeInfo(id).label} · ${sizeSpec(id)} · ${price(id)}`);
      o.value = id;
      const why = blockedWhy(id);
      if (why) { o.disabled = true; o.textContent += " · not on your plan"; o.title = why; }
      if (id === (state.size || state.defaultSize || "big")) o.selected = true;
      sizeSel.appendChild(o);
    }
    sizeSel.addEventListener("change", async () => {
      const next = sizeSel.value;
      if (state.sandboxId && !confirmInline(sizeSel, `Switch to ${sizeInfo(next).label}? The sandbox restarts at the new size; files and chats stay on the disk, running replies stop.`)) {
        sizeSel.value = state.size || "big";
        return;
      }
      await run(state.sandboxId ? "resize" : "chooseSize", { size: next }, sizeSel);
    });
    kv(sb, "Size", sizeSel);
    kv(sb, "Region", state.region || "us-east-1");
    const idleSel = h("select", "cloud-select");
    for (const [m, label] of [[15, "15 min"], [30, "30 min"], [60, "1 hour"], [120, "2 hours"], [0, "Never"]]) {
      const o = h("option", null, label);
      o.value = String(m);
      if (Number(state.idleMinutes ?? 30) === m) o.selected = true;
      idleSel.appendChild(o);
    }
    idleSel.addEventListener("change", () => run("idle", { minutes: Number(idleSel.value) }, idleSel));
    kv(sb, "Pause after idle", idleSel);
    kv(sb, "Persistent volume", `${state.volumeGb || 50} GB`);
    const acts = h("div", "cloud-actions");
    acts.appendChild(button("cloud-btn small secondary", phase === "paused" ? "Wake" : "Pause now", (e) => run(phase === "paused" ? "retry" : "pause", {}, e.currentTarget)));
    const open = h("a", "cloud-btn small secondary", "Open in Lizard");
    open.href = dashboardURL(); open.target = "_blank"; open.rel = "noopener noreferrer";
    acts.appendChild(open);
    sb.appendChild(acts);

    const br = section("Browser");
    toggle(br, "Cloud chats can use this browser", "Read pages, click and type in your tabs. Off: browser tools answer with an error.",
      state.browserAccess !== false, (on) => run("browserAccess", { on }));

    const del = section("Sign out or delete");
    del.appendChild(h("p", "cloud-sub", "Sign out pauses the sandbox and keeps everything. Delete removes the sandbox and its persistent volume with all cloud chats and files; it can't be undone."));
    const da = h("div", "cloud-actions");
    da.appendChild(button("cloud-btn small secondary", "Sign out", (e) => run("signOut", {}, e.currentTarget)));
    da.appendChild(button("cloud-btn small danger", deleteArmed ? "Click again to delete" : "Delete cloud data", async (e) => {
      if (!deleteArmed) { deleteArmed = true; renderSettings(); setTimeout(() => { deleteArmed = false; renderSettings(); }, 5000); return; }
      deleteArmed = false;
      await run("deleteAll", {}, e.currentTarget);
    }));
    del.appendChild(da);
  }
  // A two-step confirm in place (the panel shows no native dialogs).
  function confirmInline(anchor, text) {
    if (anchor.dataset.confirmed === "1") { delete anchor.dataset.confirmed; return true; }
    const note = h("div", "cloud-note warn", text + " Choose the size again to confirm.");
    anchor.closest(".settings-section")?.appendChild(note);
    anchor.dataset.confirmed = "1";
    setTimeout(() => { note.remove(); delete anchor.dataset.confirmed; }, 8000);
    return false;
  }

  // ---- status chip ---------------------------------------------------------------------
  let chip = null;
  function mountChip(root, openSettings) {
    if (!isCloud()) return;
    const before = root.querySelector("#new-chat-btn");
    if (!before || root.querySelector(".cloud-chip")) return;
    chip = h("button", "cloud-chip");
    chip.type = "button";
    chip.addEventListener("click", () => openSettings("cloud"));
    before.parentElement.insertBefore(chip, before);
    const paint = () => {
      if (!chip.isConnected) { views.delete(paint); return; }
      const p = status.phase;
      const cls = p === "connected" ? "" : p === "error" || p === "takenOver" ? " err" : p === "paused" ? " off" : " warn";
      chip.className = "cloud-chip" + cls;
      chip.title = p === "connected" ? "Cloud: running" : p === "paused" ? "Cloud: paused" : p === "error" ? "Cloud: error" : "Cloud";
      chip.innerHTML = `<span class="cloud-chip-dot"></span>${CLOUD_SVG(14)}`;
    };
    views.add(paint);
    paint();
  }

  // ---- folders in the cloud ------------------------------------------------------------
  let post = () => false;
  let note = () => {};
  const pending = new Map(); // reqId -> handler
  const newReq = () => "c" + Math.random().toString(36).slice(2) + Date.now().toString(36);
  function bind(fns) { post = fns.post || post; note = fns.note || note; }
  function request(msg, handler) {
    const reqId = newReq();
    pending.set(reqId, handler);
    if (!post({ ...msg, reqId })) { pending.delete(reqId); handler({ ok: false, error: "Not connected to the cloud." }); }
    return reqId;
  }
  function closeMenus() { document.querySelectorAll(".cloud-menu").forEach((m) => m.remove()); }
  function pickFolder(chat, { apply, manual, anchor }) {
    closeMenus();
    const menu = h("div", "cloud-menu branch-menu");
    menu.appendChild(h("div", "branch-head", "Folders in the cloud"));
    const list = h("div", "cloud-menu-list");
    list.appendChild(h("div", "cloud-menu-empty", "Loading…"));
    menu.appendChild(list);
    const item = (iconHTML, label, sub, onClick, current) => {
      const b = h("button", "branch-item" + (current ? " current" : ""));
      b.type = "button";
      const ic = h("span", "branch-item-ic"); ic.innerHTML = iconHTML;
      b.append(ic, h("span", "branch-item-name", label));
      if (sub) b.appendChild(h("span", "cloud-menu-sub", sub));
      b.addEventListener("click", (e) => { e.stopPropagation(); onClick(); });
      return b;
    };
    const actions = h("div", "cloud-menu-actions");
    actions.append(
      item(I("git-branch", 14), "Clone a repo…", "", () => {
        const url = window.prompt ? window.prompt("Repository URL (https:// or git@)") : null;
        if (!url) return;
        closeMenus();
        note(chat, "Cloning " + url + "…");
        request({ type: "cloudClone", url }, (r) => { if (r.ok) apply(r.path); else note(chat, "Couldn't clone: " + (r.error || "unknown error"), "warn"); });
      }),
      item(I("plus", 14), "New folder…", "", () => {
        const name = window.prompt ? window.prompt("Folder name in /workspace") : null;
        if (!name) return;
        closeMenus();
        request({ type: "cloudMkdir", name }, (r) => { if (r.ok) apply(r.path); else note(chat, "Couldn't create the folder: " + (r.error || ""), "warn"); });
      }),
      item(I("edit", 14), "Type a path…", "", () => { closeMenus(); manual(); }),
    );
    menu.appendChild(actions);
    document.body.appendChild(menu);
    const a = (anchor || document.body).getBoundingClientRect();
    menu.style.position = "fixed";
    menu.style.left = Math.max(8, a.left) + "px";
    menu.style.bottom = Math.max(8, window.innerHeight - a.top + 6) + "px";
    setTimeout(() => document.addEventListener("click", function off(e) { if (!menu.contains(e.target)) { closeMenus(); document.removeEventListener("click", off); } }), 0);
    request({ type: "cloudListDirs" }, (r) => {
      list.replaceChildren();
      const dirs = r.dirs || [];
      list.appendChild(item(I("folder", 14), "workspace", "/workspace", () => { closeMenus(); apply("/workspace"); }, chat.cwd === "/workspace"));
      for (const d of dirs) list.appendChild(item(I("folder", 14), d.name, d.git ? "git" : "", () => { closeMenus(); apply(d.path); }, chat.cwd === d.path));
    });
    return true;
  }

  // ---- downloads -------------------------------------------------------------------------
  const downloads = new Map(); // reqId -> { parts, name, chat }
  function download(path, cwd, chat) {
    const full = path.startsWith("/") ? path : (cwd || "/workspace").replace(/\/$/, "") + "/" + path.replace(/^\.\//, "");
    const reqId = newReq();
    downloads.set(reqId, { parts: [], name: full.split("/").pop(), chat });
    if (!post({ type: "cloudReadFile", reqId, path: full })) { downloads.delete(reqId); note(chat, "Not connected to the cloud.", "warn"); return; }
    note(chat, "Downloading " + full.split("/").pop() + "…");
  }
  function finishDownload(d) {
    const blob = new Blob(d.parts.map((b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))));
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = d.name || "download";
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    note(d.chat, "Saved " + (d.name || "the file") + " to Downloads.");
  }

  // Messages from the bridge for this file; returns true when handled.
  function onHostMessage(msg) {
    if (!msg || typeof msg.type !== "string" || !msg.type.startsWith("cloud")) return false;
    if (msg.type === "cloudFile") {
      const d = downloads.get(msg.reqId);
      if (!d) return true;
      if (msg.error) { downloads.delete(msg.reqId); note(d.chat, "Couldn't download: " + msg.error, "warn"); return true; }
      if (msg.name) d.name = msg.name;
      if (msg.data) d.parts.push(msg.data);
      if (msg.done) { downloads.delete(msg.reqId); finishDownload(d); }
      return true;
    }
    if (msg.type === "cloudDirs" || msg.type === "cloudDone") {
      const handler = pending.get(msg.reqId);
      pending.delete(msg.reqId);
      if (handler) handler(msg.type === "cloudDirs" ? { ok: true, dirs: msg.dirs } : msg);
      return true;
    }
    return msg.type === "cloudHello";
  }

  window.StudioCloudPanel = { ready, isCloud, storeKey, showOnboarding, hideOnboarding, renderSettings, mountChip, bind, pickFolder, download, onHostMessage, ask };
})();
