#!/bin/bash
# Lizard Studio cloud setup. The extension runs it in the user's Studio sandbox through
# Lizard's exec API after every create and resume:
#
#   cloud-setup.sh ensure <sandbox id> [api base]
#
# It keeps the agents' state on the persistent volume (/workspace), installs or updates
# the Studio host from npm, and starts the bridge (cloud-bridge.mjs) under a small loop
# that restarts it. Safe to run again at any time.
#
# Prints "@@KEY@@<bridge key>" and "@@HOST@@<host version>" last.
set -e
mode=${1:-ensure}
sbx=$2
api=${3:-https://lizard.build}
case "$sbx" in ''|*[!A-Za-z0-9_.-]*) echo "bad sandbox id" >&2; exit 2 ;; esac
case "$api" in https://*) ;; *) echo "bad api base" >&2; exit 2 ;; esac
[ -d /workspace ] || { echo "No /workspace: the Studio volume is not attached" >&2; exit 3; }

S=/workspace/.studio
mkdir -p "$S/state" "$S/home" "$S/inbox"
chmod 700 "$S" "$S/state" "$S/home"

# ---- agent state lives on the volume ----------------------------------------------
# Folders and files a fresh sandbox would lose: sign-ins, chats, transcripts, git and gh
# config, SSH keys, shell history. The first run moves what the template has onto the
# volume; every later sandbox links to it.
keep() { # keep <path under $HOME> dir|file
  local p=$1 kind=$2 home="$HOME/$1" vol="$S/home/$1"
  [ -L "$home" ] && [ "$(readlink "$home")" = "$vol" ] && return 0
  mkdir -p "$(dirname "$vol")" "$(dirname "$home")"
  if [ -e "$home" ] && [ ! -L "$home" ]; then
    if [ ! -e "$vol" ]; then mv "$home" "$vol"; else rm -rf "$home"; fi
  fi
  if [ ! -e "$vol" ]; then
    if [ "$kind" = dir ]; then mkdir -p "$vol"; else : > "$vol"; fi
  fi
  rm -f "$home"
  ln -s "$vol" "$home"
}
for d in .claude .codex .ssh .config/gh .npm; do keep "$d" dir; done
for f in .claude.json .gitconfig .bash_history; do keep "$f" file; done
chmod 700 "$S/home/.ssh" 2>/dev/null || true

# Claude Code: skip the first-run screens and trust /workspace; this machine is the sandbox.
node -e '
  const fs = require("fs"); const f = process.argv[1];
  let j = {}; try { j = JSON.parse(fs.readFileSync(f, "utf8") || "{}"); } catch {}
  j.hasCompletedOnboarding = true; j.bypassPermissionsModeAccepted = true;
  j.projects = j.projects || {}; j.projects["/workspace"] = { ...(j.projects["/workspace"] || {}), hasTrustDialogAccepted: true };
  fs.writeFileSync(f, JSON.stringify(j, null, 2));
' "$HOME/.claude.json"

# Packages the agent installed with apt come back on a new sandbox.
if [ -s "$S/apt-packages" ] && [ ! -f /tmp/.studio-apt-done ]; then
  (export DEBIAN_FRONTEND=noninteractive; { apt-get install -y -qq $(sort -u "$S/apt-packages") || { apt-get update -qq && apt-get install -y -qq $(sort -u "$S/apt-packages"); }; } >/tmp/studio-apt.log 2>&1; touch /tmp/.studio-apt-done) &
fi

# ---- the Studio host, from npm ----------------------------------------------------
H=$HOME/.lizard-studio/host
mkdir -p "$H"
want=""
if [ -n "$STUDIO_HOST_SRC" ]; then
  # Development: a host copied in by hand.
  want="dev-$(cat "$STUDIO_HOST_SRC"/*.mjs | sha1sum | cut -c1-12)"
  if [ "$(cat "$H/.version" 2>/dev/null)" != "$want" ]; then
    cp -R "$STUDIO_HOST_SRC"/. "$H"/
    echo "$want" > "$H/.version"
  fi
else
  # The npm package this script came from (the extension unpacks it and sets
  # STUDIO_HOST_PKG), else the newest one on npm.
  pkg=$STUDIO_HOST_PKG
  if [ -z "$pkg" ]; then
    pkg=$(mktemp -d)/package
    tarball=$(curl -fsSL --retry 3 -m 30 https://registry.npmjs.org/@lizard-build/lizard-studio-host/latest \
      | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).dist.tarball))')
    curl -fsSL --retry 3 -m 120 "$tarball" | tar xz -C "$(dirname "$pkg")"
  fi
  want=$(node -p 'require(process.argv[1]).version' "$pkg/package.json")
  if [ "$(cat "$H/.version" 2>/dev/null)" != "$want" ] || [ ! -f "$H/router.mjs" ] || [ ! -f "$H/cloud-bridge.mjs" ]; then
    cp -R "$pkg/src/host/." "$H/"
    echo "$want" > "$H/.version"
  fi
fi

# ---- the bridge ------------------------------------------------------------------
[ -s "$S/state/bridge-key" ] || (umask 077; head -c 24 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n' > "$S/state/bridge-key")
node -e '
  const fs = require("fs"); const f = process.argv[1];
  let j = {}; try { j = JSON.parse(fs.readFileSync(f, "utf8")); } catch {}
  j.sandboxId = process.argv[2]; j.api = process.argv[3];
  if (!Number.isFinite(j.idleMinutes)) j.idleMinutes = 30;
  fs.writeFileSync(f, JSON.stringify(j), { mode: 0o600 });
' "$S/state/config.json" "$sbx" "$api"

# A bridge from an older host restarts on the new code (its loop starts it again).
if [ "$(cat "$S/state/bridge-version" 2>/dev/null)" != "$want" ]; then
  pkill -f "$H/cloud-bridge.mjs" 2>/dev/null || true
  echo "$want" > "$S/state/bridge-version"
  sleep 0.5
fi
if ! pgrep -f "^studio-bridge-loop" >/dev/null 2>&1; then
  # Only the last command may go to the background: "cd && cmd &" would leave a shell
  # holding exec's output pipe, and Lizard's exec would wait for it.
  (cd /workspace; IS_SANDBOX=1 setsid nohup bash -c 'exec -a studio-bridge-loop bash -c "while true; do node \"$0\"; sleep 2; done"' "$H/cloud-bridge.mjs" >>"$S/state/bridge.out" 2>&1 </dev/null &)
fi
for i in $(seq 1 100); do curl -fsS -m 1 http://127.0.0.1:8789/health >/dev/null 2>&1 && break; sleep 0.1; done
curl -fsS -m 2 http://127.0.0.1:8789/health >/dev/null || { echo "The Studio bridge did not start; see $S/state/bridge.log" >&2; tail -5 "$S/state/bridge.out" >&2 || true; exit 4; }

printf '@@HOST@@%s\n' "$want"
printf '@@KEY@@%s\n' "$(cat "$S/state/bridge-key")"
