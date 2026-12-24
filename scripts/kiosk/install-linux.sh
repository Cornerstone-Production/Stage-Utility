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
# Everything the installer writes outside the state folder (the launcher, the
# unit) must be readable and runnable by others, whatever umask root has.
umask 022
# The ports a browser will not connect to: the Fetch standard's bad ports
# (fetch.spec.whatwg.org/#port-blocking), which Chromium blocks. A server on one
# would look down for ever, so both address checks refuse it. 0 is refused anyway.
BAD_PORTS="1 7 9 11 13 15 17 19 20 21 22 23 25 37 42 43 53 69 77 79 87 95 101 102 103 104 109 110 111 113 115 117 119 123 135 137 139 143 161 179 389 427 465 512 513 514 515 526 530 531 532 540 548 554 556 563 587 601 636 989 990 993 995 1719 1720 1723 2049 3659 4045 4190 5060 5061 6000 6566 6665 6666 6667 6668 6669 6679 6697 10080"
# Written into files that run or are read as root. The launcher checks the server
# address again each time it starts; this says so at the terminal instead.
# A port is 1-65535 and not a bad port, a host does not end in ".", and a host
# whose last label is a number (decimal, or 0x hex) is an IPv4 address of four
# 0-255 octets, because a browser refuses anything else.
ipv4_ok() {
  case $1 in *[!0-9.]*|.*|*.|*..*) return 1 ;; esac
  set -f; _ifs=$IFS; IFS=.
  # shellcheck disable=SC2086 # split on the dots, on purpose
  set -- $1
  IFS=$_ifs; set +f
  [ $# -eq 4 ] || return 1
  for o; do
    case $o in ????*|0?*) return 1 ;; esac
    [ "$o" -le 255 ] || return 1
  done
}
if [ -n "$SERVER" ]; then
  case $SERVER in *://*) ;; *) SERVER="http://$SERVER" ;; esac
  while [ "${SERVER%/}" != "$SERVER" ]; do SERVER="${SERVER%/}"; done
  case $SERVER in http://*|https://*) ;; *) SERVER="" ;; esac
  _hp=${SERVER#*://} _host=${SERVER#*://}; _host=${_host%%:*}; _port=${_hp#"$_host"}; _port=${_port#:}
  case $_hp in ''|:*|*:|*:*:*|*:*[!0-9]*|*:??????*|*[!A-Za-z0-9.:-]*) _hp="" ;; esac
  if [ -n "$_port" ] && [ -n "$_hp" ]; then
    if [ "$_port" -lt 1 ] || [ "$_port" -gt 65535 ]; then _hp=""; fi
    case " $BAD_PORTS " in *" ${_port#"${_port%%[!0]*}"} "*) _hp="" ;; esac
  fi
  case $_host in *.) _hp="" ;; esac
  _last=${_host##*.} _num=""
  case $_last in
    ''|*[!0-9]*) case $_last in 0[xX]*) case ${_last#0?} in *[!0-9A-Fa-f]*) ;; *) _num=1 ;; esac ;; esac ;;
    *) _num=1 ;;
  esac
  [ -z "$_num" ] || ipv4_ok "$_host" || _hp=""
  [ -n "$_hp" ] || { echo "STAGE_SERVER must be an http:// or https:// address with only a host and port" >&2; exit 1; }
fi
case $PORT in ''|*[!0-9]*) echo "STAGE_KIOSK_PORT must be a number" >&2; exit 1 ;; esac
case ${STAGE_KIOSK_UID:-1000} in ''|*[!0-9]*) echo "STAGE_KIOSK_UID must be a number" >&2; exit 1 ;; esac

echo "==> Installing the Stage Utility kiosk agent"

# The desktop user, by UID rather than by name: UID 1000 is the desktop account on
# Raspberry Pi OS, and Imager's first-boot rename changes its name but not its id.
# The unit names the uid too, so a rename after install is followed. With no uid
# 1000 it is the user who ran sudo, or pi, and from then on that user's own uid.
KIOSK_UID="${STAGE_KIOSK_UID:-1000}"
KIOSK_USER="$(getent passwd "$KIOSK_UID" | cut -d: -f1 || true)"
if [ -z "$KIOSK_USER" ]; then
  KIOSK_USER="${SUDO_USER:-pi}"
  echo "    no user with uid $KIOSK_UID; falling back to $KIOSK_USER"
  KIOSK_UID="$(id -u "$KIOSK_USER" 2>/dev/null)" || {
    echo "There is no user $KIOSK_USER to run the display as. Run with sudo from the desktop account, or set STAGE_KIOSK_UID." >&2
    exit 1
  }
