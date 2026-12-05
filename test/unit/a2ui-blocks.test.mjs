// A2UI blocks in replies: render.js finds them, a2ui.js parses and keeps their live UI.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

function load() {
  const made = [];
  const node = (tag) => ({ tag, className: "", textContent: "", children: [], classList: { add() {}, remove() {}, toggle() {} },
    append(...k) { this.children.push(...k); }, appendChild(k) { this.children.push(k); return k; }, replaceChildren(...k) { this.children = k; },
    isConnected: true });
  const document = { createElement: (t) => { const n = node(t); made.push(n); return n; }, head: { appendChild() {} } };
  const ctx = { document, console, setInterval() {}, JSON };
  ctx.window = ctx;
  vm.runInNewContext(readFileSync(new URL("../../src/panel/a2ui.js", import.meta.url), "utf8"), ctx);
  return ctx.RKA2UIBlocks;
}
const plain = (v) => JSON.parse(JSON.stringify(v));

test("a block may be a JSON array, one message, or JSON Lines", () => {
  const A = load();
  const m1 = { version: "1.0", createSurface: { surfaceId: "s", catalogId: "c" } };
  const m2 = { version: "1.0", deleteSurface: { surfaceId: "s" } };
  assert.deepEqual(plain(A.parse(JSON.stringify([m1, m2]))), [m1, m2]);
  assert.deepEqual(plain(A.parse(JSON.stringify(m1))), [m1]);
  assert.deepEqual(plain(A.parse(JSON.stringify(m1) + "\n" + JSON.stringify(m2))), [m1, m2]);
  assert.throws(() => A.parse("{nope"));
});

test("a closed block keeps one live element across re-renders; an open one is a placeholder", () => {
  const A = load();
  const text = JSON.stringify([{ version: "1.0", createSurface: { surfaceId: "s", catalogId: "c" } }]);
  const first = A.block(text, true);
  assert.equal(A.block(text, true), first, "the same UI moves into the new render");
  assert.match(A.block(text.slice(0, 10), false).className, /a2ui-pending/);
});

test("render.js draws <a2ui-json> blocks through RKA2UIBlocks and leaves the text around them", () => {
  const src = readFileSync(new URL("../../src/panel/render.js", import.meta.url), "utf8");
  assert.match(src, /<a2ui-json>/);
  assert.match(src, /RKA2UIBlocks\.block\(json, closed\)/);
});

test("an action's message parses back to its envelope, so history can show it on its interface", () => {
  const A = load();
  const env = { version: "1.0", action: { name: "submit_form", surfaceId: "s1", sourceComponentId: "b", timestamp: "t", context: { form: { name: "Ann" } } } };
  const text = A.actionText(env);
  assert.match(text, /^A2UI action `submit_form` from surface `s1`:/);
  assert.deepEqual(plain(A.parseAction(text)), env);
  assert.equal(A.parseAction("A2UI action is a word in a normal message"), null);
});
