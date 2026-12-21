#!/bin/sh
# Turn this machine into a Stage Utility display.
#
#   curl -fsSL http://<server>/kiosk/install-linux.sh | sudo sh
#
# What it sets up:
#   • a device id, generated once and kept OUTSIDE any browser profile, so
#     clearing browser data or resetting a user cannot cost you a claim
#   • a launcher that finds the server by UDP broadcast and opens a browser at
#     the one URL that never changes
#   • a systemd service so it survives a reboot, and relaunches if the browser
#     dies
#
# Nothing here knows which display this is. The server decides that, once, when
# somebody sets it up on the Screens page.

set -eu

STATE_DIR=/var/lib/stage-utility-display
BIN=/usr/local/bin/stage-utility-kiosk
UNIT=/etc/systemd/system/stage-utility-kiosk.service
PORT="${STAGE_KIOSK_PORT:-8789}"
# Optional: skip discovery entirely, for a network where broadcast does not cross
# a VLAN.  sudo STAGE_SERVER=http://192.168.1.50 sh install-linux.sh
SERVER="${STAGE_SERVER:-}"

if [ "$(id -u)" -ne 0 ]; then
  echo "Run with sudo — the device id and the service both live outside your home directory." >&2
  exit 1
fi

echo "==> Installing the Stage Utility kiosk agent"

# The desktop user, by UID rather than by name.
#
# This used to be the shell's SUDO_USER written straight into the unit, which
# is wrong twice. Under the pi-gen first-boot path the installer runs from
# systemd, so SUDO_USER is unset and the unit hard-coded `pi` -- while the same
# image config sets DISABLE_FIRST_BOOT_USER_RENAME=0, so Imager renames that
# account and the unit then fails permanently with "Failed to determine user
# credentials." It also caught anyone installing from a root shell instead of
# sudo.
#
# UID 1000 is the desktop account on Raspberry Pi OS and survives the rename,
# because renaming changes the name and keeps the id. Resolved again at START
# time by the launcher, so even a rename after install is followed.
KIOSK_UID="${STAGE_KIOSK_UID:-1000}"
KIOSK_USER="$(getent passwd "$KIOSK_UID" | cut -d: -f1 || true)"
if [ -z "$KIOSK_USER" ]; then
  KIOSK_USER="${SUDO_USER:-pi}"
  echo "    no user with uid $KIOSK_UID; falling back to $KIOSK_USER"
fi
echo "    kiosk user: $KIOSK_USER (uid $KIOSK_UID)"

# ── Identity ────────────────────────────────────────────────────────────────
# Generated ONCE. Re-running the installer must never mint a new id, or an
# upgrade would silently orphan this screen's binding and need re-claiming.
mkdir -p "$STATE_DIR"
if [ ! -f "$STATE_DIR/device-id" ]; then
  if [ -r /proc/sys/kernel/random/uuid ]; then
    cat /proc/sys/kernel/random/uuid > "$STATE_DIR/device-id"
  else
    od -An -tx1 -N16 /dev/urandom | tr -d ' \n' > "$STATE_DIR/device-id"
  fi
  echo "    new device id: $(cat "$STATE_DIR/device-id")"
else
  echo "    keeping existing device id: $(cat "$STATE_DIR/device-id")"
fi
# The device's own secret. Generated here, presented on every enrolment, and
# pinned by the server the first time this screen is claimed. It is the device's
# to keep: there is no channel from a claim — which happens in somebody else's
# browser — back to a shell script on a wall.
if [ ! -f "$STATE_DIR/token" ]; then
  od -An -tx1 -N24 /dev/urandom | tr -d ' \n' > "$STATE_DIR/token"
fi
[ -n "$SERVER" ] && echo "$SERVER" > "$STATE_DIR/server" || true
chmod 644 "$STATE_DIR/device-id"
# The token is readable ONLY by the kiosk user -- it is the one thing standing
# between this screen and anything else on the network.
#
# Owned by that user, not by root. It was chmod 600 root:root while the unit ran
# as somebody else, so the launcher's `cat` returned empty, /enroll was called
# with no token, and authorise() is `if (!device || !secret) return null` --
# unconditionally null, including after the operator claims the screen. The Pi
# sat on the holding screen for ever and re-claiming never helped.
#
# The whole directory, because the launcher also writes Chromium's profile and
# the recorded server binding into it, and both were failing silently against a
# 0755 root-owned dir.
chown -R "$KIOSK_UID:$KIOSK_UID" "$STATE_DIR"
chmod 700 "$STATE_DIR"
chmod 600 "$STATE_DIR/token"

