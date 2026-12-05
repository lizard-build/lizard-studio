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
  assert.match(plan.blocked.big, /8 vCPU per sandbox/);
  assert.equal(bestSize(plan), "large");
});

test("Pro without a per-sandbox cap gets every size", () => {
  const plan = planFromLimits({ tier: "pro", limits: { vcpu: 40, maxSandboxCpus: null }, sizeLimits: null });
  assert.deepEqual(plain(plan.blocked), {});
  assert.equal(plan.label, "Pro");
});
