# Lizard Studio for Mac

A native Mac app for the Lizard Studio cloud. Claude Code runs in your Lizard Studio sandbox on Lizard (lizard.build), as it does for the Chrome extension, and keeps going while the laptop sleeps. The app adds hands on this Mac: Claude can run shell commands and AppleScript, see the screen, click and type, copy files both ways, and drive Chrome. You approve each action, or choose what it may do without asking.

- One window for chats, plus Quick Ask: press ⌥Space anywhere for a floating prompt.
- The same cloud as the extension: one sandbox, the same Claude sign-in, chats the extension runs show up here too.
- No local agent. Nothing listens on your Mac; the app dials out to the sandbox.

## How it works

```
Lizard Studio.app ──wss──► cloud-bridge.mjs (sandbox, port 8789)
  runs mac_* and browser_*           │
  ops on this Mac                    ▼
                          router daemon ◄── claude-host ◄── claude
                                                 ▲
                         mcp-browser.mjs (servers `browser` and `mac`)
```

The app speaks the host protocol the extension speaks (see `docs/cloud-mode.md`). A chat it starts sends `device: "mac"` with `start`, and the host then gives Claude a second MCP server, `mac`, next to `browser`. Its tools reach the app as `browser` frames with ops named `mac_<tool>`:

| Tool | What it does on the Mac |
|---|---|
| `shell` | `zsh -l -c` with a timeout; exit code, stdout, stderr |
| `applescript` | AppleScript or JavaScript for Automation through `osascript` |
| `screenshot` | a display or one app's window, as an image Claude sees |
| `click`, `drag`, `scroll`, `type`, `key` | mouse and keyboard, in the last screenshot's pixels |
| `open` | URLs, files and apps |
| `apps` | displays, running apps, visible windows |
| `clipboard` | read or write text |
| `file_get`, `file_put` | copy a file into the sandbox or back, up to 200 MB |

The `browser_*` tools keep their names and run through AppleScript in Chrome (tabs, page text, snapshot with refs, clicks, typing, navigation, screenshots). Console and network logs need the extension.

Only one client holds the cloud at a time. Opening the Mac app moves the cloud from the extension and back again, as two browsers do today. When the extension holds it, `mac_*` calls fail at once with a clear error (bridge v6).

## Safety

- Settings → Mac picks the rule: ask every time (default), ask only before actions, allow everything, or off.
- An ask in the chat shows what will run: Allow, Allow for This Chat, or Deny. When you already allowed the call in Claude's own ask, the app does not ask again.
- An ask with no answer is refused after about three minutes.
- macOS asks for Accessibility (mouse and keyboard), Screen Recording (screenshots) and Automation (AppleScript) the first time a tool needs them.

## Build

On macOS 14 or later with Xcode 16:

```sh
cd mac
swift test                    # StudioCore: protocol, transcript, PKCE
bash scripts/bundle.sh 0.1.0  # dist/Lizard Studio.app and dist/Lizard-Studio-mac.zip
```

The `Mac app` workflow builds the same zip on every push that touches `mac/`. The app is signed ad hoc: the first time, right-click it and choose Open. A Developer ID signature and notarization would remove that step.

`StudioCore` is plain Foundation and also builds on Linux. `LiveBridgeTests` drives a real bridge, host and Claude when `STUDIO_TEST_BRIDGE` (a `ws://…/studio?k=…` URL) and `STUDIO_TEST_CWD` are set.

## Sign-in

- **Sign in with Lizard**: OAuth with PKCE through Lizard Studio's client, back to `http://127.0.0.1:47789/callback` (or ports 47790, 47791). Lizard matches redirect URIs exactly, so these must be listed in `public/studio/oauth/client.json` in lizard-client.
- **API key**: paste one from lizard.build → Settings → API keys. Only this kind of sign-in may create the cloud from scratch; an OAuth token can use one the extension already made.

## Not built yet

- Developer ID signing, notarization and auto-update.
- Console and network logs, dialogs and file uploads in Chrome without the extension.
- Both clients connected at once (the bridge serves one).
- Moving a chat from this Mac to the cloud.