# ── Dependencies ────────────────────────────────────────────────────────────
# A browser, and socat for the discovery exchange. Both are in every Debian and
# Raspberry Pi OS repo; nothing is fetched from anywhere else.
if ! command -v chromium-browser >/dev/null 2>&1 && ! command -v chromium >/dev/null 2>&1; then
  echo "==> Installing chromium"
  apt-get update -qq || echo "==> apt-get update failed; installing from the package index already on disk"
  apt-get install -y -qq chromium-browser || apt-get install -y -qq chromium
fi
command -v socat >/dev/null 2>&1 || { echo "==> Installing socat"; apt-get install -y -qq socat; }
command -v unclutter >/dev/null 2>&1 || apt-get install -y -qq unclutter || true

# ── The launcher ────────────────────────────────────────────────────────────
cat > "$BIN" <<LAUNCHER
#!/usr/bin/env bash
# Find the server, show the display, and never give up.
set -u
STATE_DIR=$STATE_DIR
PORT=$PORT

BOUND_FILE="\$STATE_DIR/bound-to"
TOKEN_FILE="\$STATE_DIR/token"

# Only these characters reach the probe's JSON, so nothing read off this machine
# can end a string in it.
clean() { printf '%s' "\$1" | tr -cd 'A-Za-z0-9._:-'; }

ID="\$(clean "\$(cat "\$STATE_DIR/device-id")")"

# A discovery reply is unauthenticated: anything on the LAN can send one. Its url
# goes to Chromium and its serverId into every later probe, so both are held to the
# shapes a server sends (http://<lan ip>:<port>, a UUID) or the reply is not used.
# A url starting "--" would otherwise be a Chromium switch.
server_url() {
  local u="\$1" re='^https?://[A-Za-z0-9.-]+(:[0-9]{1,5})?\$'
  while [ "\${u%/}" != "\$u" ]; do u="\${u%/}"; done
  [[ \$u =~ \$re ]] && printf '%s' "\$u"
}
server_id() {
  local re='^[A-Za-z0-9._-]{1,128}\$'
  [[ \$1 =~ \$re ]]
}
field() { printf '%s' "\$2" | sed -n "s/.*\"\$1\":\"\\([^\"]*\\)\".*/\\1/p"; }

# The server this screen remembers, or nothing if the file holds anything else.
bound() {
  local b
  b="\$(cat "\$BOUND_FILE" 2>/dev/null || true)"
  server_id "\$b" && printf '%s' "\$b"
}

