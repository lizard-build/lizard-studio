# Cloud mode

In cloud mode, Studio's host runs in a sandbox on Lizard (lizard.build) instead of on the user's computer. The browser stays where it is: the agent still reads, clicks and types in the user's own tabs. The user installs only the extension, and turns keep running while the laptop sleeps.

Studio runs either in the cloud or on this computer, and each keeps its own chats (`rkChatV2Cloud` and `rkChatV2`). Settings → Cloud switches between them; the panel reloads.

## How it fits together

Every browser tool already runs in the extension: `browser-runtime.js` in the service worker drives tabs through `chrome.debugger`. The host only passes `browser` and `browserResult` frames along. Cloud mode swaps the pipe and keeps the frames.

```
Chrome service worker ──wss──► cloud-bridge.mjs (sandbox, port 8789, exposed)
   ▲  runs browser_* in                │ unix socket
   │  the user's tabs                  ▼
   └──── browserResult ◄──── router daemon ◄── claude-host ◄── claude
                                                  ▲
                              mcp-browser.mjs ──TCP 127.0.0.1
```

| File | Job |
|---|---|
| `src/cloud.js` | Worker. Lizard sign-in, cloud setup, and `StudioCloud.connectHost()`: a port that looks like `chrome.runtime.connectNative` but talks to the bridge over a WebSocket. |
| `src/session-runtime.js` | Takes its host port from `connectHost()`; refuses browser calls when the user turned browser access off; marks chats that finished while the browser was away. |
| `src/panel/cloud-panel.js` | Panel. Cloud setup screens, Settings → Cloud, the status chip, the cloud folder picker, downloads. |
| `src/host/cloud-bridge.mjs` | Sandbox. Links the extension to the host daemon; pauses the sandbox when idle; keeps its lifetime; files, folders, chats moved in from this computer and the sandbox's load for the panel. |
| `src/host/cloud-setup.sh` | Sandbox. Moves agent state onto the volume, installs the host from npm, starts the bridge. |

