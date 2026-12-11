import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

// setUnreadResults from chat.js: a result the worker drops was read somewhere, so the
// panel's own unseen mark for that chat goes too.
test("a result the worker drops clears the panel's own unread mark", () => {
  const source = readFileSync(new URL("../../src/panel/chat.js", import.meta.url), "utf8");
  const from = "  let workerUnread = new Set();", to = "  function syncBackgroundQueues()";
  let repaints = 0;
  const scope = {
    chats: new Map([["a", { id: "a", unseen: true }], ["b", { id: "b", unseen: true }]]),
    activeId: "x", document: { hidden: false }, updateTabDots() { repaints++; },
  };
  vm.createContext(scope);
  vm.runInContext(source.slice(source.indexOf(from), source.indexOf(to)) + "\nthis.setUnreadResults = setUnreadResults;", scope);
  scope.setUnreadResults(["a", "b"]);
  assert.equal(repaints, 1);
  scope.setUnreadResults(["b"]);
  assert.equal(scope.chats.get("a").unseen, false);
  assert.equal(scope.chats.get("b").unseen, true);
  scope.setUnreadResults(["b"]);
  assert.equal(repaints, 2);
});