macs() {
  for f in /sys/class/net/*/address; do
    a="\$(clean "\$(cat "\$f" 2>/dev/null)")"
    [ -z "\$a" ] || [ "\$a" = "00:00:00:00:00:00" ] || printf '"%s",' "\$a"
  done | sed 's/,\$//'
}

# The mode this machine is actually DRIVING, straight from DRM — not what the
# browser thinks. The browser reports CSS pixels, which is the right number for
# laying out a view and the wrong one for "what is this TV doing": it cannot see
# a panel overscanning or negotiating an odd EDID mode. First connected output
# wins; a kiosk drives one screen.
mode() {
  for card in /sys/class/drm/card*-*; do
    [ -r "\$card/status" ] || continue
    [ "\$(cat "\$card/status")" = "connected" ] || continue
    m="\$(clean "\$(head -1 "\$card/modes" 2>/dev/null)")"
    [ -n "\$m" ] && { printf '%s' "\$m"; return; }
  done
}

# One probe, and whatever answers within two seconds. The server replies unicast,
# so this hears its own answer without needing anything open on this machine.
discover() {
  bound="\$(bound)"
  unreachable=\$1
  probe="{\"stageUtility\":\"discover\",\"v\":1,\"id\":\"\$ID\",\"macs\":[\$(macs)],\"hostname\":\"\$(clean "\$(hostname)")\",\"os\":\"Linux\""
  m="\$(mode)"
  [ -n "\$m" ] && probe="\$probe,\"mode\":\"\$m\""
  [ -n "\$bound" ] && probe="\$probe,\"boundTo\":\"\$bound\""
  [ "\$unreachable" = "1" ] && probe="\$probe,\"unreachable\":true"
  probe="\$probe}"
  printf '%s' "\$probe" | socat -T2 - UDP-DATAGRAM:255.255.255.255:\$PORT,broadcast,bind=:0 2>/dev/null | head -c 2048
}

# More than one server can answer in the two seconds. The answer kept is the one
# from the server this screen remembers, else one from a server that says it is
# set up there, else the last. A reply whose url or serverId is not a server's
# shape is dropped first, so it can be neither picked nor remembered.
pick() {
  bound="\$(bound)"
  replies=""
  while IFS= read -r r; do
    [ -n "\$r" ] || continue
    if [ -n "\$(server_url "\$(field url "\$r")")" ] && server_id "\$(field serverId "\$r")"; then
      replies="\$replies\$r"\$'\\n'
    else
      echo "[kiosk] ignored a discovery reply whose url or serverId is not a Stage Utility server's" >&2
    fi
  done < <(printf '%s' "\$1" | awk '{ gsub(/\\}\\{"stageUtility"/, "}\\n{\\"stageUtility\\""); print }')
  replies="\${replies%\$'\\n'}"
  mine=""
  [ -n "\$bound" ] && mine="\$(printf '%s\\n' "\$replies" | grep -F "\\"serverId\\":\\"\$bound\\"" | head -n 1)"
  claimed="\$(printf '%s\\n' "\$replies" | grep '"claimed":true' | head -n 1)"
  if [ -n "\$mine" ]; then printf '%s' "\$mine"
  elif [ -n "\$claimed" ]; then printf '%s' "\$claimed"
  else printf '%s\\n' "\$replies" | tail -n 1
  fi
}

# What this screen remembers, and puts in every probe as boundTo: a server that says
# it is set up there, forgotten when that same server says it no longer is. Every
# other server ignores a screen that names somebody else, so remembering one that
# merely answered would keep a released screen away from them for good. An
# answer that does not say either way, from a server older than the field, is
# remembered. Returns 1 when it has just forgotten its server.
remember() {
  srv="\$(field serverId "\$1")"
  [ -n "\$srv" ] || return 0
  claimed="\$(printf '%s' "\$1" | sed -nE 's/.*"claimed":(true|false).*/\\1/p')"
  if [ "\$claimed" != "false" ]; then
    printf '%s' "\$srv" > "\$BOUND_FILE"
  elif [ "\$srv" = "\$(cat "\$BOUND_FILE" 2>/dev/null)" ] && rm -f "\$BOUND_FILE"; then
    echo "[kiosk] server \$srv no longer has this screen set up; forgot it, so any server can set it up" >&2
    return 1
  fi
}

# One probe: the answer kept, remembered, and the address it gives. An answer that
# makes this screen forget its server is followed straight away by one more probe
# without it, so a server with its Screens page open can answer in this boot
# rather than the next. If none does, the address the old server gave stands.
find_server() {
  reply="\$(pick "\$(discover "\$1")")"
  url="\$(server_url "\$(field url "\$reply")")"
  if ! remember "\$reply"; then
    again="\$(find_server "\$1")"
    [ -n "\$again" ] && url="\$again"
  fi
  printf '%s' "\$url"
}

# A server= file skips discovery, for networks where broadcast does not cross.
URL=""
if [ -r "\$STATE_DIR/server" ]; then
  URL="\$(server_url "\$(cat "\$STATE_DIR/server")")"
  [ -n "\$URL" ] || echo "[kiosk] \$STATE_DIR/server is not an http:// or https:// address with only a host and port; finding the server by discovery instead" >&2