fi
KIOSK_GID="$(id -g "$KIOSK_USER")"
echo "    kiosk user: $KIOSK_USER (uid $KIOSK_UID)"

# ── Identity ────────────────────────────────────────────────────────────────
# Generated ONCE. Re-running the installer must never mint a new id, or an
# upgrade would silently orphan this screen's binding and need re-claiming.
#
# The state folder belongs to the kiosk user, because the launcher runs as it and
# writes Chromium's profile and the server binding there, and it must read the
# token. So root makes and owns only the folder; everything inside is written as
# the kiosk user, and a symlink in it reaches nothing that user could not already
# touch. A symlink is refused anyway, rather than followed.
# runuser is in /usr/sbin, which a root shell from plain `su` on Debian does not
# have on its PATH.
RUNUSER="$(command -v runuser || true)"
[ -n "$RUNUSER" ] || [ ! -x /usr/sbin/runuser ] || RUNUSER=/usr/sbin/runuser
if [ -z "$RUNUSER" ]; then
  echo "runuser (from util-linux) was not found on PATH or in /usr/sbin; the installer needs it to write the state folder as $KIOSK_USER." >&2
  exit 1
fi
for f in "$STATE_DIR" "$STATE_DIR/device-id" "$STATE_DIR/token" "$STATE_DIR/server"; do
  if [ -L "$f" ]; then
    echo "$f is a symbolic link, which the installer will not write through. Remove it and run the installer again." >&2
    exit 1
  fi
done
mkdir -p "$STATE_DIR"
# -h, so a link inside is changed itself rather than what it points at. -R takes
# over files an older installer wrote as root.
chown -R -h "$KIOSK_UID:$KIOSK_GID" "$STATE_DIR"
chmod 700 "$STATE_DIR"
# The device's own secret is generated here too, presented on every enrolment and
# pinned by the server the first time this screen is claimed: there is no channel
# from a claim, in somebody else's browser, back to a script on a wall. umask 077,
# so it is never readable by anyone else, not even before its chmod.
# shellcheck disable=SC2016 # the script expands in the kiosk user's shell, with the folder as $1
"$RUNUSER" -u "$KIOSK_USER" -- sh -c '
  set -eu
  d=$1
  umask 077
  if [ -f "$d/device-id" ]; then
    echo "    keeping existing device id: $(cat "$d/device-id")"
  else
    if [ -r /proc/sys/kernel/random/uuid ]; then
      cat /proc/sys/kernel/random/uuid > "$d/device-id"
    else
      od -An -tx1 -N16 /dev/urandom | tr -d " \n" > "$d/device-id"
    fi
    echo "    new device id: $(cat "$d/device-id")"
  fi
  [ -f "$d/token" ] || od -An -tx1 -N24 /dev/urandom | tr -d " \n" > "$d/token"
  [ -z "$2" ] || echo "$2" > "$d/server"
  chmod 644 "$d/device-id"
  chmod 600 "$d/token"
' sh "$STATE_DIR" "$SERVER"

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
BAD_PORTS="$BAD_PORTS"

BOUND_FILE="\$STATE_DIR/bound-to"
TOKEN_FILE="\$STATE_DIR/token"

# systemd's journal already takes stderr, so unlike install-macos.sh's say() this does not log it twice.
say() { echo "\$1" >&2; }

# Only these characters reach the probe's JSON, so nothing read off this machine
# can end a string in it. Byte by byte (LC_ALL=C), as install-macos.sh's launcher,
# whose text this is too.
clean() { printf '%s' "\$1" | LC_ALL=C tr -cd 'A-Za-z0-9._:-'; }

ID="\$(clean "\$(cat "\$STATE_DIR/device-id")")"

