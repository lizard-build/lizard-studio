"use strict";
// Preview-only screens for Lizard Studio cloud mode. Each one starts from the
// real panel (mounted by cloud-preview.html) and adds the new pieces.
(function () {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const $ = (s, root = document) => root.querySelector(s);
  const $$ = (s, root = document) => [...root.querySelectorAll(s)];
  const I = (n, s = 14) => window.RKIconHTML(n, s);
  const PX = {
    cloud: '<path d="M160,40A88.09,88.09,0,0,0,81.29,88.67,64,64,0,1,0,72,216h88a88,88,0,0,0,0-176Zm0,160H72a48,48,0,0,1,0-96c1.1,0,2.2,0,3.29.11A88,88,0,0,0,72,128a8,8,0,0,0,16,0,72,72,0,1,1,72,72Z"/>',
    laptop: '<path d="M232,168h-8V72a24,24,0,0,0-24-24H56A24,24,0,0,0,32,72v96H24a8,8,0,0,0-8,8v16a24,24,0,0,0,24,24H216a24,24,0,0,0,24-24V176A8,8,0,0,0,232,168ZM48,72a8,8,0,0,1,8-8H200a8,8,0,0,1,8,8v96H48ZM224,192a8,8,0,0,1-8,8H40a8,8,0,0,1-8-8v-8H224Z"/>',
    pause: '<path d="M200,32H160a16,16,0,0,0-16,16V208a16,16,0,0,0,16,16h40a16,16,0,0,0,16-16V48A16,16,0,0,0,200,32Zm0,176H160V48h40ZM96,32H56A16,16,0,0,0,40,48V208a16,16,0,0,0,16,16H96a16,16,0,0,0,16-16V48A16,16,0,0,0,96,32Zm0,176H56V48H96Z"/>',
    download: '<path d="M224,144v64a8,8,0,0,1-8,8H40a8,8,0,0,1-8-8V144a8,8,0,0,1,16,0v56H208V144a8,8,0,0,1,16,0Zm-101.66,5.66a8,8,0,0,0,11.32,0l40-40a8,8,0,0,0-11.32-11.32L136,124.69V32a8,8,0,0,0-16,0v92.69L93.66,98.34a8,8,0,0,0-11.32,11.32Z"/>',
    upload: '<path d="M224,144v64a8,8,0,0,1-8,8H40a8,8,0,0,1-8-8V144a8,8,0,0,1,16,0v56H208V144a8,8,0,0,1,16,0ZM93.66,77.66,120,51.31V144a8,8,0,0,0,16,0V51.31l26.34,26.35a8,8,0,0,0,11.32-11.32l-40-40a8,8,0,0,0-11.32,0l-40,40A8,8,0,0,0,93.66,77.66Z"/>',
    out: '<path d="M224,104a8,8,0,0,1-16,0V59.32l-66.33,66.34a8,8,0,0,1-11.32-11.32L196.68,48H152a8,8,0,0,1,0-16h64a8,8,0,0,1,8,8Zm-40,24a8,8,0,0,0-8,8v72H48V80h72a8,8,0,0,0,0-16H48A16,16,0,0,0,32,80V208a16,16,0,0,0,16,16H176a16,16,0,0,0,16-16V136A16,16,0,0,0,184,128Z"/>',
    eye: '<path d="M247.31,124.76c-.35-.79-8.82-19.58-27.65-38.41C194.57,61.26,162.88,48,128,48S61.43,61.26,36.34,86.35C17.51,105.18,9,124,8.69,124.76a8,8,0,0,0,0,6.5c.35.79,8.82,19.57,27.65,38.4C61.43,194.74,93.12,208,128,208s66.57-13.26,91.66-38.34c18.83-18.83,27.3-37.61,27.65-38.4A8,8,0,0,0,247.31,124.76ZM128,192c-30.78,0-57.67-11.19-79.93-33.25A133.47,133.47,0,0,1,25,128,133.33,133.33,0,0,1,48.07,97.25C70.33,75.19,97.22,64,128,64s57.67,11.19,79.93,33.25A133.46,133.46,0,0,1,231.05,128C223.84,141.46,192.43,192,128,192Zm0-112a48,48,0,1,0,48,48A48.05,48.05,0,0,0,128,80Zm0,80a32,32,0,1,1,32-32A32,32,0,0,1,128,160Z"/>',
    plug: '<path d="M237.66,18.34a8,8,0,0,0-11.32,0l-52.4,52.41-5.37-5.38a32.05,32.05,0,0,0-45.26,0L100,88.69l-6.34-6.35A8,8,0,0,0,82.34,93.66L88.69,100,65.37,123.31a32,32,0,0,0,0,45.26l5.38,5.37-52.41,52.4a8,8,0,0,0,11.32,11.32l52.4-52.41,5.37,5.38a32,32,0,0,0,45.26,0L156,167.31l6.34,6.35a8,8,0,0,0,11.32-11.32L167.31,156l23.32-23.31a32,32,0,0,0,0-45.26l-5.38-5.37,52.41-52.4A8,8,0,0,0,237.66,18.34Z"/>',
  };
  const X = (n, s = 14) => `<svg viewBox="0 0 256 256" fill="currentColor" width="${s}" height="${s}" aria-hidden="true">${PX[n]}</svg>`;
  const ic = (html) => `<span class="cl-ic">${html}</span>`;
  const h = (html) => { const d = document.createElement("div"); d.innerHTML = html.trim(); return d.firstElementChild; };
  const messages = () => $$(".chat-messages").find((m) => m.offsetParent !== null) || $(".chat-messages");
  const bed = () => $("#bed");

  function place(pop, anchor, { above = true, gap = 8, alignRight = false } = {}) {
    const root = bed().getBoundingClientRect();
    const a = anchor.getBoundingClientRect();
    bed().style.position = "relative";
    bed().appendChild(pop);
    const p = pop.getBoundingClientRect();
    let left = alignRight ? a.right - root.left - p.width : a.left - root.left;
    left = Math.max(10, Math.min(left, root.width - p.width - 10));
    const top = above ? a.top - root.top - p.height - gap : a.bottom - root.top + gap;
    pop.style.left = left + "px";
    pop.style.top = top + "px";
  }

  function markCloudTabs() {
    for (const tab of $$(".chat-tab")) {
      const label = $(".tab-label", tab);
      if (label && !$(".cl-tab-ic", tab)) label.insertAdjacentHTML("afterbegin", `<span class="cl-tab-ic">${X("cloud", 12)}</span>`);
    }
  }

  function cloudBar(state = "live") {
    const bar = $("#git-status-bar");
    if (!bar) return null;
    bar.classList.remove("hidden");
    const icon = $("#git-bar-ic"); if (icon) icon.style.display = "none";
    const label = $("#git-bar-branch");
    if (label && !$(".cl-bar-cloud", bar)) {
      label.insertAdjacentHTML("beforebegin", `<span class="cl-bar-cloud"><span class="cl-live ${state === "live" ? "" : state}"></span>${ic(X("cloud", 13))}Cloud</span><span class="cl-sep">·</span>`);
      label.textContent = "landing";
      label.insertAdjacentHTML("afterend", `<span class="cl-sep">·</span><span class="git-bar-branch">${I("git-branch", 12)} main</span>`);
    }
    const badge = $("#git-status-badge");
    if (badge) { badge.classList.remove("hidden"); $("#git-stat-add").textContent = "+12"; $("#git-stat-del").textContent = "-3"; }
    return $(".cl-bar-cloud", bar);
  }

  function expandFirstGroup() {
    const head = $(".tool-group-head", messages());
    if (head) head.click();
  }

  function setSteps(labels, states) {
    const steps = $$(".onboarding-steps .ob-step");
    const lines = $$(".onboarding-steps .ob-step-line");
    steps.forEach((s, i) => {
      s.classList.remove("done", "current");
      if (states[i]) s.classList.add(states[i]);
      const dot = $(".ob-step-dot", s);
      dot.innerHTML = states[i] === "done" ? I("check", 14) : "";
      $(".ob-step-label", s).innerHTML = labels[i];
    });
    lines.forEach((l, i) => l.classList.toggle("done", states[i] === "done"));
  }

  function onboarding(contentHTML, ctaHTML) {
    const ob = $("#chat-onboarding");
    ob.classList.remove("hidden"); ob.removeAttribute("inert");
    const content = $(".onboarding-content", ob);
    content.innerHTML = contentHTML;
    for (const n of $$(".onboarding-wait-btn, .ob-agent-status", ob)) n.style.display = "none";
    $$(".cl-cta-row", ob).forEach((n) => n.remove());
    if (ctaHTML) ob.appendChild(h(`<div class="cl-cta-row">${ctaHTML}</div>`));
  }
  const lizardLogo = () => `<div class="onboarding-logos" aria-hidden="true"><span class="onboarding-logo lizard">${window.RKLizardHTML ? window.RKLizardHTML(30) : ""}</span></div>`;
  const claudeLogo = () => `<div class="onboarding-logos" aria-hidden="true"><span class="onboarding-logo onboarding-agent">${window.RKClaudeHTML ? window.RKClaudeHTML(28) : ""}</span></div>`;


  const SIZES = [
    { id: "small", name: "Small", spec: "2 vCPU · 4 GB", price: "$0.016/h" },
    { id: "medium", name: "Medium", spec: "4 vCPU · 8 GB", price: "$0.032/h" },
    { id: "large", name: "Large", spec: "8 vCPU · 16 GB", price: "$0.065/h" },
    { id: "big", name: "Big", spec: "16 vCPU · 32 GB", price: "$0.13/h" },
  ];
  function sizeRows(selected, { locked = [], badge = { big: "Default" } } = {}) {
    return SIZES.map((z) => {
      const lock = locked.includes(z.id);
      const tag = lock ? `<span class="cl-badge warn">Pro</span>` : badge[z.id] ? `<span class="cl-badge">${badge[z.id]}</span>` : "";
      return `<div class="cl-size${z.id === selected ? " selected" : ""}${lock ? " locked" : ""}"><span class="cl-radio"></span>
        <div class="cl-size-main"><div class="cl-size-name">${z.name}${tag}</div><div class="cl-size-spec">${z.spec}</div></div>
        <span class="cl-size-price">${z.price}</span></div>`;
    }).join("");
  }

  window.cloudScreens = Object.assign(window.cloudScreens || {}, {
    // 1. First run: where the agent runs.
    "onboard-choice": async () => {
      setSteps(["Choose", "Set up", "Claude"], ["current", "", ""]);
      onboarding(`
        <div class="onboarding-card">${lizardLogo()}
          <h2>Where should your agent run?</h2>
          <p>Either way it works in this browser: reads pages, clicks and types.</p>
        </div>
        <div class="cl-options">
          <button class="cl-option selected">${ic(X("cloud", 20))}<div>
            <div class="cl-option-title">In the cloud <span class="cl-badge">Recommended</span></div>
            <div class="cl-option-sub">A Lizard sandbox runs Claude Code or ChatGPT. Nothing to install. Keeps working when your laptop sleeps.</div></div></button>
          <button class="cl-option">${ic(X("laptop", 20))}<div>
            <div class="cl-option-title">On this computer</div>
            <div class="cl-option-sub">Install the Studio helper and Claude Code or Codex CLI on this Mac.</div></div></button>
        </div>`,
        `<button class="cl-btn solid">${X("cloud", 16)} Sign in with Lizard</button>
         <button class="cl-link">No account? <b>Sign up</b> on the same page</button>`);
    },

    // 2. After Lizard sign-in: Studio sets up the workspace, disk and sandbox.
    "onboard-setup": async () => {
      setSteps(["Choose", "Set up", "Claude"], ["done", "current", ""]);
      onboarding(`
        <div class="onboarding-card">${lizardLogo()}
          <h2>Setting up your cloud</h2>
          <p>You can close the panel. Setup keeps going.</p>
        </div>
        <div class="cl-steps">
          <div class="cl-step"><span class="cl-dot-done">${I("check", 12)}</span><span class="cl-step-name">Signed in</span><span class="cl-step-val">acme-dev</span></div>
          <div class="cl-step"><span class="cl-dot-done">${I("check", 12)}</span><span class="cl-step-name">Workspace and project</span><span class="cl-step-val">Lizard Studio</span></div>
          <div class="cl-step"><span class="cl-dot-done">${I("check", 12)}</span><span class="cl-step-name">Persistent volume</span><span class="cl-step-val">50 GB</span></div>
          <div class="cl-step"><span class="cl-spin"></span><span class="cl-step-name">Sandbox</span><span class="cl-step-val">Big · us-east-1</span></div>
          <div class="cl-step pending"><span class="cl-dot-wait"></span><span class="cl-step-name">Studio host</span><span class="cl-step-val"></span></div>
        </div>`,
        `<button class="cl-btn secondary" disabled><span class="cl-spin sm"></span> Starting the sandbox…</button>`);
    },

    // 3a. Pick a size before Studio creates the sandbox (Big by default).
    "onboard-size": async () => {
      setSteps(["Choose", "Set up", "Claude"], ["done", "current", ""]);
      onboarding(`
        <div class="onboarding-card">${lizardLogo()}
          <h2>Pick a sandbox size</h2>
          <p>All your cloud chats share one sandbox. You pay only while it runs.</p>
        </div>
        <div class="cl-sizes">${sizeRows("big")}</div>
        <div class="cl-hint">Big runs several chats with builds and tests at once. Change it any time in <b>Settings → Cloud</b>.</div>`,
        `<button class="cl-btn solid">Create sandbox</button>`);
    },

    // 3b. Trial account: Small only, the rest come with Pro.
    "onboard-pro": async () => {
      setSteps(["Choose", "Set up", "Claude"], ["done", "current", ""]);
      onboarding(`
        <div class="onboarding-card">${lizardLogo()}
          <h2>Pick a sandbox size</h2>
          <p>Your trial runs Small. Medium, Large and Big come with Lizard Pro.</p>
        </div>
        <div class="cl-sizes">${sizeRows("small", { locked: ["medium", "large", "big"] })}</div>
        <div class="cl-hint">On the trial a sandbox lives up to <b>1 hour</b>. Studio then starts a new one on the same disk, so your files stay.</div>`,
        `<button class="cl-btn solid">Continue with Small</button>
         <button class="cl-link"><b>Start Pro</b> for Big · $19 a month, $19 of usage included</button>`);
    },

    // 4. Sign in to Claude inside the sandbox (paste-code flow).
    "onboard-claude": async () => {
      setSteps(["Choose", "Set up", "Claude"], ["done", "done", "current"]);
      onboarding(`
        <div class="onboarding-card">${claudeLogo()}
          <h2>Sign in to Claude</h2>
          <p>Your sandbox runs Claude Code on your Claude plan. The sign-in stays on your cloud disk.</p>
        </div>
        <div class="cl-code-steps">
          <div class="cl-num"><span class="cl-num-dot">1</span><div class="cl-num-body"><div class="cl-num-title">Approve in a new tab</div>
            <div><button class="cl-btn secondary small">${X("out", 14)} Open Claude sign-in</button></div></div></div>
          <div class="cl-num"><span class="cl-num-dot">2</span><div class="cl-num-body"><div class="cl-num-title">Paste the code Claude shows</div>
            <div class="cl-input"><input value="ac_••••••••#state_••••" readonly><button class="cl-btn small solid">Connect</button></div></div></div>
        </div>`,
        `<button class="cl-link">Use an <b>API key</b> · Use <b>ChatGPT</b> instead</button>`);
    },

    // 5. New chat: pick where it runs.
    "newchat-where": async () => {
      const setup = $("#chat-setup");
      const harness = $("#harness-btn");
      const pill = h(`<button class="folder-btn cl-where">${ic(X("cloud", 14))}<span class="folder-label">Cloud</span></button>`);
      $(".cl-ic", pill).classList.add("cl-where-ic");
      (harness || $("#folder-btn")).insertAdjacentElement("afterend", pill);
      const fl = $("#folder-btn .folder-label"); if (fl) fl.textContent = "landing";
      await wait(60);
      const menu = h(`<div class="cl-pop" style="min-width:250px">
        <div class="branch-head">Run on</div>
        <button class="branch-item"><span class="branch-item-ic">${X("laptop", 14)}</span><span class="branch-item-name">This computer</span><span class="branch-item-sub">needs the helper</span></button>
        <button class="branch-item current"><span class="branch-item-ic" style="color:var(--control-primary)">${X("cloud", 14)}</span><span class="branch-item-name light">Cloud</span><span class="branch-item-sub">Big · us-east-1</span><span class="branch-item-check" style="margin-left:8px;color:var(--text-primary)">${I("check", 14)}</span></button>
      </div>`);
      place(menu, pill, { above: true });
    },

    // 6. A cloud chat at work: browser steps run in your tab.
    "chat": async () => {
      markCloudTabs();
      cloudBar();
      expandFirstGroup();
      await wait(80);
      const first = $(".msg-user", messages());
      if (first) first.insertAdjacentElement("afterend", h(`<div class="sys-note" style="margin:2px auto 0">${ic(I("globe", 12))}<span>This cloud chat can read and click in your browser tabs. Settings → Cloud turns it off.</span></div>`));
    },

    // 7. Cloud status, from the Cloud chip.
    "cloud-sheet": async () => {
      markCloudTabs();
      const chip = cloudBar();
      await wait(60);
      const pop = h(`<div class="cl-pop" style="width:300px">
        <div class="cl-pop-head"><span class="cl-pop-title">Cloud</span><span class="cl-status"><span class="cl-live"></span>Running</span></div>
        <div class="cl-kv"><span class="cl-kv-key">Size</span><span class="cl-kv-val">Big · 16 vCPU · 32 GB<span class="cl-change">Change</span></span></div>
        <div class="cl-kv"><span class="cl-kv-key">Region</span><span class="cl-kv-val">us-east-1</span></div>
        <div class="cl-kv"><span class="cl-kv-key">Disk</span><span class="cl-kv-val"><span class="cl-meter"><span style="width:24%"></span></span>12 of 50 GB</span></div>
        <div class="cl-kv"><span class="cl-kv-key">Chats running</span><span class="cl-kv-val">2 of 3</span></div>
        <div class="cl-kv"><span class="cl-kv-key">Pauses</span><span class="cl-kv-val">after 30 min idle</span></div>
        <div class="cl-div"></div>
        <button class="branch-item"><span class="branch-item-ic">${X("pause", 14)}</span><span class="branch-item-name light">Pause now</span><span class="branch-item-sub">stops 2 chats</span></button>
        <button class="branch-item"><span class="branch-item-ic">${I("terminal", 14)}</span><span class="branch-item-name light">Open terminal</span></button>
        <button class="branch-item"><span class="branch-item-ic">${X("out", 14)}</span><span class="branch-item-name light">Open in Lizard</span></button>
      </div>`);
      place(pop, chip, { above: true, gap: 10 });
    },

    // 8. Folder picker for a cloud chat.
    "folder": async () => {
      const fl = $("#folder-btn .folder-label"); if (fl) fl.textContent = "landing";
      const harness = $("#harness-btn");
      const pill = h(`<button class="folder-btn cl-where">${ic(X("cloud", 14))}<span class="folder-label">Cloud</span></button>`);
      $(".cl-ic", pill).classList.add("cl-where-ic");
      (harness || $("#folder-btn")).insertAdjacentElement("afterend", pill);
      await wait(60);
      const menu = h(`<div class="cl-pop" style="width:290px">
        <div class="branch-head">Folders in the cloud</div>
        <button class="branch-item current"><span class="branch-item-ic">${I("folder", 14)}</span><span class="branch-item-name light">landing</span><span class="branch-item-sub">main</span><span class="branch-item-check" style="margin-left:8px;color:var(--text-primary)">${I("check", 14)}</span></button>
        <button class="branch-item"><span class="branch-item-ic">${I("folder", 14)}</span><span class="branch-item-name">api</span><span class="branch-item-sub">feat/billing</span></button>
        <button class="branch-item"><span class="branch-item-ic">${I("folder", 14)}</span><span class="branch-item-name">blog</span><span class="branch-item-sub">main</span></button>
        <div class="cl-div"></div>
        <button class="branch-item"><span class="branch-item-ic">${I("git-branch", 14)}</span><span class="branch-item-name light">Clone a repo…</span></button>
        <button class="branch-item"><span class="branch-item-ic">${X("upload", 14)}</span><span class="branch-item-name light">Upload from this computer…</span></button>
        <button class="branch-item"><span class="branch-item-ic">${I("plus", 14)}</span><span class="branch-item-name light">New folder…</span></button>
      </div>`);
      place(menu, $("#folder-btn"), { above: true });
    },

    // 9. Sending files from the Mac to the cloud chat.
    "files-send": async () => {
      const input = $("#composer-input");
      input.value = "Put the logos from brand-assets on the invoice page, then upload q4-invoices.pdf in the form on my open tab.";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await wait(1500);
      input.style.height = "60px";
      markCloudTabs();
      cloudBar();
      const chips = $("#context-chips");
      chips.classList.remove("hidden");
      chips.innerHTML = `
        <span class="ctx-chip cl-chip done"><span class="ctx-chip-ic">${I("check", 12)}</span><span class="ctx-chip-label">q4-invoices.pdf</span><span class="cl-chip-meta">2.1 MB</span><span class="ctx-chip-x">${I("x", 10)}</span></span>
        <span class="ctx-chip cl-chip"><span class="ctx-chip-ic">${X("upload", 12)}</span><span class="ctx-chip-label">brand-assets</span><span class="cl-chip-meta">38 files · 64%</span><span class="ctx-chip-x">${I("x", 10)}</span><span class="cl-chip-bar" style="width:64%"></span></span>`;
    },

    // 10. Getting a file back from the cloud.
    "files-get": async () => {
      markCloudTabs();
      cloudBar();
      await wait(80);
      let link = $$("a.path", messages()).at(-1);
      if (!link) {
        const code = $$(".md code", messages()).find((c) => c.textContent.includes("q4-report.pdf"));
        if (!code) return;
        link = h(`<a class="path" role="link">${code.textContent}</a>`);
        code.replaceWith(link);
      }
      link.style.background = "rgba(255,255,255,0.08)"; link.style.borderRadius = "4px";
      const menu = h(`<div class="cl-pop" style="width:230px">
        <button class="branch-item current"><span class="branch-item-ic">${X("download", 14)}</span><span class="branch-item-name light">Download</span><span class="branch-item-sub">1.4 MB</span></button>
        <button class="branch-item"><span class="branch-item-ic">${X("eye", 14)}</span><span class="branch-item-name light">Preview</span></button>
        <button class="branch-item"><span class="branch-item-ic">${I("copy", 14)}</span><span class="branch-item-name light">Copy path</span></button>
      </div>`);
      place(menu, link, { above: false, gap: 6 });
    },

    // 11. Laptop opened again: what finished while you were away.
    "away": async () => {
      markCloudTabs();
      cloudBar();
      const box = messages();
      const lastUser = $$(".msg-user", box).at(-1);
      if (lastUser) lastUser.insertAdjacentElement("beforebegin", h(`<div class="cl-away"><span>While you were away · finished 1:42 ago</span></div>`));
      const tabs = $$(".chat-tab:not(.active) .tab-dot");
      const other = $$(".chat-tab:not(.active)")[0]; if (other) other.classList.add("dot-unseen");
      box.insertAdjacentElement("afterbegin", h(`<div class="sys-note" style="margin:0 auto">${ic(X("cloud", 12))}<span>Sandbox woke up · 2 chats finished</span></div>`));
    },

    // 12. States the cloud can be in.
    "states": async () => {
      markCloudTabs();
      cloudBar("paused");
      const box = messages();
      box.innerHTML = "";
      box.appendChild(h(`<div class="cl-states">
        <div class="cl-state-label">Idle for 30 min</div>
        <div class="cl-note">${ic(X("pause", 14))}<span class="cl-note-text">Sandbox paused. Sending a message wakes it.</span><button class="cl-btn mini secondary">Wake</button></div>
        <div class="cl-state-label">Waking</div>
        <div class="cl-note"><span class="cl-spin sm"></span><span class="cl-note-text">Waking the sandbox…</span></div>
        <div class="cl-state-label">Laptop was closed mid-turn</div>
        <div class="cl-note warn">${ic(I("globe", 14))}<span class="cl-note-text">Your browser was offline, so 2 browser steps were skipped.</span></div>
        <div class="cl-state-label">Agent asked something while you were away</div>
        <div class="cl-note warn">${ic(I("warning", 14))}<span class="cl-note-text">Stopped while waiting for your answer. Reply to continue.</span></div>
        <div class="cl-state-label">Sandbox died and would not wake</div>
        <div class="cl-note ok">${ic(I("check", 14))}<span class="cl-note-text">The sandbox broke, so Studio started a new one. Your files are safe on the volume.</span></div>
        <div class="cl-state-label">No connection to Lizard</div>
        <div class="cl-note err">${ic(I("warning", 14))}<span class="cl-note-text">Can't reach the cloud. Retrying in 10 s.</span><button class="cl-btn mini secondary">Retry</button></div>
        <div class="cl-state-label">No usage left</div>
        <div class="cl-note err">${ic(I("warning", 14))}<span class="cl-note-text">Out of usage. Add a card to wake the sandbox.</span><button class="cl-btn mini">Add card</button></div>
        <div class="cl-state-label">Same account opened Studio on another computer</div>
        <div class="cl-note">${ic(X("laptop", 14))}<span class="cl-note-text">Cloud chats are open in another browser.</span><button class="cl-btn mini secondary">Take back</button></div>
      </div>`));
    },

    // 13. Settings → Cloud.
    "settings-cloud": async () => {
      $("#settings-btn").click();
      await wait(250);
      const modal = $(".settings-modal"); if (modal) modal.style.height = "820px";
      document.activeElement && document.activeElement.blur();
      const tabs = $("#settings-tabs");
      $$(".settings-tab", tabs).forEach((t) => t.classList.remove("active"));
      const cloudTab = h(`<button class="settings-tab active">Cloud</button>`);
      $$(".settings-tab", tabs)[0].insertAdjacentElement("afterend", cloudTab);
      const sw = (on) => `<button class="settings-switch${on ? " on" : ""}" type="button" role="switch" aria-checked="${on}"><span class="settings-switch-knob"></span></button>`;
      $("#settings-body").innerHTML = `
        <div class="settings-section"><div class="settings-section-title">Account</div>
          <div class="settings-kv"><span class="settings-kv-key">Signed in as</span><span class="settings-kv-val">acme-dev</span></div>
          <div class="settings-kv"><span class="settings-kv-key">Workspace</span><span class="settings-kv-val">Lizard Studio ${X("out", 12)}</span></div>
        </div>
        <div class="settings-section"><div class="settings-section-title">Sandbox</div>
          <div class="settings-kv"><span class="settings-kv-key">Status</span><span class="settings-kv-val settings-kv-status"><span class="settings-kv-dot ok"></span>Running · 2 chats</span></div>
          <div class="settings-kv"><span class="settings-kv-key">Size</span><span class="settings-kv-val" id="cl-size-val">Big · 16 vCPU · 32 GB ${I("caret-down", 12)}</span></div>
          <div class="settings-kv"><span class="settings-kv-key">Region</span><span class="settings-kv-val">us-east-1</span></div>
          <div class="settings-kv"><span class="settings-kv-key">Pause after idle</span><span class="settings-kv-val">30 min ${I("caret-down", 12)}</span></div>
          <div class="settings-kv"><span class="settings-kv-key">Persistent volume</span><span class="settings-kv-val"><span class="cl-meter"><span style="width:24%"></span></span>12 of 50 GB</span></div>
        </div>
        <div class="settings-section"><div class="settings-section-title">Browser and backups</div>
          <div class="settings-toggle-list">
            <div class="settings-toggle-row"><div class="settings-toggle-info"><div class="settings-toggle-name">Cloud chats can use this browser</div><div class="settings-toggle-sub">Read pages, click and type in your tabs.</div></div>${sw(true)}</div>
            <div class="settings-toggle-row"><div class="settings-toggle-info"><div class="settings-toggle-name">Nightly backup</div><div class="settings-toggle-sub">Copies /workspace to Managed Object Storage.</div></div>${sw(true)}</div>
          </div>
        </div>
        <div class="settings-section"><div class="settings-section-title">Delete</div>
          <p class="cl-danger-sub">Deletes the sandbox and the persistent volume with all cloud chats and files. Can't be undone.</p>
          <div class="cl-set-actions"><button class="cl-btn small secondary">Sign out</button><button class="cl-btn small danger">Delete cloud data</button></div>
        </div>`;
    },
    // 14. Settings → Cloud → Size menu.
    "settings-size": async () => {
      await window.cloudScreens["settings-cloud"]();
      await wait(60);
      const anchor = document.getElementById("cl-size-val");
      const menu = h(`<div class="cl-pop" style="width:300px">
        <div class="branch-head">Sandbox size</div>
        ${sizeRows("big").replace(/cl-size selected/, "cl-size selected")}
        <div class="cl-pop-foot">Changing size restarts the sandbox. Files stay; running chats stop.</div>
      </div>`);
      menu.style.zIndex = "80";
      document.body.appendChild(menu);
      const a = anchor.getBoundingClientRect(), p = menu.getBoundingClientRect();
      menu.style.position = "fixed";
      menu.style.left = Math.max(10, a.right - p.width) + "px";
      menu.style.top = (a.bottom + 6) + "px";
    },

    // 15. Confirm a size change while chats run.
    "size-confirm": async () => {
      markCloudTabs();
      cloudBar();
      bed().style.position = "relative";
      bed().appendChild(h(`<div class="cl-dialog-wrap"><div class="cl-dialog">
        <h3>Switch to Large?</h3>
        <p>8 vCPU · 16 GB, $0.065 an hour. The sandbox restarts at the new size; files and chats stay on the disk.</p>
        <div class="cl-note warn">${ic(I("warning", 14))}<span class="cl-note-text">2 chats are running. Switching now stops them.</span></div>
        <div class="cl-actions"><button class="cl-btn small secondary">Switch now</button><button class="cl-btn small solid">When chats finish</button></div>
      </div></div>`));
    },
  });
})();
