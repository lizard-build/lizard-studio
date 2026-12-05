"use strict";
// Cloud-mode mockups (docs/cloud-mode.md): feeds the real panel a host handshake, a model
// catalog and a transcript, then runs the screen from cloud-screens.js.
(function () {
  const frame = () => new Promise((r) => setTimeout(r, 40));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const t = () => window.__test;
  let n = 0; const tid = () => "toolu_" + (++n);
  function tool(name, input, result) {
    const id = tid();
    return [
      { type: "assistant", message: { id: "m" + id, content: [{ type: "tool_use", id, name, input }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: result }] } },
    ];
  }
  const say = (text) => ({ type: "assistant", message: { id: "t" + (++n), content: [{ type: "text", text }] } });
  const ask = (text) => ({ type: "user", message: { content: text } });
  window.cloudConversation = function () {
    return [
      ask("The Start button on the landing hero slips under the image at phone width. Fix it and check it in my browser."),
      ...tool("mcp__browser__browser_info", {}, '{"url":"https://5173-calm-river-x1y2.sandbox.us-east-1.onlizard.com/","title":"Acme — Ship faster"}'),
      ...tool("mcp__browser__browser_screenshot", {}, "Screenshot taken (390×844)"),
      say("The hero uses a fixed 520px image, so at 390px the button wraps below it. I'll let the image shrink and keep the button in the first row."),
      ...tool("Read", { file_path: "/workspace/landing/src/Hero.tsx" }, "export function Hero() { … }"),
      ...tool("Edit", { file_path: "/workspace/landing/src/Hero.tsx", old_string: "w-[520px]", new_string: "w-full max-w-[520px]" }, "The file has been updated."),
      ...tool("mcp__browser__browser_reload", {}, "Reloaded"),
      ...tool("mcp__browser__browser_click", { ref: "@e14" }, "Clicked button \"Start\""),
      say("Fixed. The image now shrinks with the column, and **Start** stays next to the headline at 390px. I clicked it in your tab: it opens the sign-up form."),
    ];
  };
  window.cloudConversationFor = function (screen) {
    if (screen === "files-get") return [
      ask("Make a PDF report of this week's sign-ups from the sign-ups page in my browser."),
      ...tool("mcp__browser__browser_navigate", { url: "https://dash.acme.dev/signups" }, "Navigated"),
      ...tool("mcp__browser__browser_dom", { selector: "table" }, "412 rows"),
      ...tool("Bash", { command: "python3 report.py --week 49 --out dist/q4-report.pdf" }, "Wrote dist/q4-report.pdf (1.4 MB)"),
      say("Done. I read the table on your open sign-ups tab (412 sign-ups) and built the report: `/workspace/landing/dist/q4-report.pdf`. It has the weekly chart and the top 20 sources."),
    ];
    if (screen === "away") return [
      ask("The Start button on the landing hero slips under the image at phone width. Fix it."),
      say("Fixed: the image now shrinks with the column."),
      ask("Now rewrite the pricing table copy, run the tests and check the page on staging in my browser."),
      ...tool("Edit", { file_path: "/workspace/landing/src/Pricing.tsx", old_string: "a", new_string: "b" }, "The file has been updated."),
      ...tool("Edit", { file_path: "/workspace/landing/src/pricing-data.ts", old_string: "a", new_string: "b" }, "The file has been updated."),
      ...tool("Bash", { command: "npm test" }, "42 passed"),
      ...tool("mcp__browser__browser_navigate", { url: "https://staging.acme.dev/pricing" }, "Error: Browser disconnected during the tool call."),
      say("Done. New copy is in `src/Pricing.tsx`; all 42 tests pass. I couldn't open staging: your browser was offline. Say **check staging** and I'll do it now."),
    ];
    return window.cloudConversation();
  };
  window.runCloudPreview = async function (screen) {
    const link = document.createElement("link"); link.rel = "stylesheet"; link.href = "cloud-preview.css?t=" + Date.now(); document.head.appendChild(link);
    if (!screen.startsWith("onboard")) {
      t().emit({ type: "ready", ok: true, version: 46, home: "/root" });
      t().emit({ type: "agentReady", agent: "codex", version: 12, ok: true });
      t().emit({ type: "models", agent: "claude", version: 1, defaultModel: "claude-opus-5-5", defaultContextLimit: 1000000,
        models: [{ id: "claude-opus-5-5", label: "Opus 5.5", contextLimit: 1000000 }, { id: "claude-fable-5-2", label: "Fable 5.2", contextLimit: 1000000 }, { id: "claude-sonnet-5-5", label: "Sonnet 5.5", contextLimit: 1000000 }] });
      await frame();
      for (let i = 0; i < 40 && !t().posted("loadTranscript").length; i++) await wait(50);
      for (const req of t().posted("loadTranscript")) {
        const events = req.id === "landing" ? window.cloudConversationFor(screen) : [ask("Earlier task"), say("Done.")];
        t().emit({ type: "transcript", id: req.id, paged: true, requestId: req.requestId, sessionId: req.sessionId, events, nextCursor: null });
      }
      await frame(); await wait(300);
    }
    const fn = window.cloudScreens && window.cloudScreens[screen];
    if (fn) await fn();
    await frame();
    document.title = "OK " + innerWidth + " errors:" + t().errors.length + " " + (t().errors[0] || "");
  };
})();
