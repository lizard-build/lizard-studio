// Which sandbox sizes cloud mode offers, from GET /api/sandboxes/limits (src/cloud.js).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

function loadCloud() {
  const noop = () => {};
  const chrome = {
    storage: {
      local: { get: (_k, cb) => cb({}), set: (_v, cb) => cb && cb(), remove: (_k, cb) => cb && cb() },
      session: { set: noop },
      onChanged: { addListener: noop },
    },
    runtime: { lastError: undefined },
    tabs: { onUpdated: { addListener: noop }, onRemoved: { addListener: noop } },
  };
  const ctx = { chrome, console, URL, URLSearchParams, TextEncoder, setTimeout, clearTimeout, setInterval, clearInterval, crypto, btoa };
  ctx.globalThis = ctx;
  vm.runInNewContext(readFileSync(new URL("../../src/cloud.js", import.meta.url), "utf8"), ctx);
  return ctx.StudioCloud._test;
}
const { planFromLimits, bestSize } = loadCloud();
const plain = (v) => JSON.parse(JSON.stringify(v));

test("Enterprise opens every size, Big stays the default", () => {
  const plan = planFromLimits({ tier: "enterprise", limits: null, sizeLimits: null });
  assert.equal(plan.label, "Enterprise");
  assert.deepEqual(plain(plan.blocked), {});
  assert.equal(bestSize(plan), "big");
});

test("the trial runs only the sizes in sizeLimits", () => {
  const plan = planFromLimits({ tier: "trial", limits: { vcpu: 8, maxSandboxCpus: 4 }, sizeLimits: { small: 1, mini: 2, nano: 2 } });
  assert.deepEqual(Object.keys(plan.blocked).sort(), ["big", "large", "medium"]);
  assert.equal(bestSize(plan), "small");
});

test("a per-sandbox vCPU cap blocks the sizes above it", () => {
  const plan = planFromLimits({ tier: "pro", limits: { vcpu: 40, maxSandboxCpus: 8 }, sizeLimits: null });
  assert.deepEqual(Object.keys(plan.blocked), ["big"]);
  assert.match(plan.blocked.big, /Over 8 vCPU/);
  assert.equal(bestSize(plan), "large");
});

test("Pro without a per-sandbox cap gets every size", () => {
  const plan = planFromLimits({ tier: "pro", limits: { vcpu: 40, maxSandboxCpus: null }, sizeLimits: null });
  assert.deepEqual(plain(plan.blocked), {});
  assert.equal(plan.label, "Pro");
});

test("the subscription says whether there is a plan at all", () => {
  const trialView = { tier: "trial", limits: { vcpu: 8, maxSandboxCpus: 4 }, sizeLimits: { small: 1 } };
  const none = planFromLimits(trialView, { plan: "none", status: "none", trial: { eligible: true, days: 7, creditCents: 500 }, priceCents: 1900 });
  assert.equal(none.account, "none");
  assert.equal(none.trialEligible, true);
  assert.equal(none.trialDays, 7);
  const trialing = planFromLimits(trialView, { plan: "pro", status: "trialing", trial: { eligible: false, endsAt: 123 } });
  assert.equal(trialing.account, "trialing");
  assert.equal(trialing.label, "Pro trial");
  const paid = planFromLimits({ tier: "pro_99", limits: { vcpu: 220, maxSandboxCpus: null } }, { plan: "pro", status: "active", tier: "pro_99", trial: {} });
  assert.equal(paid.account, "active");
  assert.equal(paid.label, "Pro 5x");
  const late = planFromLimits({ tier: "pro", limits: { vcpu: 40 } }, { plan: "pro", status: "past_due", pastDue: true, openInvoiceUrl: "https://invoice.stripe.com/x", trial: {} });
  assert.equal(late.account, "pastDue");
  assert.equal(late.invoiceUrl, "https://invoice.stripe.com/x");
  const ent = planFromLimits({ tier: "enterprise", limits: null }, { plan: "enterprise", status: "none", trial: {} });
  assert.equal(ent.account, "enterprise");
  assert.equal(ent.label, "Enterprise");
});
