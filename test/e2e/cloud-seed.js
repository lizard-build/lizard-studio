"use strict";
// Chats each cloud-mode mockup starts from (see cloud-preview.html).
window.cloudSeed = function (screen) {
  const now = Date.now();
  const chat = (id, title, cwd, extra = {}) => ({ id, title, harness: "claude", model: "claude-opus-5-5", effort: "high",
    cwd, mode: "default", sessionId: "s-" + id, ...extra });
  if (screen.startsWith("onboard")) return { activeId: "new", lastHarness: "claude", tabs: [{ id: "new", title: "New chat", harness: "claude", cwd: null }] };
  if (["newchat", "newchat-where", "folder"].includes(screen)) return { activeId: "new", lastHarness: "claude",
    tabs: [chat("landing", "Fix the hero button", "/workspace/landing"), { id: "new", title: "New chat", harness: "claude", model: "claude-opus-5-5", cwd: "/workspace/landing" }] };
  return { activeId: "landing", lastHarness: "claude",
    tabs: [chat("landing", "Fix the hero button", "/workspace/landing"), chat("pricing", "Pricing table copy", "/workspace/landing"), chat("api", "Billing API tests", "/workspace/api")],
    history: [{ id: "old", title: "Deploy preview", harness: "claude", model: "claude-opus-5-5", cwd: "/workspace/landing", sessionId: "s-old", mode: "default", ts: now - 86400000 }] };
};