fi
if [ -z "\$URL" ]; then
  fails=0
  while [ -z "\$URL" ]; do
    # Say we cannot reach our server only after a real effort, so a slow boot is
    # not reported as a fault — and so another server does not offer to steal a
    # screen the moment ours is briefly quiet.
    [ "\$fails" -gt 30 ] && flag=1 || flag=0
    URL="\$(find_server "\$flag")"
    if [ -z "\$URL" ]; then
      fails=\$((fails + 1))
      # Two seconds while it might be booting, backing off to thirty so a screen
      # left on overnight is not shouting all night.
      if [ "\$fails" -lt 10 ]; then sleep 2; else sleep 30; fi
    fi
  done
fi

TOKEN="\$(clean "\$(cat "\$TOKEN_FILE" 2>/dev/null || true)")"
TARGET="\$URL/enroll?device=\$ID"
[ -n "\$TOKEN" ] && TARGET="\$TARGET&token=\$TOKEN"

# That address carries this screen's secret, so Chromium is not given it: its
# command line is readable by every account here (/proc/<pid>/cmdline), and its
# error page prints the address it failed to load. It opens a page only the kiosk
# user can read, which waits for the server to answer and then goes there. Every
# value in it is a checked address or cleaned text, so none can end a string.
START="\$STATE_DIR/start.html"
(umask 077; cat > "\$START" <<PAGE
<!doctype html>
<meta charset="utf-8">
<title>Stage Utility</title>
<style>html,body{height:100%;margin:0;background:#000;color:#777;font:2vw sans-serif;display:flex;align-items:center;justify-content:center}</style>
<p id="m"></p>
<script>
var server = "\$URL", target = "\$TARGET";
function go() {
  var ctl = new AbortController(), t = setTimeout(function () { ctl.abort(); }, 5000);
  fetch(server + "/api/version", { mode: "no-cors", cache: "no-store", signal: ctl.signal })
    .then(function () { location.replace(target); })
    .catch(function () {
      clearTimeout(t);
      document.getElementById("m").textContent = "Waiting for Stage Utility at " + new URL(server).host;
      setTimeout(go, 3000);
    });
}
go();
</script>
PAGE
)

CHROME=chromium-browser
command -v \$CHROME >/dev/null 2>&1 || CHROME=chromium

# --noerrdialogs and the restore-flag scrub together stop the "Restore pages?"
# bar after a power cut, which otherwise sits over the display until somebody
# walks to the wall and dismisses it.
PROFILE=\$STATE_DIR/chrome
mkdir -p "\$PROFILE/Default"
sed -i 's/"exit_type":"[^"]*"/"exit_type":"Normal"/; s/"exited_cleanly":false/"exited_cleanly":true/' \\
  "\$PROFILE/Default/Preferences" 2>/dev/null || true

exec \$CHROME \\
  --kiosk --noerrdialogs --disable-infobars --disable-session-crashed-bubble \\
  --disable-features=TranslateUI --check-for-update-interval=31536000 \\
  --user-data-dir="\$PROFILE" \\
  -- "file://\$START"
LAUNCHER
chmod +x "$BIN"

# ── Survive a reboot, and a browser that dies ──────────────────────────────
cat > "$UNIT" <<UNITFILE
[Unit]
Description=Stage Utility kiosk display
After=graphical.target network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$KIOSK_USER
Environment=DISPLAY=:0
ExecStart=$BIN
# The browser exiting is not a failure to give up on — it is the cue to
# re-discover, which is how a screen recovers when the server's address changed.
Restart=always
RestartSec=3

[Install]
WantedBy=graphical.target
UNITFILE

# Screen blanking is the difference between a display and a black rectangle.
if command -v xset >/dev/null 2>&1; then
  cat > /etc/xdg/autostart/stage-utility-noblank.desktop <<'BLANK'
[Desktop Entry]
Type=Application
Name=Stage Utility — no screen blanking
Exec=sh -c "xset s off; xset -dpms; xset s noblank"
BLANK
fi

systemctl daemon-reload
systemctl enable --now stage-utility-kiosk.service

echo
echo "==> Done. This screen is device $(cat "$STATE_DIR/device-id")"
echo "    Open Screens in Stage Utility and set it up under \"Not set up yet\"."