# A discovery reply is unauthenticated: anything on the LAN can send one. Its url
# goes to Chromium and its serverId into every later probe, so both are held to the
# shapes a server sends (http://<lan ip>:<port>, a UUID) or the reply is not used.
# A url starting "--" would otherwise be a Chromium switch.
server_url() {
  local u="\$1" re='^https?://([A-Za-z0-9.-]+)(:([0-9]{1,5}))?\$' host port
  local o='(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])'
  case \$u in *://*) ;; *) u="http://\$u" ;; esac
  while [ "\${u%/}" != "\$u" ]; do u="\${u%/}"; done
  [[ \$u =~ \$re ]] || return 1
  host="\${BASH_REMATCH[1]}" port="\${BASH_REMATCH[3]}"
  # A port is 1-65535 and not a bad port (BAD_PORTS, above), a host does not end
  # in ".", and a host whose last label is a number (decimal, or 0x hex) is an
  # IPv4 address of four 0-255 octets, because a browser refuses anything else.
  if [ -n "\$port" ] && { [ "\$((10#\$port))" -lt 1 ] || [ "\$((10#\$port))" -gt 65535 ]; }; then return 1; fi
  [[ -n \$port && " \$BAD_PORTS " == *" \$((10#\$port)) "* ]] && return 1
  [[ \$host == *. ]] && return 1
  if [[ \${host##*.} =~ ^(0[xX][0-9A-Fa-f]*|[0-9]+)\$ ]] && ! [[ \$host =~ ^\$o\\.\$o\\.\$o\\.\$o\$ ]]; then return 1; fi
  printf '%s' "\$u"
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

# The replies in one probe's answer that are a server's shape, one per line. The
# rest are dropped and said, so they can be neither picked nor remembered.
valid() {
  local r out=""
  while IFS= read -r r; do
    [ -n "\$r" ] || continue
    if [ -n "\$(server_url "\$(field url "\$r")")" ] && server_id "\$(field serverId "\$r")"; then
      out="\$out\$r"\$'\\n'
    else
      say "[kiosk] ignored a discovery reply whose url or serverId is not a Stage Utility server's"
    fi
  done < <(printf '%s' "\$1" | awk '{ gsub(/\\}\\{"stageUtility"/, "}\\n{\\"stageUtility\\""); print }')
  printf '%s' "\${out%\$'\\n'}"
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
  valid "\$(printf '%s' "\$probe" | socat -T2 - UDP-DATAGRAM:255.255.255.255:\$PORT,broadcast,bind=:0 2>/dev/null | head -c 2048)"
}

# More than one server can answer in the two seconds. The answer kept is the one
# from the server this screen remembers, else one from a server that says it is
# set up there, else the first. discover() has already dropped any reply that is
# not a server's.
pick() {
  bound="\$(bound)"
  replies="\$(printf '%s' "\$1" | awk '{ gsub(/\\}\\{"stageUtility"/, "}\\n{\\"stageUtility\\""); print }')"
  mine=""
  [ -n "\$bound" ] && mine="\$(printf '%s\\n' "\$replies" | grep -F "\\"serverId\\":\\"\$bound\\"" | head -n 1)"
  claimed="\$(printf '%s\\n' "\$replies" | grep '"claimed":true' | head -n 1)"
  if [ -n "\$mine" ]; then printf '%s' "\$mine"
  elif [ -n "\$claimed" ]; then printf '%s' "\$claimed"
  else printf '%s\\n' "\$replies" | head -n 1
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
    say "[kiosk] server \$srv no longer has this screen set up; forgot it, so any server can set it up"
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
var server = "\$URL", host = "\${URL#*://}", target = "\$TARGET";
function go() {
  var ctl = new AbortController(), t = setTimeout(function () { ctl.abort(); }, 5000);
  fetch(server + "/api/version", { mode: "no-cors", cache: "no-store", signal: ctl.signal })
    .then(function () { location.replace(target); })
    .catch(function () {
      clearTimeout(t);
      document.getElementById("m").textContent = "Waiting for Stage Utility at " + host;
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
User=$KIOSK_UID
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
systemctl enable stage-utility-kiosk.service
# Restart, not start: on a re-run the old launcher is still running, and only a
# restart puts the new one in front of the screen before the next reboot.
systemctl restart stage-utility-kiosk.service

echo
echo "==> Done. This screen is device $("$RUNUSER" -u "$KIOSK_USER" -- cat "$STATE_DIR/device-id")"
echo "    Open Screens in Stage Utility and set it up under \"Not set up yet\"."
