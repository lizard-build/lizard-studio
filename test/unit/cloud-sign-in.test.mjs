// Sign in with Lizard in an ordinary tab (src/cloud.js): the worker reads the code from the
// tab's URL when it reaches the redirect URI, and closing the tab cancels.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import vm from "node:vm";

const REDIRECT = "https://abc.chromiumapp.org/";

// One browser: `session` survives a worker restart, as chrome.storage.session does.
function browser() {
  return { store: {}, session: {}, created: [], removed: [], tokenForms: [], nextTab: 1 };
}

function loadCloud(b) {
  const listeners = { updated: [], removed: [] };
  const area = (data) => ({
    get: (keys, cb) => cb(Object.fromEntries((Array.isArray(keys) ? keys : [keys]).filter((k) => k in data).map((k) => [k, data[k]]))),
    set: (v, cb) => { Object.assign(data, v); cb && cb(); },
    remove: (k, cb) => { delete data[k]; cb && cb(); },
  });
  const chrome = {
    storage: { local: area(b.store), session: area(b.session), onChanged: { addListener() {} } },
    runtime: { lastError: undefined },
    identity: { getRedirectURL: () => REDIRECT },
    tabs: {
      create: async ({ url }) => { const tab = { id: b.nextTab++, url }; b.created.push(tab); return tab; },
      remove: async (id) => { b.removed.push(id); },
      onUpdated: { addListener: (fn) => listeners.updated.push(fn) },
      onRemoved: { addListener: (fn) => listeners.removed.push(fn) },
    },
  };
  const reply = (status, data) => ({ ok: status < 400, status, json: async () => data, text: async () => JSON.stringify(data) });
  const fetch = async (url, opts = {}) => {
    const path = new URL(url).pathname;
    if (path === "/oauth/token") {
      b.tokenForms.push(Object.fromEntries(new URLSearchParams(opts.body)));
      return reply(200, { access_token: "at", refresh_token: "rt", expires_in: 3600 });
    }
    if (path === "/api/auth/me") return reply(200, { id: "u1", username: "mike" });
    return reply(404, { error: "not here" });
  };
  const ctx = { chrome, console, URL, URLSearchParams, TextEncoder, setTimeout, clearTimeout, setInterval, clearInterval, crypto, btoa, fetch, AbortSignal };
  ctx.globalThis = ctx;
  vm.runInNewContext(readFileSync(new URL("../../src/cloud.js", import.meta.url), "utf8"), ctx);
  return {
    cloud: ctx.StudioCloud,
    moveTab: (tabId, url) => { for (const fn of listeners.updated) fn(tabId, { url }); },
    closeTab: (tabId) => { for (const fn of listeners.removed) fn(tabId); },
  };
}

const tick = () => new Promise((r) => setTimeout(r, 0));
async function until(check) {
  for (let i = 0; i < 100; i++) { if (check()) return; await tick(); }
  throw new Error("timed out");
}
const authorizeParams = (tab) => new URL(tab.url).searchParams;

test("sign-in opens a tab and finishes when the tab reaches the redirect URI", async () => {
  const b = browser();
  const { cloud, moveTab } = loadCloud(b);
  const result = cloud.handle({ action: "signIn" });
  await until(() => b.created.length === 1 && b.session.studioCloudSignIn);
  const [tab] = b.created;
  const q = authorizeParams(tab);
  assert.equal(new URL(tab.url).origin + new URL(tab.url).pathname, "https://lizard.build/oauth/authorize");
  assert.equal(q.get("redirect_uri"), REDIRECT);

  moveTab(tab.id, "https://github.com/login");
  moveTab(99, `${REDIRECT}?code=other&state=${q.get("state")}`);
  moveTab(tab.id, `${REDIRECT}?code=c1&state=${q.get("state")}`);
  const r = await result;
  assert.equal(r.ok, true, r.error);
  assert.equal(b.store.studioCloudAuth.accessToken, "at");
  assert.equal(b.store.studioCloud.user.username, "mike");
  assert.deepEqual(b.removed, [tab.id]);
  assert.equal(b.session.studioCloudSignIn, undefined);
  assert.equal(b.tokenForms.length, 1);
  const form = b.tokenForms[0];
  assert.equal(form.code, "c1");
  assert.equal(form.redirect_uri, REDIRECT);
  assert.equal(createHash("sha256").update(form.code_verifier).digest("base64url"), q.get("code_challenge"));
});

test("closing the sign-in tab cancels without an error to show", async () => {
  const b = browser();
  const { cloud, closeTab } = loadCloud(b);
  const result = cloud.handle({ action: "signIn" });
  await until(() => b.session.studioCloudSignIn);
  closeTab(b.created[0].id);
  const r = await result;
  assert.equal(r.ok, false);
  assert.equal(r.code, "SIGN_IN_CANCELLED");
  assert.equal(b.session.studioCloudSignIn, undefined);
  assert.equal(b.store.studioCloudAuth, undefined);
});

test("a second click closes the first tab and signs in from the new one", async () => {
  const b = browser();
  const { cloud, moveTab, closeTab } = loadCloud(b);
  const first = cloud.handle({ action: "signIn" });
  await until(() => b.session.studioCloudSignIn);
  const second = cloud.handle({ action: "signIn" });
  assert.equal((await first).code, "SIGN_IN_CANCELLED");
  await until(() => b.session.studioCloudSignIn?.tabId === 2);
  assert.deepEqual(b.removed, [1]);
  closeTab(1);
  const q = authorizeParams(b.created[1]);
  moveTab(2, `${REDIRECT}?code=c2&state=${q.get("state")}`);
  const r = await second;
  assert.equal(r.ok, true, r.error);
  assert.equal(b.tokenForms[0].code, "c2");
});

test("a worker restarted mid-sign-in still finishes it", async () => {
  const b = browser();
  const before = loadCloud(b);
  before.cloud.handle({ action: "signIn" });
  await until(() => b.session.studioCloudSignIn);
  const q = authorizeParams(b.created[0]);
  const after = loadCloud(b);
  after.moveTab(1, `${REDIRECT}?code=c3&state=${q.get("state")}`);
  await until(() => b.store.studioCloudAuth);
  assert.equal(b.store.studioCloudAuth.accessToken, "at");
  assert.deepEqual(b.removed, [1]);
});

test("a redirect with another request's state or an error fails the sign-in", async () => {
  const b = browser();
  const { cloud, moveTab } = loadCloud(b);
  let result = cloud.handle({ action: "signIn" });
  await until(() => b.session.studioCloudSignIn);
  moveTab(1, `${REDIRECT}?code=c&state=wrong`);
  let r = await result;
  assert.equal(r.code, "SIGN_IN_FAILED");
  assert.match(r.error, /another request/);
  assert.equal(b.tokenForms.length, 0);

  result = cloud.handle({ action: "signIn" });
  await until(() => b.session.studioCloudSignIn?.tabId === 2);
  moveTab(2, `${REDIRECT}?error=access_denied&error_description=User+denied+the+request&state=x`);
  r = await result;
  assert.equal(r.code, "SIGN_IN_CANCELLED");
});
