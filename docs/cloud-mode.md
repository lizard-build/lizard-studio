# Cloud mode

Status: design agreed on 2026-12-04, not built yet. Platform work is in LIZARD-202.

In cloud mode, Studio's host runs in a sandbox on Lizard (lizard.build) instead of on the user's computer. The browser stays where it is: the agent still reads, clicks and types in the user's own tabs. The user installs only the extension, and turns keep running while the laptop sleeps.

## How it fits together

Every browser tool already runs in the extension: `browser-runtime.js` in the service worker drives tabs through `chrome.debugger`. The host only passes `browser` and `browserResult` frames along. So cloud mode swaps the pipe and keeps the frames.

```
Chrome service worker ──wss──► cloud-bridge.mjs (sandbox, port 8789, exposed)
   ▲  runs browser_* in                │ unix socket
   │  the user's tabs                  ▼
   └──── browserResult ◄──── router daemon ◄── claude-host ◄── claude
                                                  ▲
                              mcp-browser.mjs ──TCP 127.0.0.1
```

- The extension always dials out. Nothing listens on the user's computer. The bridge checks the exposed port's token and a bridge key: 32 random bytes the extension makes at setup and writes into the sandbox.
- The bridge is `sandbox/ide-bridge.mjs` from lizard-ide-backend, moved here as `src/host/cloud-bridge.mjs`. It forwards `browser` frames to the extension instead of refusing them. Lizard IDE keeps using it with the browser turned off.
- Where a chat runs is a per-chat setting, like its agent: this computer or the cloud. The worker holds both pipes (native messaging and the WebSocket), routes by chat id, and answers each `browser` frame on the pipe it came from, so request ids never clash.
- The worker sends a keepalive every 20 s. Since Chrome 116, WebSocket traffic keeps an MV3 worker alive, and the manifest already requires 116.

## Setup

1. **Sign in with Lizard.** OAuth with PKCE through `chrome.identity.launchWebAuthFlow`. The client id is a metadata document at `https://lizard.build/studio/oauth/client.json` that lists `https://<extension id>.chromiumapp.org/` for the store id and the unpacked id. This needs the `identity` permission, which shows no install warning. Access tokens live 1 hour; refresh tokens live 90 days and rotate, and reusing an old one revokes the whole chain. Only the worker refreshes, one request at a time, and keeps the refresh token in `chrome.storage.local`.
2. **Workspace and project "Lizard Studio"**, in us-east-1 only. Found by saved id, then by name, else created. The plan belongs to the user, so the new workspace bills the owner's Lizard Pro. A workspace of its own means no teammate can run commands in the box that drives the user's browser, the agent sign-in stays private, and the box does not take a slot in the user's other workspaces.
3. **Size.** Small, Medium, Large or Big; Big by default. Nano and Mini are left out: Nano takes no volume, and Mini is too tight for Claude Code. On the trial only Small is open, and a trial sandbox lives up to an hour, so Studio starts a new one on the same volume when it goes.
4. **Persistent volume first** (50 GB), **then the sandbox with it**: `timeoutMs: 0`, `withSessionKey: true`, metadata `lizardStudio: "host"`. A volume attaches only at create, so Studio never makes a sandbox without it.
5. **`setup.sh`** installs the host from npm at the version the panel expects, installs the bridge, bind-mounts the home folder from the volume, reinstalls recorded apt packages, starts the bridge and exposes port 8789.
6. **Claude sign-in** runs `/login` inside the sandbox: the user opens Claude's page and pastes the code. The sign-in lands in the home folder on the volume. Signing in through the project's Agents page needs the platform to accept Studio's OAuth client on those routes; that is optional for now.

## What lives on the volume

The volume mounts at `/workspace`. Anything not listed here may be lost when Studio replaces a broken sandbox.

| Path | Holds |
|---|---|
| `/workspace/<folders>` | code |
| `/workspace/.studio/home` | the whole home folder, bind-mounted at each boot: `~/.claude` (chats, transcripts, sign-in), `~/.codex`, git and gh config, `~/.ssh`, `~/.npm`, `~/.local`, shell history |
| `/workspace/.studio/inbox/<chat>` | files the user sent |
| `/workspace/.studio/state` | `chats.json` (turn ends for the unread badge), bridge key, `apt-packages` |

A sandbox death loses running processes, dev servers, `/tmp`, Docker images and the last unwritten lines of a turn in flight. The volume is a disk image on one server, so a nightly job copies `/workspace` (without `node_modules` and caches) to Managed Object Storage.

## Lifecycle

