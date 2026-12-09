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
  const views = new Set(); // re-render callbacks of what is on screen
  const rerender = () => { for (const fn of views) { try { fn(); } catch (e) { console.error("[Studio cloud]", e); } } };


  // Cloud chats used to live in their own list (rkChatV2Cloud, when cloud was a mode). They move
  // into the one list, marked where: "cloud"; chats that never got a reply are left behind (a
  // cloud that could not start made a new empty chat on each try). Safe to run twice at once:
  // tabs are matched by id.
  function mergeCloudChats(done) {
    chrome.storage.local.get(["rkChatV2", "rkChatV2Cloud"], (d) => {
      void chrome.runtime.lastError;
      const old = d?.rkChatV2Cloud;
      if (!old) { done(); return; }
      const prefs = d?.rkChatV2 || {};
      const tabs = [...(prefs.tabs || [])];
      const have = new Set(tabs.map((t) => t?.id));
      for (const t of old.tabs || []) {
        if (!t?.id || have.has(t.id) || !(t.sessionId || String(t.draft || "").trim())) continue;
        tabs.push({ ...t, where: "cloud" });
      }
      chrome.storage.local.set({ rkChatV2: { ...prefs, tabs } }, () => {
        void chrome.runtime.lastError;
        chrome.storage.local.remove("rkChatV2Cloud", () => { void chrome.runtime.lastError; done(); });
      });
    });
  }
  const ready = new Promise((resolve) => {
    try {
      chrome.storage.local.get([STATE_KEY, AUTH_KEY], (d) => {
        state = d?.[STATE_KEY] || {};
        signedIn = !!d?.[AUTH_KEY]?.accessToken;
        const finish = () => mergeCloudChats(resolve);
        if (chrome.storage.session?.get) chrome.storage.session.get([STATUS_KEY], (s) => { status = s?.[STATUS_KEY] || {}; finish(); });
        else finish();
      });
    } catch (_) { resolve(); }
  });
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && changes[STATE_KEY]) {
        // The saved state has no sizes or region (only the worker's answer does): keep them, or
        // the size picker and Settings → Cloud lose their numbers on the next save.
        state = { sizes: state.sizes, defaultSize: state.defaultSize, region: state.region, ...(changes[STATE_KEY].newValue || {}) };
        rerender();
      }
      if (area === "local" && changes[AUTH_KEY]) { signedIn = !!changes[AUTH_KEY].newValue?.accessToken; rerender(); }
      if (area === "session" && changes[STATUS_KEY]) { status = changes[STATUS_KEY].newValue || {}; rerender(); }
    });
  } catch (_) {}

  // The cloud is usable (signed in with Lizard). Chats on this computer and in the cloud share
  // one list; each chat's `where` says which host runs it.
  const isCloud = () => signedIn;
  const storeKey = () => "rkChatV2";
  // The cloud's own state: connected, setting up, paused, an error, or a screen that needs the user.
  const cloudPhase = () => status.phase || "";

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
  // An app whose chats all run in its cloud (cloud.js __STUDIO_CLOUD__.cloudOnly, Lizard Bot):
  // nothing to install on this computer, so the cloud's screens show even before sign-in.
  const CLOUD_ONLY = !!globalThis.__STUDIO_CLOUD__?.cloudOnly;
  const dashboardURL = () => state.workspaceSlug && state.projectSlug ? `https://lizard.build/${state.workspaceSlug}/${state.projectSlug}` : "https://lizard.build";

  // ---- busy buttons and errors -----------------------------------------------------
  let lastError = "";
  async function run(action, extra, btn) {
    if (btn) { btn.disabled = true; btn.classList.add("cloud-busy"); }
    const result = await ask(action, extra);
    if (btn) { btn.disabled = false; btn.classList.remove("cloud-busy"); }
    // Closing the sign-in tab is not an error.
    lastError = result?.ok || result?.code === "SIGN_IN_CANCELLED" ? "" : result?.error || "Something went wrong.";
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
    drawCloud(box, obLocal);
  }
  // The cloud's screens (sign-in, size and plan, setup, paused, errors) in `box`. `local` is the
  // way back to this computer: { label, onClick }, or null when there is none.
  function drawCloud(box, local) {
    box.replaceChildren();
    const content = h("div", "cloud-ob-content");
    const actions = h("div", "cloud-ob-actions");
    box.append(content, actions);
    const useLocal = () => local ? button("cloud-link", local.label, (e) => local.onClick(e)) : document.createTextNode("");
    const errorLine = () => { if (lastError) content.appendChild(h("div", "cloud-note err", lastError)); };
    const phase = status.phase;
    if (!signedIn) {
      content.appendChild(card("This chat runs in the cloud", globalThis.__STUDIO_CLOUD__?.signInText
        || "Sign in with Lizard to run it. A Lizard sandbox runs the agent; it still reads, clicks and types in this browser, and keeps working while your laptop sleeps."));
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
      content.appendChild(card("Cloud chats are open elsewhere", state.takenBy === "mac"
        ? "Lizard Bot on your Mac took over your cloud sandbox. Take it back to continue here."
        : "Another browser window took over your cloud sandbox. Take it back to continue here."));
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
      content.appendChild(card("Sandbox paused", "It wakes when you send a message, or now with Wake. You pay only for its disk while it sleeps."));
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
  // Called by chat.js when no host is ready. The cloud's screens take the whole panel only when
  // this computer has no helper and the user signed in with Lizard (the cloud is the host then);
  // otherwise it is the install screen, with the cloud offered next to it.
  let obLocal = null;
  function showOnboarding(root, { localHelper = true, onLocal = null } = {}) {
    obRoot = root;
    if (!CLOUD_ONLY && (!signedIn || localHelper)) {
      root.classList.remove("cloud-mode");
      if (!signedIn) decorateLocalOnboarding(root);
      return false;
    }
    obLocal = onLocal && !CLOUD_ONLY ? { label: "Install the helper on this computer instead", onClick: onLocal } : null;
    root.classList.add("cloud-mode");
    views.add(renderOnboarding);
    refresh();
    renderOnboarding();
    return true;
  }
  function hideOnboarding() { views.delete(renderOnboarding); }

  // A cloud chat whose cloud is not up (signed out, a size or plan to pick, setting up, paused,
  // an error): the cloud's screens over that chat's messages only, so the chat list and the
  // chats on this computer stay usable. chat.js calls sync(chat) whenever the active chat changes.
  function mountGate(stack, { onLocal, wake, canLocal = () => true }) {
    const gate = h("div", "cloud-gate hidden");
    const box = h("div", "cloud-ob");
    gate.appendChild(box);
    stack.appendChild(gate);
    let current = null;
    // Connecting and reconnecting usually take a moment: the screen waits QUIET_MS before it
    // covers the chat, so a short blip goes unseen. Waking, errors and anything the user must
    // act on (a size, a plan, sign-in) show at once.
    const QUIET_MS = 4000;
    let quietSince = 0, quietTimer = 0;
    const paint = () => {
      const chat = current;
      const phase = cloudPhase();
      let show = !!chat && chat.where === "cloud" && (!signedIn || phase !== "connected");
      // Every connect passes through "setup" (it checks the sandbox step by step), even when the
      // sandbox is already up; real setup takes longer than QUIET_MS and still shows.
      const quiet = signedIn && ["", "idle", "connecting", "reconnecting", "setup"].includes(phase);
      // An idle cloud (nothing asked for it yet) is asked to connect, shown or not.
      if (chat && chat.where === "cloud" && signedIn && ["", "idle"].includes(phase)) wake();
      if (show && quiet) {
        if (!quietSince) quietSince = Date.now();
        const left = QUIET_MS - (Date.now() - quietSince);
        if (left > 0) {
          show = false;
          clearTimeout(quietTimer);
          quietTimer = setTimeout(paint, left + 50);
        }
      } else quietSince = 0;
      gate.classList.toggle("hidden", !show);
      if (!show) return;
      drawCloud(box, onLocal && canLocal() ? { label: "Run this chat on this computer", onClick: () => onLocal(chat) } : null);
    };
    views.add(paint);
    return { sync(chat) { current = chat; paint(); } };
  }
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
      if (!r?.ok && r?.error && r.code !== "SIGN_IN_CANCELLED") alertNote(content, r.error);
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
      s.appendChild(h("p", "cloud-sub", "Run chats in a Lizard sandbox next to the ones on this computer. Cloud chats still read, click and type in this browser, and keep working while your laptop sleeps. Sign in or sign up with Lizard; Studio sets up the rest."));
      const row = h("div", "cloud-actions");
      row.appendChild(button("cloud-btn small", "Sign in with Lizard", (e) => run("signIn", {}, e.currentTarget), CLOUD_SVG(14)));
      s.appendChild(row);
      return;
    }

    if (!CLOUD_ONLY) {
      const where = section("Cloud chats");
      where.appendChild(h("p", "cloud-sub", "Cloud chats sit in the same list as chats on this computer. To run a chat in the cloud, pick a folder under \u201cIn the cloud\u201d in its folder menu."));
    }

    const acct = section("Account");
    kv(acct, "Signed in as", state.user?.username || "Lizard account");
    const link = h("a", "cloud-a", globalThis.__STUDIO_CLOUD__?.name || "Lizard Studio");
    link.href = dashboardURL(); link.target = "_blank"; link.rel = "noopener noreferrer";
    link.insertAdjacentHTML("beforeend", " " + I("window-open", 12));
    kv(acct, "Workspace", link);
    if (planLabel()) kv(acct, "Plan", planLabel());
    // An app that can also run on another cloud says so here (__STUDIO_CLOUD__.cloudChoice:
    // Lizard Bot, on its own cloud or on its owner's Lizard Studio cloud). The app reloads the panel.
    const choice = globalThis.__STUDIO_CLOUD__?.cloudChoice;
    if (choice) toggle(acct, choice.label, choice.sub || "", !!choice.on, (on) => choice.set(on));

    const sb = section("Sandbox");
    const phase = status.phase;
    const statusText = phase === "connected" ? "Running" : phase === "paused" ? "Paused" : phase === "waking" ? "Waking" : phase === "setup" ? "Setting up"
      : phase === "error" ? "Error" : phase === "takenOver" ? (state.takenBy === "mac" ? "In Lizard Bot" : "In another window") : state.sandboxId ? "Not connected" : "Not created yet";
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
    toggle(br, globalThis.__STUDIO_CLOUD__?.browserLabel || "Cloud chats can use this browser", "Read pages, click and type in your tabs. Off: browser tools answer with an error.",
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
    if (!signedIn) return;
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
    if (!post({ ...msg, reqId, where: "cloud" })) { pending.delete(reqId); handler({ ok: false, error: "Not connected to the cloud." }); }
    return reqId;
  }
  function closeMenus() { document.querySelectorAll(".cloud-menu").forEach((m) => m.remove()); }
  // `local`: { pick, recent, apply } when this computer has the helper. The place a folder is
  // picked in is where the chat runs.
  function pickFolder(chat, { apply, manual, anchor, local = null }) {
    closeMenus();
    const menu = h("div", "cloud-menu branch-menu");
    const list = h("div", "cloud-menu-list");
    list.appendChild(h("div", "cloud-menu-empty", cloudPhase() === "connected" ? "Loading…" : "Connecting to the cloud…"));
    const item = (iconHTML, label, sub, onClick, current) => {
      const b = h("button", "branch-item" + (current ? " current" : ""));
      b.type = "button";
      const ic = h("span", "branch-item-ic"); ic.innerHTML = iconHTML;
      b.append(ic, h("span", "branch-item-name", label));
      if (sub) b.appendChild(h("span", "cloud-menu-sub", sub));
      b.addEventListener("click", (e) => { e.stopPropagation(); onClick(); });
      return b;
    };
    if (local) {
      menu.appendChild(h("div", "branch-head", "This computer"));
      const here = h("div", "cloud-menu-list");
      const name = (p) => String(p).replace(/\/+$/, "").split("/").pop() || p;
      if (local.recent) here.appendChild(item(I("folder", 14), name(local.recent), local.recent.replace(/^\/Users\/[^/]+/, "~"),
        () => { closeMenus(); local.apply(local.recent); }, chat.where !== "cloud" && chat.cwd === local.recent));
      here.appendChild(item(I("folder", 14), "Choose a folder…", "", () => { closeMenus(); local.pick(); }));
      menu.appendChild(here);
    }
    const cloudHead = h("div", "branch-head");
    cloudHead.innerHTML = CLOUD_SVG(12) + " <span>In the cloud</span>";
    menu.appendChild(cloudHead);
    menu.appendChild(list);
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
    menu.style.left = Math.max(8, Math.min(a.left, window.innerWidth - menu.offsetWidth - 8)) + "px";
    // Above the chip when it fits (the composer's chip), else below it (the empty chat's chip).
    if (a.top - 6 >= menu.offsetHeight + 8 || a.top > window.innerHeight / 2) {
      menu.style.bottom = Math.max(8, window.innerHeight - a.top + 6) + "px";
      menu.style.maxHeight = Math.max(160, a.top - 14) + "px";
    } else {
      menu.style.top = (a.bottom + 6) + "px";
      menu.style.maxHeight = Math.max(160, window.innerHeight - a.bottom - 14) + "px";
    }
    setTimeout(() => document.addEventListener("click", function off(e) { if (!menu.contains(e.target)) { closeMenus(); document.removeEventListener("click", off); } }), 0);
    request({ type: "cloudListDirs" }, (r) => {
      list.replaceChildren();
      const dirs = r.dirs || [];
      list.appendChild(item(I("folder", 14), "workspace", "/workspace", () => { closeMenus(); apply("/workspace"); }, chat.where === "cloud" && chat.cwd === "/workspace"));
      for (const d of dirs) list.appendChild(item(I("folder", 14), d.name, d.git ? "git" : "", () => { closeMenus(); apply(d.path); }, chat.where === "cloud" && chat.cwd === d.path));
    });
    return true;
  }

  // ---- moving a chat here from this computer ---------------------------------------------
  // The helper on this computer packs the chat's folder and saved session into one .tar.gz
  // (exportChat, host v44+). The panel reads it in chunks and hands them to the bridge (v4+),
  // a few at a time, and the bridge unpacks it into /workspace and answers with the chat's new
  // folder. A bridge too old to know the request never answers: OLD_BRIDGE says what to do.
  const MOVE_CHUNK = 512 * 1024;
  const MOVE_LANES = 6;
  const MOVE_WAIT_MS = 30000;
  const MOVE_WAKE_MS = 4 * 60 * 1000;
  const MOVE_UNPACK_MS = 15 * 60 * 1000;
  const OLD_BRIDGE = "The cloud runs an older Lizard Studio. Pause it in Settings → Cloud, then move the chat again: it updates as it wakes.";
  const localWaiting = new Map(); // "requestId" or "requestId@offset" -> message handler
  const cancelled = () => Object.assign(new Error("Cancelled."), { cancelled: true });
  // `promise`, or a cancel as soon as `signal` aborts.
  function abortable(promise, signal) {
    if (!signal) return promise;
    return new Promise((resolve, reject) => {
      if (signal.aborted) { reject(cancelled()); return; }
      const stop = () => reject(cancelled());
      signal.addEventListener("abort", stop, { once: true });
      promise.then((v) => { signal.removeEventListener("abort", stop); resolve(v); },
        (e) => { signal.removeEventListener("abort", stop); reject(e); });
    });
  }
  // One request to the bridge; fails with `late` when no answer comes in `ms`.
  const LATE = "The cloud stopped answering.";
  function cloudAsk(msg, ms = MOVE_WAIT_MS, late = LATE) {
    return new Promise((resolve, reject) => {
      let reqId = null;
      const timer = setTimeout(() => { pending.delete(reqId); reject(new Error(typeof late === "function" ? late() : late)); }, ms);
      reqId = request(msg, (r) => {
        clearTimeout(timer);
        if (r.ok === false || r.error) reject(new Error(r.error || "The cloud refused."));
        else resolve(r);
      });
    });
  }
  // Waits for the cloud to connect, waking it when it sleeps.
  function cloudAwake(ms = MOVE_WAKE_MS) {
    return new Promise((resolve, reject) => {
      const since = Date.now();
      const check = () => {
        const phase = cloudPhase();
        if (phase === "connected") return resolve();
        if (["signedOut", "chooseSize", "takenOver"].includes(phase) || phase === "error" && Date.now() - since > 15000) {
          return reject(new Error(status.message || "The cloud isn't available. Open Settings → Cloud."));
        }
        if (Date.now() - since > ms) return reject(new Error("The cloud didn't wake up. Try again in a minute."));
        setTimeout(check, 500);
      };
      post({ type: "cloudConnect", where: "cloud" });
      check();
    });
  }
  // The helper packs the chat. `progress` hears it count the files ({ step: "count", files,
  // bytes }), then write them ({ step: "pack", files, bytes, total }).
  function packChat(requestId, chat, progress) {
    return new Promise((resolve, reject) => {
      let timer = null;
      const quiet = () => {
        clearTimeout(timer);
        timer = setTimeout(() => { localWaiting.delete(requestId); reject(new Error("The helper on this computer stopped answering.")); }, 60000);
      };
      localWaiting.set(requestId, (msg) => {
        if (!msg.done) {
          quiet();
          progress({ step: msg.phase === "pack" ? "pack" : "count", files: msg.files || 0, bytes: msg.bytes || 0, total: msg.total || 0 });
          return;
        }
        clearTimeout(timer);
        localWaiting.delete(requestId);
        if (msg.ok) resolve(msg); else reject(new Error(msg.error || "Couldn't pack the chat."));
      });
      quiet();
      if (!post({ type: "exportChat", requestId, where: "local", agent: chat.agent, sessionId: chat.sessionId, cwd: chat.cwd })) {
        clearTimeout(timer);
        localWaiting.delete(requestId);
        reject(new Error("The helper on this computer isn't running."));
      }
    });
  }
  function packedChunk(requestId, offset) {
    return new Promise((resolve, reject) => {
      const key = requestId + "@" + offset;
      const timer = setTimeout(() => { localWaiting.delete(key); reject(new Error("The helper on this computer stopped answering.")); }, MOVE_WAIT_MS);
      localWaiting.set(key, (msg) => {
        clearTimeout(timer);
        localWaiting.delete(key);
        if (msg.error) reject(new Error(msg.error)); else resolve(msg);
      });
      if (!post({ type: "exportChatRead", requestId, offset, where: "local" })) {
        clearTimeout(timer);
        localWaiting.delete(key);
        reject(new Error("The helper on this computer isn't running."));
      }
    });
  }
  // chat: { agent, sessionId, cwd } on this computer. Resolves to { path, cwd } in the cloud.
  // `progress` hears { step: "count" | "pack" | "upload" | "unpack", files?, bytes?, total?,
  // sent?, size? }. An abort of `signal` cancels it (an error with `cancelled`) until the
  // bridge starts unpacking; from then on the move finishes.
  async function moveChat(chat, progress = () => {}, signal = null) {
    const requestId = newReq();
    let uploadId = null;
    try {
      progress({ step: "count", files: 0, bytes: 0 });
      // The cloud wakes while the folder is packed.
      const [packed] = await abortable(Promise.all([packChat(requestId, chat, progress), cloudAwake()]), signal);
      const size = packed.size;
      progress({ step: "upload", sent: 0, size });
      // Silence from a connected cloud means a bridge that doesn't know the request.
      const silence = () => (cloudPhase() === "connected" ? OLD_BRIDGE : LATE);
      // A v4 bridge takes 1 GB at most and says "Bad upload size." to more: it needs the update too.
      const started = cloudAsk({ type: "cloudUploadStart", size, bytes: packed.bytes }, MOVE_WAIT_MS, silence)
        .catch((e) => { throw /^Bad upload size/.test(e.message) ? new Error(OLD_BRIDGE) : e; });
      uploadId = (await abortable(started, signal)).uploadId;
      let next = 0, sent = 0, failed = null;
      signal?.addEventListener("abort", () => { failed = failed || cancelled(); }, { once: true });
      const lane = async () => {
        while (next < size && !failed) {
          const offset = next;
          next += MOVE_CHUNK;
          try {
            const chunk = await packedChunk(requestId, offset);
            await cloudAsk({ type: "cloudUploadPart", uploadId, offset, data: chunk.data });
            sent += chunk.n;
            progress({ step: "upload", sent, size });
          } catch (e) { failed = failed || e; }
        }
      };
      await abortable(Promise.all(Array.from({ length: MOVE_LANES }, lane)), signal);
      if (failed) throw failed;
      progress({ step: "unpack" });
      const placed = await cloudAsk({ type: "cloudMoveIn", uploadId }, MOVE_UNPACK_MS);
      uploadId = null; // the bridge dropped it
      return { path: placed.path, cwd: placed.cwd, files: packed.files, bytes: packed.bytes, git: packed.git };
    } finally {
      post({ type: "exportChatDone", requestId, where: "local" });
      if (uploadId) post({ type: "cloudUploadCancel", uploadId, where: "cloud" });
    }
  }

  // ---- the sandbox's load (chat.js's usage popover) -----------------------------------------
  // CPU, memory and /workspace's disk as the bridge (v3+) reads them. Asked only while the cloud
  // is connected, so an open popover never wakes a paused sandbox. An older bridge never answers:
  // after LOAD_WAIT_MS the popover says so instead of loading for good.
  const LOAD_WAIT_MS = 6000;
  const LOAD_FRESH_MS = 15000;
  let load = null, loadAt = 0, loadError = "", loadAsked = 0;
  // { load } to draw, { note } to say why there is none, or {} while the first answer is on its way.
  function sandboxLoad() {
    const phase = cloudPhase();
    if (phase === "paused") return { note: "Paused" };
    if (phase !== "connected") return { note: "Not connected" };
    if (load && Date.now() - loadAt < LOAD_FRESH_MS) return { load };
    return loadError ? { note: loadError } : {};
  }
  function askSandboxLoad(onChange) {
    if (cloudPhase() !== "connected") { onChange(); return; }
    if (loadAsked) return;
    const asked = loadAsked = Date.now();
    const timer = setTimeout(() => {
      if (loadAsked !== asked) return;
      loadAsked = 0;
      pending.delete(reqId);
      loadError = "Load unavailable";
      onChange();
    }, LOAD_WAIT_MS);
    const reqId = request({ type: "cloudStats" }, (r) => {
      clearTimeout(timer);
      loadAsked = 0;
      if (r.ok === false || r.error) loadError = r.error || "Load unavailable";
      else { load = r; loadAt = Date.now(); loadError = ""; }
      onChange();
    });
  }

  // ---- downloads -------------------------------------------------------------------------
  const downloads = new Map(); // reqId -> { parts, name, chat }
  function download(path, cwd, chat) {
    const full = path.startsWith("/") ? path : (cwd || "/workspace").replace(/\/$/, "") + "/" + path.replace(/^\.\//, "");
    const reqId = newReq();
    downloads.set(reqId, { parts: [], name: full.split("/").pop(), chat });
    if (!post({ type: "cloudReadFile", reqId, path: full, where: "cloud" })) { downloads.delete(reqId); note(chat, "Not connected to the cloud.", "warn"); return; }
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
    // The helper on this computer packing a chat for moveChat.
    if (msg && (msg.type === "chatExport" || msg.type === "chatExportChunk")) {
      localWaiting.get(msg.type === "chatExport" ? msg.requestId : msg.requestId + "@" + msg.offset)?.(msg);
      return true;
    }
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
    if (msg.type === "cloudDirs" || msg.type === "cloudDone" || msg.type === "cloudStats") {
      const handler = pending.get(msg.reqId);
      pending.delete(msg.reqId);
      if (handler) handler(msg.type === "cloudDirs" ? { ok: true, dirs: msg.dirs } : msg);
      return true;
    }
    return msg.type === "cloudHello";
  }

  window.StudioCloudPanel = { ready, isCloud, storeKey, showOnboarding, hideOnboarding, mountGate, cloudPhase, renderSettings, mountChip, bind, pickFolder, download, onHostMessage, ask, sandboxLoad, askSandboxLoad, moveChat };
})();