Lizard Crew, the Mac app ([lizard-build/lizard-bot](https://github.com/lizard-build/lizard-bot)), is a second client of the same bridge and protocol. It connects with `?client=mac` and says `cloudHello {client: "mac"}`, and the chats it starts send `device: "mac"` with `start`: the host then adds MCP server `mac` (the same relay with `RK_TOOLSET=mac`), whose `mac_*` ops the app runs on the Mac. It also answers the `browser_*` ops itself, through AppleScript in Chrome. While the extension holds the bridge, the bridge refuses `mac_*` ops itself (bridge v6).

The extension always dials out; nothing listens on the user's computer. The bridge checks the exposed port's token and a bridge key (on the volume). The worker sends a keepalive every 20 s: since Chrome 116, WebSocket traffic keeps an MV3 worker alive.

## Setup

1. **Sign in with Lizard.** OAuth with PKCE in an ordinary tab. The tab ends on the redirect URI `https://<extension id>.chromiumapp.org/` (from `chrome.identity.getRedirectURL()`); no page answers there, so the worker reads the code from the tab's URL (`tabs.onUpdated`) and closes the tab. Closing the tab cancels the sign-in; another click closes the old tab and starts over. The flow sits in `storage.session`, so a worker restart mid-sign-in still finishes it. Studio does not use `chrome.identity.launchWebAuthFlow`: its popup window stays hidden until the first page loads, people lost it, and while it lived Chrome refused every new sign-in with "Only one web auth flow is allowed at a time". The client id is `https://lizard.build/studio/oauth/client.json`, served by lizard-client from `public/studio/oauth/client.json`; it lists the redirect URIs of the store build (`kgbaeoalmkabpoglpjcdmppdmcipfdeh`) and the unpacked build (`nhcgkijjijdinhldjohkmbbgjokobecd`). Access tokens live 1 hour; refresh tokens rotate and live 90 days. Only the worker refreshes, one request at a time.
2. **Size.** Small, Medium, Large or Big; Big by default. A trial account gets Small only (the trial caps a sandbox at 4 vCPU and an hour of life; Studio then starts a new one on the same volume).
3. **Workspace and project "Lizard Studio"** in us-east-1, found by saved id, then by name, else created. A workspace of its own means no teammate can run commands in the box that drives the user's browser.
4. **Persistent volume `studio-data`** (50 GB, `getOrCreate`), **then the sandbox** with it: template `claude`, `timeoutMs` 2 h with `onTimeout: "pause"`, `withSessionKey`, metadata `lizardStudio: "host"`. A volume attaches only at create, so Studio never makes a sandbox without it. A 409 `volume_attached` clears within minutes (`firecracker-sweep`); Studio retries for 7.
5. **`cloud-setup.sh`** through Lizard's exec API: the worker unpacks the newest `@lizard-build/lizard-studio-host` from npm in the sandbox and runs its `cloud-setup.sh ensure <sandbox id>`. It prints the bridge key; the worker then exposes port 8789 and connects.
6. **Claude sign-in** is Studio's usual `/login`: the host runs `claude auth login`, the panel shows the link, the user pastes the code. The sign-in lands in `~/.claude` on the volume.

From then on, opening the panel takes one GET (sandbox status) and a WebSocket: about 2–3 s. A paused sandbox wakes in about 10 s (resume, setup again, connect).

## What lives on the volume

`cloud-setup.sh` links these from the home folder to `/workspace/.studio/home`: `.claude`, `.claude.json`, `.codex`, `.ssh`, `.config/gh`, `.npm`, `.gitconfig`, `.bash_history`. Code lives in `/workspace/<folders>`. `/workspace/.studio/state` holds the bridge key, `config.json` (sandbox id, idle minutes) and `chats.json` (when each chat's turn ended). Package names in `/workspace/.studio/apt-packages` are installed again on a new sandbox.

A sandbox death loses running processes, `/tmp`, Docker images and the last unwritten lines of a turn in flight.

## Lifecycle

- **One sandbox per user**, never deleted by Studio except one that cannot start (crashed and won't resume, or gone): Studio then creates a new one on the same volume.
- **Idle pause.** The bridge pauses its own sandbox with its session key after 30 minutes (Settings → Cloud: 15 min to 2 h, or never) with no turn, no composer shell command and no extension connected. A turn waiting for an answer nobody can give is stopped first; its question stays in the chat.
- **Guard.** The bridge sets the lifetime to 2 hours with `onTimeout: "pause"` and renews it every hour. If the bridge dies, the platform pauses the sandbox within 2 hours. The bridge runs under a shell loop that restarts it.
- **Laptop closed.** Turns go on. Browser calls fail at once with a clear error and the agent continues without the browser. When the panel connects again, the worker reads `chats.json` through the bridge (`cloudHello`) and marks chats that finished meanwhile as unread.
- **Changing size** (Settings → Cloud) calls `POST /api/sandboxes/:id/resize`: the sandbox restarts at the new size; files and chats stay.
- **Two browsers.** One holds the bridge; a newer connection takes over (close code 4009). The older one shows "Cloud chats are open elsewhere" with Take back, and does not reconnect on its own.

## Files

- **Sending.** The composer works as on this computer: binary attachments go through `stashFile` (up to 32 MB) and land in the host's folder in the sandbox.
- **Getting files back.** In cloud mode a click on a path in an answer downloads the file (up to 1 GB, in 512 KB chunks over the WebSocket) to the Downloads folder.
- **Folders.** The folder button lists `/workspace`, clones a repository, makes a new folder, or takes a typed path.

## Moving a chat to the cloud

In the chat list, the dot of a chat on this computer is a button. It opens "Runs on" with **Move to the cloud**:

1. The panel stops the chat's agent on this computer, so the session can't change while it is copied.
2. The helper packs the folder and the session into one `.tar.gz` (`exportChat`, host v44). In a git repository it takes what `git ls-files --cached --others --exclude-standard` lists, the `.git` folder and ignored `.env` files. Elsewhere it takes everything but `node_modules`, `.venv` and a few other heavy folders. The limit is 5 GB of files, so a video project keeps its footage and renders. A chat in a subfolder of a repository takes the whole repository. A chat started in the home folder, Desktop, Documents or Downloads is a chat, not a project: when that folder is over the limit, only the chat moves (its session, subagents and memory) and the cloud gets an empty folder of the same name (`folderLeft` in the reply and in `studio-move.json`). Any other folder over the limit still refuses to move.
3. Meanwhile the panel wakes the cloud. It reads the archive in 512 KB chunks and sends them to the bridge, six at a time (`cloudUploadStart`, `cloudUploadPart`; bridge v5 takes up to 6 GB packed).
4. The bridge unpacks it (`cloudMoveIn`). The folder becomes `/workspace/<name>`, or `<name>-2` when the name is taken. A Claude session goes to `~/.claude/projects/<new folder, encoded>/<id>.jsonl`, with its `<id>/` folder and the folder's auto memory (`memory/`, unless the cloud has one for it already); a Codex rollout keeps its `sessions/<yyyy>/<mm>/<dd>/` path. Every `cwd` field that named the old folder names the new one, line for line, so history pages still line up.
5. The chat now runs in the cloud and resumes the same session. Its next prompt carries one hidden line that tells the agent where the folder went.

A note in the chat shows each step with a bar: files counted, then packed (of the total), then uploaded, with what is left and about how long. Cancel stops the move until the bridge starts unpacking; the helper stops packing and both copies of the archive go.

Nothing on this computer changes: the folder and the session stay. A chat with nothing said yet just changes place, as from the place chip. A bridge older than v4 never answers the upload; after 30 s the panel asks the user to pause the cloud, which updates the bridge as it wakes. A v4 bridge answers an archive over 1 GB with "Bad upload size.", and the panel asks for the same pause.

## Sandbox load

When the open chat runs in the cloud, the usage popover (the ring in the composer) ends with the sandbox's CPU (and the 1-minute load average), memory in use (`MemTotal − MemAvailable`) and the `/workspace` disk. The panel sends `cloudStats` to the bridge (v3 and up) every 3 s while the popover is open, and only while the cloud is connected, so the popover never wakes a paused sandbox. An older bridge never answers; after 6 s the popover says "Load unavailable".

## Security

Whoever can run code in the sandbox can drive the user's signed-in browser. The defences: a workspace of its own; two keys on the bridge port; "Cloud chats can use this browser" in Settings → Cloud (off: the worker refuses browser calls); Chrome's debugger bar; Sign out pauses the sandbox and drops the tokens.

## Testing

- `test/e2e/cloud-mode.html?cloud=<signedout|trial|setup|error|connected|settings>` draws the real cloud screens on the panel test bed.
- `test/e2e/cloud-preview.html?screen=<id>` keeps the design mockups.
- `test/e2e/cloud-mode.html?cloud=mixedmove&docked=1` opens the dot's "Runs on" box on a chat from this computer; `cloud=mixedmoving` shows that chat's move halfway through packing.
- `test/unit/chat-move.test.mjs` packs a real git repository with the host's code, sends it to a bridge over its WebSocket, and checks the folder, the branch, the edits not yet committed and the session in its new place.
- The live path was tested with the unpacked extension loaded into a separate headless Chrome (`Extensions.loadUnpacked` over `--remote-debugging-pipe` with `--enable-unsafe-extension-debugging`): the panel connected to a test sandbox in 3 s, and the agent's MCP relay in the sandbox opened a tab, read its text and took a screenshot in that Chrome.

## Not built yet

- Waking the sandbox in the background when Chrome starts, to mark finished chats before the panel opens.
- Larger file uploads from the composer (over 32 MB).
- Moving a chat from the cloud back to this computer.
- `browser_fetch_file` for downloads the agent starts on a web page.
- A nightly copy of `/workspace` to Managed Object Storage.
- Recording apt installs automatically (the replay list exists).
- Running local and cloud chats side by side in one panel.
