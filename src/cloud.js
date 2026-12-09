"use strict";
// Lizard Studio cloud mode, worker side (see docs/cloud-mode.md).
//
// In cloud mode the Studio host runs in one sandbox on Lizard instead of on this
// computer. This file signs the user in with Lizard (OAuth + PKCE), sets the cloud up
// (workspace and project "Lizard Studio", a persistent volume, the sandbox), keeps it
// running, and hands session-runtime.js a port that looks like chrome.runtime's native
// port but talks to the sandbox's bridge over a WebSocket. Browser tools still run here,
// in this browser: the host's `browser` requests arrive on that port like any other.
//
// Exposes globalThis.StudioCloud.
(function () {
  const API = "https://lizard.build";
  const CLIENT_ID = "https://lizard.build/studio/oauth/client.json";
  const REGION = "us-east-1";
  // Another app on this panel runs its own cloud with it (Lizard Bot, the Mac app): it sets
  // globalThis.__STUDIO_CLOUD__ before this file loads. Unset, everything is Lizard Studio's.
  //   name, volume       workspace and project name, volume name
  //   image(api)         async, the create body's image: { template } or { snapshotId }
  //   setupScript(id, api, call)  async, the script that installs and starts its host (@@KEY@@)
  //   bridgePort, bridgePath, client, hostLabel, metadata
  //   cloudOnly, signInText, browserLabel   the panel's place chip, first screen and texts (cloud-panel.js)
  const CONFIG = globalThis.__STUDIO_CLOUD__ || {};
  const NAME = CONFIG.name || globalThis.__STUDIO_CLOUD_NAME__ || "Lizard Studio";
  const VOLUME = CONFIG.volume || "studio-data";
  const VOLUME_GB = 50;
  const TEMPLATE = "claude";
  const BRIDGE_PORT = CONFIG.bridgePort || 8789;
  const BRIDGE_PATH = CONFIG.bridgePath || "/studio";
  const HOST_LABEL = CONFIG.hostLabel || "Studio host";
  const LIFETIME_MS = 2 * 3600 * 1000;
  const PING_MS = 20000;
  // A bridge takes the WebSocket in well under a second. Left alone, Chrome waits 4 minutes for a
  // handshake nobody answers (a sandbox asleep or waking, a laptop just back on the network).
  const OPEN_MS = 15000;
  const HOST_PKG = "@lizard-build/lizard-studio-host";
  const STATE_KEY = "studioCloud";
  const AUTH_KEY = "studioCloudAuth";
  const STATUS_KEY = "studioCloudStatus";
  // Sandbox sizes a Studio sandbox may use. Nano and Mini take no volume or are too
  // small for Claude Code next to a dev server. Prices: $0.0162 per unit-hour.
  const SIZES = {
    small: { label: "Small", cpus: 2, memoryGb: 4, perHour: 0.0162 },
    medium: { label: "Medium", cpus: 4, memoryGb: 8, perHour: 0.0324 },
    large: { label: "Large", cpus: 8, memoryGb: 16, perHour: 0.0648 },
    big: { label: "Big", cpus: 16, memoryGb: 32, perHour: 0.1296 },
  };
  const DEFAULT_SIZE = "big";

  let state = {};
  let auth = null;
  let loaded = false;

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
    chrome.storage.local.get([STATE_KEY, AUTH_KEY], (data) => {
      void chrome.runtime.lastError;
      state = data?.[STATE_KEY] || {};
      auth = data?.[AUTH_KEY] || null;
      mergeCloudChats(() => { loaded = true; resolve(); });
    });
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes[STATE_KEY]) state = changes[STATE_KEY].newValue || {};
    if (changes[AUTH_KEY]) auth = changes[AUTH_KEY].newValue || null;
  });

  function saveState(patch) {
    state = { ...state, ...patch };
    for (const k of Object.keys(state)) if (state[k] === undefined) delete state[k];
    return new Promise((resolve) => chrome.storage.local.set({ [STATE_KEY]: state }, () => { void chrome.runtime.lastError; resolve(); }));
  }
  function saveAuth(value) {
    auth = value;
    return new Promise((resolve) => {
      if (value) chrome.storage.local.set({ [AUTH_KEY]: value }, () => { void chrome.runtime.lastError; resolve(); });
      else chrome.storage.local.remove(AUTH_KEY, () => { void chrome.runtime.lastError; resolve(); });
    });
  }
  let status = { phase: "idle" };
  function setStatus(next) {
    status = { ...next, at: Date.now() };
    try { chrome.storage.session.set({ [STATUS_KEY]: status }); } catch (_) {}
  }
  function step(steps, name, value, state) {
    const row = steps.find((s) => s.name === name);
    if (row) Object.assign(row, { value: value ?? row.value, state });
    setStatus({ phase: "setup", steps: steps.map((s) => ({ ...s })) });
  }

  // Cloud chats and chats on this computer share one list (rkChatV2); a chat's `where` says
  // which host runs it. isCloud(): the cloud is usable at all (signed in with Lizard).
  const isCloud = () => !!auth?.accessToken;
  const storeKey = () => "rkChatV2";
  const browserAllowed = () => state.browserAccess !== false;

  class CloudError extends Error {
    constructor(message, code, status) { super(message); this.code = code; this.status = status; }
  }

  // ---- sign-in (OAuth 2.1, authorization code + PKCE) ---------------------------------

  const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const randomText = (n) => b64url(crypto.getRandomValues(new Uint8Array(n)));
  async function tokenRequest(form) {
    const res = await fetch(API + "/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form).toString(),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) {
      throw new CloudError(data.error_description || data.error || `Lizard sign-in answered ${res.status}`, data.error || "TOKEN_FAILED", res.status);
    }
    return { accessToken: data.access_token, refreshToken: data.refresh_token || null, expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000 };
  }
  // Sign-in runs in an ordinary tab. chrome.identity.launchWebAuthFlow opened a popup window
  // that Chrome keeps hidden until the first page loads: people never saw it, the button spun
  // forever, and every later click failed with "Only one web auth flow is allowed at a time"
  // until Chrome restarted. The tab ends on the redirect URI (no page answers there); the
  // worker reads the code from the tab's URL and closes the tab. The flow sits in
  // storage.session, so a worker restarted mid-sign-in still finishes it.
  const SIGN_IN_KEY = "studioCloudSignIn";
  let signInFlow = null; // { tabId, redirect, verifier, state }
  let signInWait = null; // the signIn() call waiting on that tab: { tabId, resolve, reject }
  const signInLoaded = new Promise((resolve) => {
    try {
      chrome.storage.session.get(SIGN_IN_KEY, (d) => { void chrome.runtime.lastError; signInFlow = d?.[SIGN_IN_KEY] || null; resolve(); });
    } catch (_) { resolve(); }
  });
  function saveSignInFlow(value) {
    signInFlow = value;
    return new Promise((resolve) => {
      try {
        if (value) chrome.storage.session.set({ [SIGN_IN_KEY]: value }, () => { void chrome.runtime.lastError; resolve(); });
        else chrome.storage.session.remove(SIGN_IN_KEY, () => { void chrome.runtime.lastError; resolve(); });
      } catch (_) { resolve(); }
    });
  }
  const signInCancelled = () => new CloudError("Sign-in was cancelled.", "SIGN_IN_CANCELLED");
  function settleSignIn(tabId, error, me) {
    const wait = signInWait;
    if (!wait || wait.tabId !== tabId) return;
    signInWait = null;
    if (error) wait.reject(error); else wait.resolve(me);
  }

  async function signIn() {
    await ready;
    await signInLoaded;
    // Another click starts over: the old tab closes and its call ends quietly.
    if (signInFlow) {
      const old = signInFlow.tabId;
      await saveSignInFlow(null);
      settleSignIn(old, signInCancelled());
      chrome.tabs.remove(old).catch(() => {});
    }
    const redirect = chrome.identity.getRedirectURL();
    const verifier = randomText(48);
    const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    const st = randomText(16);
    const url = API + "/oauth/authorize?" + new URLSearchParams({
      response_type: "code", client_id: CLIENT_ID, redirect_uri: redirect, state: st,
      code_challenge: challenge, code_challenge_method: "S256", scope: "mcp",
    });
    const tab = await chrome.tabs.create({ url });
    const done = new Promise((resolve, reject) => { signInWait = { tabId: tab.id, resolve, reject }; });
    await saveSignInFlow({ tabId: tab.id, redirect, verifier, state: st });
    return done;
  }
  async function completeSignIn(back, flow) {
    await ready;
    const u = new URL(back);
    if (u.searchParams.get("error") === "access_denied") throw signInCancelled();
    if (u.searchParams.get("error")) throw new CloudError(u.searchParams.get("error_description") || u.searchParams.get("error"), "SIGN_IN_FAILED");
    if (u.searchParams.get("state") !== flow.state) throw new CloudError("Sign-in came back for another request. Try again.", "SIGN_IN_FAILED");
    const code = u.searchParams.get("code");
    if (!code) throw new CloudError("Lizard sent no sign-in code. Try again.", "SIGN_IN_FAILED");
    await saveAuth(await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: flow.redirect, client_id: CLIENT_ID, code_verifier: flow.verifier }));
    const me = await api("GET", "/api/auth/me");
    await saveState({ mode: "cloud", user: { id: me.id, username: me.username || me.githubLogin || "" }, takenOver: undefined, error: undefined });
    return me;
  }
  // The sign-in tab reached the redirect URI, or closed. Top-level listeners wake the worker.
  async function signInTabMoved(tabId, back) {
    await signInLoaded;
    const flow = signInFlow;
    if (!flow || flow.tabId !== tabId || !back.startsWith(flow.redirect)) return;
    await saveSignInFlow(null);
    chrome.tabs.remove(tabId).catch(() => {});
    try { settleSignIn(tabId, null, await completeSignIn(back, flow)); }
    catch (e) { settleSignIn(tabId, e); }
  }
  async function signInTabClosed(tabId) {
    await signInLoaded;
    if (signInFlow?.tabId !== tabId) return;
    await saveSignInFlow(null);
    settleSignIn(tabId, signInCancelled());
  }
  chrome.tabs.onUpdated.addListener((tabId, info) => { if (info.url) signInTabMoved(tabId, info.url); });
  chrome.tabs.onRemoved.addListener((tabId) => { signInTabClosed(tabId); });

  // Refresh tokens rotate, and sending a used one revokes the whole chain: only one
  // refresh may be in flight, and only the worker refreshes.
  let refreshing = null;
  async function accessToken({ force = false } = {}) {
    if (!auth?.accessToken) throw new CloudError("Sign in with Lizard to use the cloud.", "SIGNED_OUT", 401);
    if (!force && (!auth.expiresAt || auth.expiresAt - 60000 > Date.now())) return auth.accessToken;
    if (!auth.refreshToken) {
      if (!force && auth.expiresAt > Date.now()) return auth.accessToken;
      await saveAuth(null);
      throw new CloudError("Your Lizard sign-in expired. Sign in again.", "SIGNED_OUT", 401);
    }
    if (!refreshing) {
      const used = auth.refreshToken;
      refreshing = tokenRequest({ grant_type: "refresh_token", refresh_token: used, client_id: CLIENT_ID })
        .then((next) => saveAuth({ ...next, refreshToken: next.refreshToken || used }))
        .catch(async (e) => {
          if (e.status === 400 || e.status === 401) {
            await saveAuth(null);
            throw new CloudError("Your Lizard sign-in expired. Sign in again.", "SIGNED_OUT", 401);
          }
          throw e;
        })
        .finally(() => { refreshing = null; });
    }
    await refreshing;
    return auth.accessToken;
  }

  async function api(method, path, body, { timeoutMs = 60000, retried = false } = {}) {
    const token = await accessToken();
    let res;
    try {
      res = await fetch(API + path, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new CloudError(e.name === "TimeoutError" ? "Lizard took too long to answer." : "Can't reach Lizard. Check your connection.", "NETWORK");
    }
    if (res.status === 401 && !retried && auth?.refreshToken) {
      await accessToken({ force: true });
      return api(method, path, body, { timeoutMs, retried: true });
    }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (_) {}
    if (!res.ok) {
      if (res.status === 401) { await saveAuth(null); }
      const message = (data && (data.message || data.error_description || (typeof data.error === "string" && data.error.length > 3 ? data.error : ""))) || `Lizard answered ${res.status}`;
      throw new CloudError(message, (data && (data.code || data.error)) || "HTTP_" + res.status, res.status);
    }
    return data;
  }

  // ---- the cloud: workspace, project, volume, sandbox ----------------------------------

  async function ensureWorkspace() {
    const list = await api("GET", "/api/workspaces");
    const all = Array.isArray(list) ? list : list?.workspaces || [];
    let ws = all.find((w) => w.id === state.workspaceId)
      || all.find((w) => w.name === NAME && (!state.user?.id || w.ownerId === state.user.id || w.owner_id === state.user.id));
    if (!ws) ws = await api("POST", "/api/workspaces", { name: NAME });
    await saveState({ workspaceId: ws.id, workspaceSlug: ws.slug || state.workspaceSlug });
    return ws;
  }
  async function ensureProject(workspaceId) {
    const list = await api("GET", "/api/projects");
    const all = Array.isArray(list) ? list : list?.projects || [];
    let p = all.find((x) => x.id === state.projectId)
      || all.find((x) => x.name === NAME && (x.workspaceId || x.workspace_id) === workspaceId);
    if (!p) p = await api("POST", "/api/projects", { name: NAME, workspaceId });
    await saveState({ projectId: p.id, projectSlug: p.slug || state.projectSlug });
    return p;
  }
  async function ensureVolume(projectId) {
    const v = await api("POST", `/api/projects/${projectId}/volumes`, { name: VOLUME, sizeGb: VOLUME_GB, getOrCreate: true, region: REGION });
    await saveState({ volumeId: v?.id || state.volumeId, volumeGb: v?.sizeGb || v?.size_gb || VOLUME_GB });
    return v;
  }
  async function sandboxInfo(id) {
    if (!id) return null;
    try {
      const sb = await api("GET", `/api/sandboxes/${id}`);
      if (!sb || sb.deletedAt || ["deleted", "stopped", "terminated"].includes(sb.status)) return null;
      return sb;
    } catch (e) {
      if (e.status === 404 || e.status === 410) return null;
      throw e;
    }
  }
  // The host sandbox this account already runs for this cloud (another browser, or the Mac app on
  // the same cloud), when this client has no record of one: use it, rather than make a second
  // sandbox that waits for the same volume. Found by the project's name and the sandbox's mark.
  // Only for an app that asks for it (CONFIG.adoptHost: Lizard Bot on its owner's Studio cloud).
  const HOST_MARK = CONFIG.metadata || { lizardStudio: "host" };
  async function adoptHost() {
    const list = await api("GET", "/api/projects").catch(() => null);
    const projects = (Array.isArray(list) ? list : list?.projects || []).filter((p) => p.name === NAME
      && (!state.user?.id || !p.ownerId || p.ownerId === state.user.id));
    for (const p of projects) {
      const boxes = await api("GET", `/api/projects/${p.id}/sandboxes`).catch(() => []);
      for (const b of Array.isArray(boxes) ? boxes : boxes?.sandboxes || []) {
        if (!["running", "paused", "pausing", "resuming"].includes(b.status)) continue;
        const sb = await sandboxInfo(b.id).catch(() => null);
        const meta = sb?.metadata || {};
        if (!sb || !Object.entries(HOST_MARK).every(([k, v]) => meta[k] === v)) continue;
        const wsId = p.workspaceId || p.workspace_id;
        const all = await api("GET", "/api/workspaces").catch(() => []);
        const ws = (Array.isArray(all) ? all : all?.workspaces || []).find((w) => w.id === wsId);
        await saveState({ workspaceId: wsId, workspaceSlug: ws?.slug || state.workspaceSlug, projectId: p.id, projectSlug: p.slug || state.projectSlug,
          sandboxId: sb.id, size: SIZES[sb.size] ? sb.size : state.size, bridgeKey: undefined, host: undefined });
        return sb;
      }
    }
    return null;
  }
  async function createSandbox(projectId) {
    const size = SIZES[state.size] ? state.size : DEFAULT_SIZE;
    const image = CONFIG.image ? await CONFIG.image(api).catch(() => null) : null;
    const body = { projectId, ...(image || { template: TEMPLATE }), size, region: REGION, timeoutMs: LIFETIME_MS, onTimeout: "pause",
      volumeName: VOLUME, withSessionKey: true, metadata: CONFIG.metadata || { lizardStudio: "host" } };
    const until = Date.now() + 7 * 60 * 1000;
    for (;;) {
      try {
        const sb = await api("POST", "/api/sandboxes", body, { timeoutMs: 180000 });
        await saveState({ sandboxId: sb.id, size, bridgeKey: undefined, host: undefined });
        return sb;
      } catch (e) {
        // A volume stays attached a few minutes after its sandbox is gone; the platform frees it.
        if (e.code === "volume_attached" && Date.now() < until) { await sleep(15000); continue; }
        // Lizard gives a sandbox its own key only for a sign-in that is not an OAuth app's, and
        // this sign-in is one: start without it (the host then keeps no lifetime of its own).
        if (e.code === "SESSION_REQUIRED" && body.withSessionKey) { delete body.withSessionKey; continue; }
        if (e.code === "TRIAL_SANDBOX_SIZE" || e.code === "TRIAL_ON_TIMEOUT_PAUSE") {
          readPlan().catch(() => {});
          throw new CloudError("This size needs Lizard Pro. Pick Small, or start Pro on lizard.build.", "NEEDS_PRO", e.status);
        }
        // No plan, or a payment is due: the size picker offers the trial or the invoice.
        if (e.status === 402) {
          readPlan().catch(() => {});
          throw new CloudError(e.message, "NEEDS_PLAN", e.status);
        }
        if (e.code === "SANDBOX_SIZE_NOT_ALLOWED") {
          readPlan().catch(() => {});
          throw new CloudError(`${SIZES[size].label} can't start: ${e.message.replace(/\.$/, "")}. Pick another size.`, "SIZE_NOT_ALLOWED", e.status);
        }
        throw e;
      }
    }
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // What the account's plan lets a Studio sandbox be, from GET /api/sandboxes/limits (the same
  // rules the platform's create applies): Enterprise has no tier limits, the trial runs only the
  // sizes in sizeLimits, other tiers cap one sandbox at maxSandboxCpus and all of them at vcpu.
  const TIER_LABELS = { trial: "Pro trial", pro: "Pro", pro_99: "Pro 5x", pro_499: "Pro 20x", topup: "Pay as you go", scale: "Pay as you go", enterprise: "Enterprise" };
  // `sub` is GET /api/billing/subscription (null when it could not be read): it says whether the
  // account has a plan at all. A token from this OAuth app can read it but not open Checkout, so
  // starting a trial or Pro happens on lizard.build (BILLING_URL) and Studio reads the plan again.
  function planFromLimits(view, sub = null) {
    let tier = String(view?.tier || "");
    const limits = view?.limits || null;
    const blocked = {};
    const subPlan = String(sub?.plan || "");
    const subStatus = String(sub?.status || "");
    let account = "active";
    if (tier === "enterprise" || subPlan === "enterprise") { account = "enterprise"; tier = "enterprise"; }
    else if (sub && (sub.pastDue || subStatus === "past_due")) account = "pastDue";
    else if (sub && (subPlan === "none" || (subPlan === "pro" && ["none", "canceled"].includes(subStatus)))) account = "none";
    else if (subPlan === "pro" && subStatus === "trialing") account = "trialing";
    if (tier !== "enterprise") {
      for (const [id, z] of Object.entries(SIZES)) {
        if (view?.sizeLimits && !(id in view.sizeLimits)) blocked[id] = "Needs Pro";
        else if (limits?.maxSandboxCpus != null && z.cpus > limits.maxSandboxCpus) blocked[id] = `Over ${limits.maxSandboxCpus} vCPU`;
        else if (limits?.vcpu != null && z.cpus > limits.vcpu) blocked[id] = `Over ${limits.vcpu} vCPU`;
      }
    }
    const proTier = sub?.tier || (subPlan === "pro" ? "pro" : "");
    let label = TIER_LABELS[tier] || "";
    if (account === "trialing") label = "Pro trial";
    else if (account === "active" && subPlan === "pro" && TIER_LABELS[proTier]) label = TIER_LABELS[proTier];
    else if (account === "none") label = "No plan";
    const trial = sub?.trial || {};
    return {
      tier, label, blocked, account, at: Date.now(),
      trialEligible: account === "none" && trial.eligible === true,
      trialDays: Number(trial.days) || null,
      trialCreditCents: Number(trial.creditCents) || null,
      trialEndsAt: Number(trial.endsAt) || null,
      priceCents: Number(sub?.priceCents) || null,
      invoiceUrl: typeof sub?.openInvoiceUrl === "string" ? sub.openInvoiceUrl : null,
    };
  }
  async function readPlan() {
    const [view, sub] = await Promise.all([
      api("GET", "/api/sandboxes/limits"),
      api("GET", "/api/billing/subscription").catch(() => null),
    ]);
    const plan = planFromLimits(view, sub);
    // An error saying the size is not on the plan goes once the plan allows that size (an older
    // Studio called the platform's volume refusal "needs Pro", and it stayed on an Enterprise screen).
    const stale = NEEDS_USER.has(state.error?.code) && state.size && !plan.blocked[state.size]
      && !(state.error.code === "NEEDS_PLAN" && ["none", "pastDue"].includes(plan.account));
    await saveState({ plan, trial: plan.tier === "trial", ...(stale ? { error: undefined } : {}) });
    if (stale && status.phase === "chooseSize") setStatus({ phase: "chooseSize", trial: plan.tier === "trial" });
    return plan;
  }
  // The largest size the plan allows, for the picker's first choice.
  function bestSize(plan) {
    const ok = Object.keys(SIZES).filter((id) => !plan?.blocked?.[id]);
    return ok.includes(DEFAULT_SIZE) ? DEFAULT_SIZE : ok[ok.length - 1] || "small";
  }
  // Errors the user has to act on (pick another size): a reconnect must not retry them, or each
  // panel reconnect starts another create that is refused again.
  const NEEDS_USER = new Set(["NEEDS_PRO", "SIZE_NOT_ALLOWED", "NEEDS_PLAN"]);

  async function waitRunning(id) {
    const until = Date.now() + 4 * 60 * 1000;
    for (;;) {
      const sb = await sandboxInfo(id);
      if (!sb) throw new CloudError("The sandbox is gone.", "SANDBOX_GONE");
      if (sb.status === "running") return sb;
      if (["crashed", "failed"].includes(sb.status)) throw new CloudError("The sandbox did not start.", "SANDBOX_DEAD");
      if (Date.now() > until) throw new CloudError("The sandbox is taking too long to start.", "SANDBOX_SLOW");
      await sleep(2000);
    }
  }
  async function exec(id, script, timeoutS = 300) {
    let r = await api("POST", `/api/sandboxes/${id}/exec`, { cmd: ["bash", "-c", script], timeoutMs: timeoutS * 1000 }, { timeoutMs: (timeoutS + 20) * 1000 });
    if (r && r.operationId && r.exitCode == null) {
      const until = Date.now() + (timeoutS + 30) * 1000;
      while (Date.now() < until) {
        await sleep(2000);
        r = await api("GET", `/api/sandboxes/${id}/exec-operations/${r.operationId}`);
        if (r && (r.exitCode != null || r.status === "done" || r.status === "failed")) break;
      }
    }
    if ((r?.exitCode ?? 0) !== 0) throw new CloudError((r?.stderr || "").trim().split("\n").slice(-3).join(" ") || `Setup exited with code ${r?.exitCode}`, "SETUP_FAILED");
    return r?.stdout || "";
  }
  // Unpacks the newest Studio host from npm in the sandbox and runs its cloud-setup.sh.
  async function runSetup(id) {
    const script = [
      "set -e",
      "t=$(mktemp -d)",
      `u=$(curl -fsSL --retry 3 -m 30 https://registry.npmjs.org/${HOST_PKG}/latest | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).dist.tarball))')`,
      'curl -fsSL --retry 3 -m 120 "$u" | tar xz -C "$t"',
      `STUDIO_HOST_PKG="$t/package" bash "$t/package/src/host/cloud-setup.sh" ensure '${id}' '${API}'`,
    ].join("\n");
    const custom = CONFIG.setupScript || globalThis.__STUDIO_SETUP_SCRIPT__;
    const out = await exec(id, custom ? await custom(id, API, api) : script, 300);
    const key = /@@KEY@@([A-Za-z0-9_-]+)/.exec(out)?.[1];
    if (!key) throw new CloudError("The sandbox didn't report its bridge key.", "SETUP_FAILED");
    const hostVersion = /@@HOST@@(\S+)/.exec(out)?.[1] || "";
    await saveState({ bridgeKey: key, hostVersion });
    return key;
  }
  async function exposeBridge(id) {
    const r = await api("POST", `/api/sandboxes/${id}/expose/${BRIDGE_PORT}`, {});
    const hostname = r.hostname || (r.url ? new URL(r.url).hostname : `${id}-${BRIDGE_PORT}.sandbox.${REGION}.onlizard.com`);
    const token = r.accessToken || (r.url ? new URL(r.url).searchParams.get("lizard_token") : "");
    await saveState({ host: { hostname, token } });
    return { hostname, token };
  }
  const bridgeURL = () => `wss://${state.host.hostname}${BRIDGE_PATH}?k=${encodeURIComponent(state.bridgeKey)}&lizard_token=${encodeURIComponent(state.host.token || "")}`
    + (CONFIG.client ? `&client=${encodeURIComponent(CONFIG.client)}` : "");

  // Makes sure the sandbox runs and the bridge answers; returns the bridge's URL.
  let ensuring = null;
  function ensure(options) {
    if (!ensuring) ensuring = doEnsure(options).finally(() => { ensuring = null; });
    return ensuring;
  }
  async function doEnsure({ setup = false } = {}) {
    await ready;
    if (!auth?.accessToken) { setStatus({ phase: "signedOut" }); throw new CloudError("Sign in with Lizard to use the cloud.", "SIGNED_OUT"); }
    // No sandbox on record: the one this cloud already has, if any, before a size is asked for.
    let adopted = null;
    if (!state.sandboxId && CONFIG.adoptHost) adopted = await adoptHost().catch(() => null);
    if (!state.size) { setStatus({ phase: "chooseSize", trial: state.trial }); throw new CloudError("Pick a sandbox size.", "CHOOSE_SIZE"); }
    // No plan or an unpaid invoice: nothing can start until it is sorted on lizard.build.
    if (!state.sandboxId && ["none", "pastDue"].includes(state.plan?.account)) {
      setStatus({ phase: "chooseSize", trial: state.trial });
      throw new CloudError("Start a plan to create the sandbox.", "CHOOSE_SIZE");
    }
    if (NEEDS_USER.has(state.error?.code)) {
      setStatus({ phase: "chooseSize", trial: state.trial, message: state.error.message });
      throw new CloudError(state.error.message, "CHOOSE_SIZE");
    }
    const steps = [
      { name: "Workspace and project", value: NAME, state: "wait" },
      { name: "Persistent volume", value: `${VOLUME_GB} GB`, state: "wait" },
      { name: "Sandbox", value: `${SIZES[state.size]?.label || "Big"} · ${REGION}`, state: "wait" },
      { name: HOST_LABEL, value: "", state: "wait" },
    ];
    const known = state.sandboxId && state.projectId;
    let sb = adopted || (known ? await sandboxInfo(state.sandboxId) : null);
    if (adopted) setup = true;
    if (!sb) {
      step(steps, "Workspace and project", null, "run");
      const ws = await ensureWorkspace();
      await ensureProject(ws.id);
      step(steps, "Workspace and project", null, "done");
      step(steps, "Persistent volume", null, "run");
      await ensureVolume(state.projectId);
      step(steps, "Persistent volume", null, "done");
      step(steps, "Sandbox", null, "run");
      if (state.sandboxId) {
        // A sandbox Studio knew is gone or broken: a new one takes the same volume.
        try { await api("DELETE", `/api/sandboxes/${state.sandboxId}`); } catch (_) {}
      }
      sb = await createSandbox(state.projectId);
      setup = true;
    } else {
      for (const s of steps.slice(0, 2)) s.state = "done";
      step(steps, "Sandbox", null, "run");
    }
    if (sb.status === "paused" || sb.status === "pausing") {
      setStatus({ phase: "waking" });
      try { await api("POST", `/api/sandboxes/${sb.id}/resume`, {}, { timeoutMs: 180000 }); }
      catch (e) { if (e.status !== 409) throw e; }
      setup = true;
    }
    if (sb.status === "crashed") {
      try { await api("POST", `/api/sandboxes/${sb.id}/resume`, {}, { timeoutMs: 180000 }); setup = true; }
      catch (_) {
        await saveState({ sandboxId: undefined });
        return doEnsure({ setup: true });
      }
    }
    try { sb = await waitRunning(sb.id); }
    catch (e) {
      if (e.code === "SANDBOX_DEAD" || e.code === "SANDBOX_GONE") {
        await saveState({ sandboxId: undefined, brokenAt: Date.now() });
        return doEnsure({ setup: true });
      }
      throw e;
    }
    step(steps, "Sandbox", null, "done");
    if (setup || !state.bridgeKey) {
      step(steps, HOST_LABEL, null, "run");
      await runSetup(sb.id);
    }
    const exposed = (sb.exposedPorts || []).some((p) => Number(p?.port ?? p) === BRIDGE_PORT);
    if (!exposed || !state.host?.hostname) await exposeBridge(sb.id);
    else if (sb.accessToken && state.host.token !== sb.accessToken) await saveState({ host: { ...state.host, token: sb.accessToken } });
    step(steps, HOST_LABEL, state.hostVersion || "", "done");
    // The agent logins connected on the project's Agents page sign in the sandbox's agents
    // (POST /api/studio/agent-env; the host reads the file at each start). Every connect
    // refreshes it, so a login connected or removed there counts from the next one.
    api("POST", "/api/studio/agent-env", { sandboxId: sb.id }, { timeoutMs: 30000 }).catch(() => {});
    await saveState({ error: undefined });
    return bridgeURL();
  }

  // ---- the port session-runtime.js uses --------------------------------------------

  const ports = new Set();
  function cloudPort() {
    const listeners = { message: [], disconnect: [] };
    let ws = null, closed = false, ping = null;
    const queue = [];
    const port = {
      cloud: true,
      postMessage(msg) {
        if (closed) throw new Error("Attempting to use a disconnected port object");
        if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
        else queue.push(msg);
      },
      disconnect() {
        if (closed) return;
        closed = true;
        if (ws) saveState({ lastSeenAt: Date.now() });
        clearInterval(ping);
        ports.delete(port);
        try { ws?.close(1000, "closed"); } catch (_) {}
      },
      onMessage: { addListener: (fn) => listeners.message.push(fn) },
      onDisconnect: { addListener: (fn) => listeners.disconnect.push(fn) },
    };
    const fail = (reason) => {
      if (closed) return;
      closed = true;
      clearInterval(ping);
      ports.delete(port);
      port.error = reason;
      for (const fn of listeners.disconnect) { try { fn(port); } catch (_) {} }
    };
    ports.add(port);
    const open = (url) => new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      let opened = false, pongs = false, lastPong = 0;
      // No answer in time: drop this try, and the cloud sets the bridge up again and retries.
      const late = setTimeout(() => {
        try { socket.close(); } catch (_) {}
        reject(new CloudError("Can't reach the Studio bridge.", "BRIDGE_UNREACHABLE"));
      }, OPEN_MS);
      // A connection that went quiet for good: close it without waiting for a close handshake
      // that may never come, and reconnect as after any drop.
      const lost = (reason) => {
        if (closed) return;
        try { socket.close(4000, "no answer"); } catch (_) {}
        saveState({ lastSeenAt: Date.now() });
        setStatus({ phase: "reconnecting" });
        fail(reason);
      };
      socket.onopen = () => {
        clearTimeout(late);
        opened = true;
        if (closed) { socket.close(1000); return; }
        ws = socket;
        for (const msg of queue.splice(0)) socket.send(JSON.stringify(msg));
        socket.send(JSON.stringify({ type: "cloudHello" }));
        socket.send(JSON.stringify({ type: "cloudConfig", idleMinutes: idleMinutes() }));
        // WebSocket traffic keeps an MV3 worker alive (Chrome 116+). A bridge that answers pings
        // (v2+) and stops answering is gone (the sandbox was deleted or crashed and its proxy kept
        // the socket open): drop the connection, so the cloud reconnects and, the sandbox being
        // gone, starts a new one on the same volume. Older bridges never answer: not checked.
        lastPong = Date.now();
        ping = setInterval(() => {
          if (pongs && Date.now() - lastPong > PING_MS * 2 + 5000) { lost("The cloud stopped answering."); return; }
          try { socket.send('{"type":"cloudPing"}'); } catch (_) {}
        }, PING_MS);
        transientFails = 0;
        setStatus({ phase: "connected", size: state.size, sandboxId: state.sandboxId });
        resolve();
      };
      socket.onmessage = (ev) => {
        let msg = null;
        try { msg = JSON.parse(ev.data); } catch (_) { return; }
        lastPong = Date.now();
        if (msg.type === "cloudPong") return;
        if (msg.type === "cloudHello" && Number(msg.bridgeVersion) >= 2) pongs = true;
        for (const fn of listeners.message) { try { fn(msg); } catch (e) { console.error("[Studio cloud]", e); } }
      };
      socket.onerror = () => {};
      socket.onclose = (ev) => {
        clearTimeout(late);
        if (!opened) { reject(new CloudError("Can't reach the Studio bridge.", "BRIDGE_UNREACHABLE")); return; }
        if (ev.code === 4009) {
          // Bridge v6 names Lizard Bot (the Mac app) when it took over.
          saveState({ takenOver: Date.now(), takenBy: /Lizard Bot/.test(ev.reason || "") ? "mac" : "browser" });
          setStatus({ phase: "takenOver" });
          fail("Lizard Studio opened the cloud in another browser window.");
          return;
        }
        saveState({ lastSeenAt: Date.now() });
        if (!closed) setStatus({ phase: "reconnecting" });
        fail(ev.reason || "The cloud connection closed.");
      };
    });
    (async () => {
      try {
        await ready;
        if (state.takenOver) { setStatus({ phase: "takenOver" }); throw new CloudError("Cloud chats are open in another browser.", "TAKEN_OVER"); }
        let url = await ensure();
        try { await open(url); }
        catch (e) {
          if (closed) return;
          // The bridge may be down (an update, a crash): set it up again, once.
          url = await ensure({ setup: true });
          await open(url);
        }
      } catch (e) {
        // A network blip (a request that never got an answer, a bridge that did not take the
        // connection, a 502/503/504) is retried quietly; only one that keeps happening is an
        // error the user sees. A few seconds without Lizard must not paint "Can't reach your cloud".
        const transient = TRANSIENT.has(e.code) || [502, 503, 504].includes(e.status);
        if (transient && ++transientFails < 4) {
          setStatus({ phase: "reconnecting", code: e.code || "", message: e.message || String(e) });
        } else if (!["SIGNED_OUT", "CHOOSE_SIZE", "TAKEN_OVER"].includes(e.code)) {
          setStatus({ phase: NEEDS_USER.has(e.code) ? "chooseSize" : "error", code: e.code || "", message: e.message || String(e) });
          saveState({ error: { message: e.message || String(e), code: e.code || "", at: Date.now() } });
        }
        fail(e.message || String(e));
      }
    })();
    return port;
  }
  const idleMinutes = () => (Number.isFinite(state.idleMinutes) ? state.idleMinutes : 30);
  // One cloud used from two apps (Lizard Bot on its owner's Studio cloud): each adds the chats
  // made in the other to its history. The app says so in its config, the bridge once Bot has
  // used the cloud (cloudHello.shared).
  const syncsChats = (hello) => !!(CONFIG.syncChats || hello?.shared);
  // Failures worth retrying without telling the user (cloudPort), and how many in a row so far.
  const TRANSIENT = new Set(["NETWORK", "BRIDGE_UNREACHABLE"]);
  let transientFails = 0;

  // ---- both hosts behind one port ------------------------------------------------------
  //
  // session-runtime.js talks to one port per window. With a Lizard sign-in that port is this
  // composite: the native host on this computer and the cloud bridge side by side. An outgoing
  // message goes to the host its chat runs on (`where`, stamped by the panel, or remembered by
  // chat id); one without a chat goes to this computer, or to the cloud when there is no helper
  // here. Incoming messages carry `where`. The cloud connects when a cloud chat needs it (or at
  // once when there are cloud chats and the sandbox is not paused), so opening the panel does not
  // wake a sleeping sandbox for nothing. The helper on this computer behaves as before: if it
  // goes away after it was up (an update restarts it), the whole port closes and panels reconnect.
  const HOST_LEVEL = new Set(["ready", "agentReady", "models", "planUsage", "agentExit"]);
  // Never in the router's replay (router.mjs journals everything else).
  const NOT_REPLAYED = new Set(["daemonSnapshot", "browser", "transcript", "transcriptPart"]);
  const composites = new Set();
  function cloudChatIds() {
    return new Promise((resolve) => chrome.storage.local.get(["rkChatV2"], (d) => {
      void chrome.runtime.lastError;
      resolve(new Set((d?.rkChatV2?.tabs || []).filter((t) => t?.where === "cloud").map((t) => t.id)));
    }));
  }
  function compositePort({ makeLocal = () => chrome.runtime.connectNative("com.lizard.code"), makeCloud = cloudPort } = {}) {
    const listeners = { message: [], disconnect: [] };
    const where = new Map(); // chat id -> "local" | "cloud"
    const bids = new Map(); // browser request id -> host that asked
    let local = null, localUp = false, localGone = false;
    let cloud = null, cloudOpen = false, cloudReplaying = false, cloudRetry = null, cloudTries = 0;
    let attachMsg = null, closed = false;
    // This computer's "restore done" waits for the cloud's (up to RESTORE_WAIT_MS) when cloud
    // chats are expected: the panel's first snapshot must already know a cloud chat is
    // mid-turn, or the panel starts it again and the host would end the turn (2026-12-05).
    const RESTORE_WAIT_MS = 8000;
    let cloudIdsKnown = false, cloudRestored = false, heldRestore = null, heldTimer = null;
    const releaseRestore = () => {
      clearTimeout(heldTimer);
      heldTimer = null;
      const held = heldRestore;
      heldRestore = null;
      if (held) emit(held);
    };
    const emit = (msg) => { if (!closed) for (const fn of listeners.message) { try { fn(msg); } catch (e) { console.error("[Studio cloud]", e); } } };
    const fail = (reason) => {
      if (closed) return;
      closed = true;
      composites.delete(port);
      clearTimeout(cloudRetry);
      try { local?.disconnect(); } catch (_) {}
      try { cloud?.disconnect(); } catch (_) {}
      port.error = reason;
      for (const fn of listeners.disconnect) { try { fn(port); } catch (_) {} }
    };
    // Cloud chats that were running end when the bridge goes; the panel restarts them on the
    // next prompt, like after any host restart.
    const endCloudChats = () => { for (const [id, w] of where) if (w === "cloud") emit({ type: "exit", id, code: 1, where: "cloud" }); };

    function fromHost(host, msg) {
      if (!msg || typeof msg !== "object") return;
      msg.where = host;
      if (msg.id != null && !where.has(msg.id)) where.set(msg.id, host);
      if (msg.type === "browser" && msg.bid != null) bids.set(msg.bid, host);
      // With no helper here the cloud is the host: its restore is the restore.
      if (host === "cloud" && !localGone) {
        if (msg.type === "daemonRestoreDone") {
          cloudReplaying = false;
          cloudRestored = true;
          // This computer's restore was waiting for this one: release it, and the panels get
          // both hosts' chats in one snapshot. Otherwise the cloud's chats join late.
          if (heldRestore) releaseRestore();
          else emit({ type: "cloudRestoreDone", where: "cloud" });
          return;
        }
        // Only what the router replays from its journal is a replay. Answers to requests (a
        // history page, a browser call, files) are never replayed: marked, they were dropped
        // and a chat opened right after the cloud connected sat on "Loading messages…".
        if (cloudReplaying && !NOT_REPLAYED.has(msg.type) && msg.requestId == null && msg.reqId == null) msg.replaying = true;
        // This computer's helper speaks for the host while it is here.
        if (HOST_LEVEL.has(msg.type) && !localGone && msg.type !== "agentExit") return;
      } else if (msg.type === "ready") localUp = true;
      if (host === "local" && msg.type === "daemonRestoreDone" && !cloudRestored && (!cloudIdsKnown || cloud)) {
        heldRestore = msg;
        clearTimeout(heldTimer);
        heldTimer = setTimeout(releaseRestore, RESTORE_WAIT_MS);
        return;
      }
      emit(msg);
    }
    function startLocal() {
      try { local = makeLocal(); }
      catch (e) { localGone = true; return; }
      local.onMessage.addListener((msg) => fromHost("local", msg));
      local.onDisconnect.addListener(() => {
        const reason = chrome.runtime.lastError?.message || "The helper on this computer closed";
        local = null;
        // A helper that was up and went (an update, a crash): reconnect everything, as before.
        if (localUp || !isCloud()) { fail(reason); return; }
        // No helper here: the cloud serves alone, and also answers for the host.
        localGone = true;
        emit({ type: "hostPlaces", local: false, cloud: true });
        startCloud();
      });
    }
    function startCloud() {
      if (closed || cloud || !isCloud()) return;
      cloud = makeCloud();
      cloudOpen = true;
      cloudReplaying = true;
      cloud.onMessage.addListener((msg) => { cloudTries = 0; fromHost("cloud", msg); });
      cloud.onDisconnect.addListener(() => {
        const reason = cloud?.error || "The cloud connection closed.";
        cloud = null; cloudOpen = false; cloudReplaying = false;
        releaseRestore();
        endCloudChats();
        if (closed) return;
        // Only the cloud serves (no helper here): the panel shows the cloud's screens.
        if (localGone) { fail(reason); return; }
        // A dropped bridge comes back by itself; a cloud that needs the user (size, plan,
        // sign-in, another window) waits for reconnectCloud() from Settings or its screens.
        if (["reconnecting", "connected"].includes(status.phase) || status.phase === "error" && cloudTries < 3) {
          cloudTries++;
          clearTimeout(cloudRetry);
          cloudRetry = setTimeout(startCloud, Math.min(30000, 2000 * 2 ** cloudTries));
        }
      });
      if (attachMsg) cloud.postMessage(attachMsg);
    }
    function toHost(host, msg) {
      if (host === "cloud") {
        if (!cloud) startCloud();
        if (!cloud) { if (msg.id != null) emit({ type: "error", id: msg.id, where: "cloud", message: "Sign in with Lizard (Settings → Cloud) to run cloud chats." }); return; }
        cloud.postMessage(msg);
        return;
      }
      if (!local) {
        if (msg.id != null && localGone) emit({ type: "error", id: msg.id, where: "local", message: "This chat runs on this computer, and the Lizard Studio helper isn't running here." });
        return;
      }
      local.postMessage(msg);
    }
    const port = {
      cloud: true,
      composite: true,
      postMessage(msg) {
        if (closed) throw new Error("Attempting to use a disconnected port object");
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "runtimeAttach") {
          attachMsg = msg;
          if (local) local.postMessage(msg);
          if (cloud) cloud.postMessage(msg);
          return;
        }
        if (msg.type === "browserResult" && msg.bid != null) {
          const host = bids.get(msg.bid) || "local";
          bids.delete(msg.bid);
          return toHost(host, msg);
        }
        if (msg.type === "selfUpdate") return toHost(localGone ? "cloud" : "local", msg);
        // A cloud chat came into view while the cloud sleeps or was never asked for: connect.
        if (msg.type === "cloudConnect") { if (!cloud) startCloud(); return; }
        if (msg.id != null) {
          const host = msg.where || where.get(msg.id) || "local";
          // A chat changes place only when it starts there; any other message just goes.
          if (!where.has(msg.id) || msg.type === "start" || msg.type === "restartSession") where.set(msg.id, host);
          return toHost(host, msg);
        }
        return toHost(msg.where || (localGone ? "cloud" : "local"), msg);
      },
      disconnect() {
        if (closed) return;
        closed = true;
        composites.delete(port);
        clearTimeout(cloudRetry);
        clearTimeout(heldTimer);
        try { local?.disconnect(); } catch (_) {}
        try { cloud?.disconnect(); } catch (_) {}
      },
      onMessage: { addListener: (fn) => listeners.message.push(fn) },
      onDisconnect: { addListener: (fn) => listeners.disconnect.push(fn) },
      // Settings → Cloud changed something (size, sign-in, a new sandbox): the cloud half
      // reconnects; chats on this computer keep running.
      reconnectCloud() {
        if (closed) return;
        clearTimeout(cloudRetry);
        cloudTries = 0;
        if (cloud) { const c = cloud; cloud = null; cloudOpen = false; try { c.disconnect(); } catch (_) {} endCloudChats(); }
        if (localGone && !isCloud()) { fail("Signed out of Lizard."); return; }
        if (isCloud() && ([...where.values()].includes("cloud") || localGone)) startCloud();
      },
    };
    composites.add(port);
    startLocal();
    // Cloud chats from earlier: connect now unless the sandbox sleeps (it wakes on their first message).
    cloudChatIds().then((ids) => {
      for (const id of ids) if (!where.has(id)) where.set(id, "cloud");
      cloudIdsKnown = true;
      if (ids.size && status.phase !== "paused" && !localGone) startCloud();
      // No cloud to wait for (no cloud chats, or the sandbox sleeps): restore now.
      if (!cloud) releaseRestore();
    });
    return port;
  }
  // false when no window holds a composite port: the caller reconnects everything instead.
  function reconnectCloud() {
    if (!composites.size) return false;
    for (const p of [...composites]) p.reconnectCloud();
    return true;
  }

  // A port for session-runtime: the composite with a Lizard sign-in, else the native host on
  // this computer. Before the saved state is read (a worker woken by the panel), a stand-in waits.
  function connectHost() {
    if (loaded) return isCloud() ? compositePort() : chrome.runtime.connectNative("com.lizard.code");
    const listeners = { message: [], disconnect: [] };
    const queue = [];
    let real = null, closed = false;
    const proxy = {
      postMessage(msg) { if (real) real.postMessage(msg); else if (!closed) queue.push(msg); },
      disconnect() { closed = true; real?.disconnect(); },
      onMessage: { addListener: (fn) => (real ? real.onMessage.addListener(fn) : listeners.message.push(fn)) },
      onDisconnect: { addListener: (fn) => (real ? real.onDisconnect.addListener(fn) : listeners.disconnect.push(fn)) },
    };
    ready.then(() => {
      if (closed) return;
      try { real = isCloud() ? compositePort() : chrome.runtime.connectNative("com.lizard.code"); }
      catch (e) { for (const fn of listeners.disconnect) fn(proxy); return; }
      proxy.cloud = !!real.cloud;
      for (const fn of listeners.message) real.onMessage.addListener(fn);
      for (const fn of listeners.disconnect) real.onDisconnect.addListener(() => fn(proxy));
      for (const msg of queue.splice(0)) real.postMessage(msg);
    });
    return proxy;
  }

  // ---- what the panel asks for ---------------------------------------------------------

  function publicState() {
    const { mode, user, workspaceId, workspaceSlug, projectId, projectSlug, sandboxId, size, idleMinutes: idle, browserAccess,
      volumeGb, hostVersion, takenOver, takenBy, error, trial, plan } = state;
    return { mode: mode || "local", signedIn: !!auth?.accessToken, user, workspaceId, workspaceSlug, projectId, projectSlug, sandboxId,
      size, idleMinutes: idle ?? 30, browserAccess: browserAccess !== false, volumeGb: volumeGb || VOLUME_GB, hostVersion,
      takenOver: !!takenOver, takenBy: takenOver ? takenBy || "browser" : null, error, trial: !!trial, plan: plan || null, sizes: SIZES, defaultSize: bestSize(plan), region: REGION, status };
  }
  async function deleteEverything() {
    const errors = [];
    if (state.sandboxId) { try { await api("DELETE", `/api/sandboxes/${state.sandboxId}`); } catch (e) { if (e.status !== 404) errors.push(e.message); } }
    if (state.projectId && state.volumeId) {
      for (let i = 0; i < 20; i++) {
        try { await api("DELETE", `/api/projects/${state.projectId}/volumes/${state.volumeId}`); break; }
        catch (e) { if (e.status === 404) break; if (e.code !== "volume_attached" || i === 19) { errors.push(e.message); break; } await sleep(15000); }
      }
    }
    if (state.projectId) { try { await api("DELETE", `/api/projects/${state.projectId}`); } catch (e) { if (e.status !== 404) errors.push(e.message); } }
    if (state.workspaceId) { try { await api("DELETE", `/api/workspaces/${state.workspaceId}`); } catch (e) { if (e.status !== 404) errors.push(e.message); } }
    await saveState({ workspaceId: undefined, projectId: undefined, volumeId: undefined, sandboxId: undefined, bridgeKey: undefined, host: undefined, size: undefined, mode: "local" });
    if (errors.length) throw new CloudError("Some cloud parts could not be deleted: " + errors.join("; "), "DELETE_PARTIAL");
  }
  function sendToBridges(msg) { for (const p of ports) { try { p.postMessage(msg); } catch (_) {} } }

  // Returns { ok, state } or { ok:false, error, code }; `reset` tells the worker to drop its
  // host connections so panels reconnect with the new setting.
  async function handle(msg) {
    await ready;
    try {
      switch (msg.action) {
        case "refreshPlan":
          await readPlan();
          return { ok: true, state: publicState() };
        case "state":
          // The plan can change (a payment, Enterprise): read it again when it is old.
          if (auth?.accessToken && !(state.plan?.at > Date.now() - 5 * 60 * 1000)) { try { await readPlan(); } catch (_) {} }
          return { ok: true, state: publicState() };
        case "signIn":
          await signIn();
          try { await readPlan(); } catch (_) {}
          return { ok: true, state: publicState(), reset: true };
        case "chooseSize": {
          if (!SIZES[msg.size]) throw new CloudError("Unknown size", "BAD_SIZE");
          if (state.plan?.blocked?.[msg.size]) throw new CloudError(`${SIZES[msg.size].label} is not on your plan: ${state.plan.blocked[msg.size]}.`, "SIZE_NOT_ALLOWED");
          await saveState({ size: msg.size, error: undefined });
          return { ok: true, state: publicState(), reset: true };
        }
        case "resize": {
          if (!SIZES[msg.size]) throw new CloudError("Unknown size", "BAD_SIZE");
          if (state.plan?.blocked?.[msg.size]) throw new CloudError(`${SIZES[msg.size].label} is not on your plan: ${state.plan.blocked[msg.size]}.`, "SIZE_NOT_ALLOWED");
          if (state.sandboxId) await api("POST", `/api/sandboxes/${state.sandboxId}/resize`, { size: msg.size }, { timeoutMs: 180000 });
          await saveState({ size: msg.size, error: undefined });
          return { ok: true, state: publicState(), reset: !!state.sandboxId };
        }
        case "idle":
          await saveState({ idleMinutes: Math.max(0, Math.min(1440, Number(msg.minutes) || 0)) });
          sendToBridges({ type: "cloudConfig", idleMinutes: idleMinutes() });
          return { ok: true, state: publicState() };
        case "browserAccess":
          await saveState({ browserAccess: !!msg.on });
          return { ok: true, state: publicState() };
        case "pause":
          if (state.sandboxId) await api("POST", `/api/sandboxes/${state.sandboxId}/pause`, {});
          setStatus({ phase: "paused" });
          return { ok: true, state: publicState(), reset: true };
        case "takeBack":
          await saveState({ takenOver: undefined });
          return { ok: true, state: publicState(), reset: true };
        case "retry":
          await saveState({ error: undefined });
          return { ok: true, state: publicState(), reset: true };
        case "useCloud":
          await saveState({ mode: "cloud" });
          return { ok: true, state: publicState(), reset: true };
        case "useLocal":
          await saveState({ mode: "local" });
          return { ok: true, state: publicState(), reset: true };
        case "signOut":
          if (state.sandboxId) { try { await api("POST", `/api/sandboxes/${state.sandboxId}/pause`, {}); } catch (_) {} }
          await saveAuth(null);
          await saveState({ mode: "local", user: undefined });
          return { ok: true, state: publicState(), reset: true };
        case "deleteAll":
          await deleteEverything();
          return { ok: true, state: publicState(), reset: true };
        default:
          return { ok: false, error: "Unknown cloud action", code: "BAD_ACTION" };
      }
    } catch (e) {
      return { ok: false, error: e.message || String(e), code: e.code || "", state: publicState() };
    }
  }

  // Chats whose turn ended while this browser was away: the bridge's record against the
  // last time a panel saw the cloud.
  function finishedWhileAway(hello) {
    const since = Number(state.lastSeenAt) || 0;
    const out = [];
    for (const [id, c] of Object.entries(hello?.chats || {})) if (c && c.lastResultAt > since) out.push(id);
    saveState({ lastSeenAt: Number(hello?.now) || Date.now() });
    return out;
  }
  function seen() { saveState({ lastSeenAt: Date.now() }); }

  globalThis.StudioCloud = {
    ready, isCloud, storeKey, syncsChats, browserAllowed, connectHost, reconnectCloud, handle, finishedWhileAway, seen, SIZES,
    // For tests in Node and the e2e harness.
    _test: { ensure, api, cloudPort, saveState, saveAuth, planFromLimits, bestSize, compositePort, setStatus, get state() { return state; } },
  };
})();