- **One sandbox per user** serves every cloud chat. Studio never deletes it. The one exception: a sandbox that fails to resume twice. Then Studio deletes it, waits for the volume to free up (a 409 `volume_attached` clears within about 6 minutes, when `firecracker-sweep` releases it), and creates a new one of the same size on the same volume.
- **Pause.** The bridge pauses its own sandbox with the session key after 30 minutes with no turn, no shell command and no browser connected. A dev server running in the background does not count. A watchdog restarts the bridge, or pauses the box if it can't.
- **Platform guard.** With `onTimeout: "pause"` (LIZARD-202), the end of a sandbox's lifetime pauses it instead of deleting it. The bridge keeps the deadline 2 hours ahead, so a box whose bridge and watchdog both hang still pauses within 2 hours.
- **Laptop closed.** Turns go on. Browser calls fail at once with the existing "Browser disconnected" error, and the agent carries on with other work. The bridge writes each turn's end to `chats.json`. When Chrome wakes, the worker resumes the sandbox in the background only if a turn was running when the connection dropped, then marks the finished chats unread. Otherwise the sandbox stays paused until the panel opens.
- **Questions while away.** A turn that waits 30 minutes for the user's answer with no browser connected is stopped cleanly, and the question stays in the chat.
- **Changing size.** `POST /api/sandboxes/:id/resize`: a running sandbox pauses with its files and comes back at the new size, which ends its processes; a paused one takes the new size at its next resume. Studio waits for running chats to finish unless the user picks "Switch now". The platform opens resize per account (`sandbox_resize_user_ids`); without it, Studio replaces the sandbox on the same volume.
- **Two browsers.** One browser holds the bridge at a time. A newer one takes over, and the bridge closes the old one with code 4009.

## Files

- **Sending.** The composer works as it does now. Text goes into the prompt and images go as images; any other file goes through `stashFile` over the WebSocket in 1 MB chunks and lands in `/workspace/.studio/inbox/<chat>/`, up to 1 GB. A dropped folder goes file by file, skipping `node_modules`, `.git` and `.DS_Store`.
- **Getting files back.** A path in an answer opens a menu: Download, Preview, Copy path. Download streams the file over the WebSocket into a Blob and saves it with `<a download>`, so the extension needs no `downloads` permission (that one shows a warning, and Chrome would turn the extension off until the user approves it again).
- **Web pages.** `browser_upload_file` already reads the file where the relay runs and streams it to the page (up to 25 MB). A download the agent starts in the page lands on the user's computer, out of the agent's reach, so cloud mode adds `browser_fetch_file(url, path)`: the worker fetches the URL inside the page, with its cookies, and streams the bytes to the sandbox.

## Security

Whoever can run code in the sandbox can drive the user's signed-in browser. Locally the risk is the same, but this box is on the internet. The defences:

1. A workspace of its own, with no members. If a member appears, Studio warns and stops giving the cloud the browser.
2. Two keys on the bridge port; the bridge key is compared with `timingSafeEqual`.
3. "Cloud chats can use this browser" in Settings → Cloud. When it is off, the worker answers `browser` frames with an error.
4. Chrome's debugger bar stays visible whenever a tab is being driven.
5. Sign out revokes the refresh-token chain, closes the bridge and pauses the sandbox.

## Platform facts this rests on (checked 2026-12-04)

- Workspace, project and sandbox routes accept OAuth tokens. Agent sign-in routes (`routes/agents.ts`) and `/api/ide/agent-env` refuse them (`denyOAuthToken`).
- Lizard has no idle auto-pause. The reaper deletes a sandbox past `expiresAt`, running or paused; LIZARD-202 adds `onTimeout: "pause"` (on `canary` as 1400f064, not in production yet).
- `timeoutMs: 0` means no deadline at all since 5da37bcf; the old 596-hour stop is gone.
- Big is 16 vCPU / 32 GB, $0.1296 an hour, paid plans only, US only. Pro runs 40 vCPU at once and up to 16 per sandbox.
- A paused sandbox bills its used disk at about $0.14 per GB-month; a volume bills its full size.

## Mockups

`test/e2e/cloud-preview.html` draws every screen on the real panel code. Serve the repo root (`python3 -m http.server 8791`) and open `test/e2e/cloud-preview.html?screen=<id>`:

`onboard-choice`, `onboard-size`, `onboard-pro` (trial), `onboard-setup`, `onboard-claude`, `newchat-where`, `chat`, `cloud-sheet`, `folder`, `files-send`, `files-get`, `away`, `states`, `settings-cloud`, `settings-size`, `size-confirm`.

Headless Chrome never makes the viewport narrower than 500 px, so shoot at 500. It also never fires `requestAnimationFrame` under `--virtual-time-budget`, so the preview waits with timers.

## Open items

- LIZARD-202 into `main` and production; us-east-1 must be listed in `sandbox_fast_pause_regions`; `onTimeout` in Lizard CLI, Lizard SDK, Lizard MCP and the docs.
- `sandbox_resize_user_ids` open for Studio users.
- Host Studio's OAuth client document on lizard.build.
- Optional: accept Studio's OAuth client on the agent sign-in routes and agent-env.
