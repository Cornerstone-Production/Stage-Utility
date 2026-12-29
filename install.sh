#!/usr/bin/env bash
#
# Stage Utility installer — Linux and macOS.
#
#   curl -fsSL https://raw.githubusercontent.com/Cornerstone-Production/Stage-Utility/main/install.sh | sudo bash
#
# Downloads the release archive for this machine, verifies it against the
# published checksums, and registers an auto-starting service. Nothing is built
# here and no toolchain is needed: the archive carries its own Node runtime.
#
# Options (environment):
#   STAGE_TRACK=main|beta   which release line to follow      (default: main)
#   STAGE_VERSION=v1.9.2    pin an exact release              (default: newest)
#   STAGE_PREFIX=/opt/…     where to install
#   STAGE_DATA=/var/lib/…   where config and history live
#   STAGE_PORT=8788         the port to serve on
#   STAGE_NO_SERVICE=1      install the files, register nothing
#
set -euo pipefail

# Take the token the server made for this update (main/services/update/exit-for-update.ts)
# out of the environment, into a shell variable that is not exported, so nothing this
# script starts inherits it. Called first thing, before anything is started.
take_exit_token() {
  EXIT_TOKEN="${STAGE_UPDATE_EXIT_TOKEN:-}"
  unset STAGE_UPDATE_EXIT_TOKEN
}

take_exit_token

# Also spelled in main/services/github-repo.ts and the other installers.
REPO="${STAGE_REPO:-Cornerstone-Production/Stage-Utility}"
TRACK="${STAGE_TRACK:-main}"
PORT="${STAGE_PORT:-8788}"
SERVICE_NAME="stage-utility"
# The macOS launchd job. Not derived from SERVICE_NAME: that is a fixed string
# (nothing sets it), and this is a reverse-DNS name in its own right. Installs
# made before this label existed registered com.cornerstone.${SERVICE_NAME}; an
# in-app update never rewrites the plist, so those keep it until this script is
# run again, which migrates them below. The app's updater accepts both
# (main/services/update/launchd-label.ts).
LAUNCHD_LABEL="com.stageutility.server"
LEGACY_LAUNCHD_LABEL="com.cornerstone.${SERVICE_NAME}"
LAUNCHD_DIR="/Library/LaunchDaemons"
LAUNCHD_PLIST="${LAUNCHD_DIR}/${LAUNCHD_LABEL}.plist"
LEGACY_PLIST="${LAUNCHD_DIR}/${LEGACY_LAUNCHD_LABEL}.plist"

# Colour only for a human at a terminal. When the app drives this the output is
# redirected to log files, where escape codes are noise that also break grep.
if [ -t 1 ]; then C_INFO=$'\033[1;36m'; C_WARN=$'\033[1;33m'; C_ERR=$'\033[1;31m'; C_OFF=$'\033[0m'
else C_INFO=""; C_WARN=""; C_ERR=""; C_OFF=""; fi

say()  { printf '%s==>%s %s\n' "$C_INFO" "$C_OFF" "$*"; }
warn() { printf '%s warn%s %s\n' "$C_WARN" "$C_OFF" "$*" >&2; }
die()  { printf '%serror%s %s\n' "$C_ERR" "$C_OFF" "$*" >&2; write_result false "$*"; exit 1; }
# A read or download that failed before anything was changed: the release was not tried,
# and the app tries it again at its next scheduled time ("untried" in the result).
die_untried() { printf '%serror%s %s\n' "$C_ERR" "$C_OFF" "$*" >&2; write_result false "$*" untried; exit 1; }

# ── Update protocol (optional) ────────────────────────────────────────────────
# When the app drives this script it passes these paths and reads them back to
# narrate the update; a human running the installer by hand passes neither and
# both helpers become no-ops. The format matches scripts/update.sh exactly,
# because the app's poller already knows how to read it — which is why driving
# the installer from the app needs no UI change at all.
#
# "Matches exactly" is load-bearing and was once merely claimed: this wrote
# {ok,error,at} while updater.ts reads {ok,finishedAt,log}. The poller compares
# `Date.parse(finishedAt) >= applyStartedAt`, and Date.parse(undefined) is NaN,
# so every result written here was silently discarded — a clean failure that had
# already explained itself surfaced as the watchdog's 10-minute "stopped
# responding". The field names below are a contract with readResult().
_now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
write_progress() {
  [ -n "${STAGE_UPDATE_PROGRESS:-}" ] || return 0
  printf '{"step":"%s","at":"%s"}' "$1" "$(_now)" >"$STAGE_UPDATE_PROGRESS" 2>/dev/null || true
}
# Error text goes into a JSON string, and these messages are multi-line and
# contain quotes. Left raw they produce a file JSON.parse rejects - and the
# result file is precisely what tells the UI an update is over, so an
# unparseable one puts it back to waiting forever on a run that has already
# failed. Backslash and quote are escaped; every control character (newlines
# included) collapses to a space.
_json_escape() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' | tr '\n\r\t' '   '
}
write_result() {
  [ -n "${STAGE_UPDATE_RESULT:-}" ] || return 0
  printf '{"ok":%s,"finishedAt":"%s","log":"%s"%s}' "$1" "$(_now)" "$(_json_escape "${2:-}")" "${3:+,\"untried\":true}" \
    >"$STAGE_UPDATE_RESULT" 2>/dev/null || true
}
# Any unexpected failure reports too, so the UI can never wait forever on a run
# that has already died.
trap 'write_result false "installer failed - see the server log"' ERR

# ── Where this script's output goes ───────────────────────────────────────────
# The app spawns the installer detached with stdio ignored, so ANYTHING printed
# here is thrown away unless it is written to a file. That is the difference
# between "the update failed" and knowing which step failed and why.
#
# STAGE_UPDATE_LIVE_LOG is tailed into /log while the update runs; STAGE_UPDATE_LOG
# is the persistent record that survives the restart. Everything - including curl
# and tar errors on stderr - goes to both, and still to the console for a human
# running this by hand.
_logs=""
[ -n "${STAGE_UPDATE_LIVE_LOG:-}" ] && _logs="$_logs $STAGE_UPDATE_LIVE_LOG"
[ -n "${STAGE_UPDATE_LOG:-}" ] && _logs="$_logs $STAGE_UPDATE_LOG"
if [ -n "$_logs" ]; then
  # shellcheck disable=SC2086 # $_logs is a space-separated list of paths, meant to split
  exec > >(tee -a $_logs) 2>&1
fi

# Timestamped so a slow step is visible as a gap rather than having to be guessed.
log() { printf '[install %s] %s\n' "$(date -u +%H:%M:%SZ)" "$*"; }

# Ask the running server whether it may restart now: its update lock holds a
# restart while a service is live, a recorder is open, or the service state is
# not yet known. An update script can finish long after it started (a stalled
# one may resume hours later), so only an answer at the restart counts. Only a
# refused connection means the server is down, with nothing to interrupt. A
# server that is slow or busy, or any other failure to ask, holds the restart
# while the server's process still runs; once that process is gone, the restart
# goes ahead. Only a 2xx answer whose mayRestart is true (JSON: spacing does not
# matter, case does) restarts; any other answer, an error status included, holds
# whatever the pid. The same function is in scripts/update.sh and
# install.sh, and its PowerShell twin in update.ps1 and install.ps1; each script is
# fetched and run on its own, so none can load another's. scripts/update-scripts.test.ts
# holds the bash pair and the PowerShell pair to the same text and runs all four on
# the same answers.
# Prints what it decided; returns 0 to restart, 1 to hold.
may_restart() {
  [ -n "${STAGE_UPDATE_SERVER_URL:-}" ] || return 0
  local answer rc why pid="${STAGE_UPDATE_SERVER_PID:-}" go='"mayRestart"[[:space:]]*:[[:space:]]*true'
  if ! command -v curl >/dev/null 2>&1; then
    why="no curl"
  elif answer="$(curl -fsS --max-time 10 --max-redirs 0 "$STAGE_UPDATE_SERVER_URL/api/update/may-restart" 2>&1)"; then
    if [[ "$answer" =~ $go ]]; then return 0; fi
    echo "restart held: the server says a service is under way (${answer:0:300}); the new build is installed and waits for a restart from Settings"
    return 1
  else
    rc=$?
    if [ "$rc" -eq 7 ]; then
      echo "the server refused the may-restart question (curl exit 7): it is down, so there is nothing to interrupt; restarting"
      return 0
    fi
    # An error status (curl -f, exit 22) is an answer, and not a yes.
    if [ "$rc" -eq 22 ]; then
      echo "restart held: the server says a service is under way (${answer:0:300}); the new build is installed and waits for a restart from Settings"
      return 1
    fi
    why="curl exit $rc"
  fi
  if [ -z "$pid" ]; then
    echo "restart held: the server did not answer whether it may restart ($why) and no server pid was given, so a service may be under way; the new build is installed and waits for a restart from Settings"
    return 1
  fi
  if kill -0 "$pid" 2>/dev/null; then
    echo "restart held: the server did not answer whether it may restart ($why) but its process (pid $pid) is still running, so a service may be under way; the new build is installed and waits for a restart from Settings"
    return 1
  fi
  echo "could not ask the server whether it may restart ($why) and its process (pid $pid) has exited; restarting, since nothing is running to interrupt"
  return 0
}

# The server's start time and command line. A pid alone does not name it for long:
# an update can run for an hour, and a server that exits meanwhile frees its number
# for any other process. Read as the script starts, while the server that spawned it
# runs, and again just before it is signalled. Empty when no such process runs. On
# Linux the start time is /proc's count of clock ticks since boot (field 22 of stat,
# counted after the command name, which may hold spaces), which no change of the
# clock moves; elsewhere it is ps's, which macOS reads from the kernel and prints in
# local time, so it is printed in UTC: a change of the system time zone mid-update
# would otherwise make the server fail its own match.
server_identity() {
  local pid="${STAGE_UPDATE_SERVER_PID:-}" stat rest
  local -a fields
  [ -n "$pid" ] || return 0
  if [ -r "/proc/$pid/stat" ]; then
    stat="$(cat "/proc/$pid/stat" 2>/dev/null)" || return 0
    rest="${stat##*) }"
    read -r -a fields <<<"$rest"
    printf '%s %s\n' "${fields[19]:-}" "$(tr '\0' ' ' 2>/dev/null <"/proc/$pid/cmdline")"
  else
    TZ=UTC ps -o lstart=,command= -p "$pid" 2>/dev/null || true
  fi
}

# Ask the server to stop for its restart (POST /api/update/exit-for-update, on the
# loopback address, with this update's token), so it leaves through its way out and
# writes what it holds. The token reaches curl as a config line on its standard
# input, never as an argument `ps` would show. Prints "asked|" (a 2xx whose JSON says
# exiting is true, the only answer that counts), "held|<why>" (a 409 whose reason is
# restart-held) or "unasked|<why>" (anything else: a 409 for no update running, a 404
# from a server too old to have the route).
request_server_exit() {
  local out rc=0 code
  if [ -z "${EXIT_TOKEN:-}" ] || [ -z "${STAGE_UPDATE_SERVER_URL:-}" ] || [ -z "${STAGE_UPDATE_EXIT_WAIT_SEC:-}" ]; then
    echo "unasked|this server gave the update no way to ask it to stop"
    return 0
  fi
  out="$(printf 'header = "X-Stage-Update-Token: %s"\n' "$EXIT_TOKEN" | curl -s -K - -X POST --max-time 10 -w '\n%{http_code}' "$STAGE_UPDATE_SERVER_URL/api/update/exit-for-update" 2>/dev/null)" || rc=$?
  if [ "$rc" -ne 0 ]; then
    echo "unasked|the server did not answer the request to stop (curl exit $rc)"
    return 0
  fi
  code="${out##*$'\n'}"
  case "$code" in
    2??)
      if grep -Eq '"exiting"[[:space:]]*:[[:space:]]*true' <<<"${out%$'\n'*}"; then echo "asked|"; else echo "unasked|the server answered the request to stop without agreeing (HTTP $code)"; fi ;;
    409)
      # Two refusals share the status; the body's reason tells them apart (exit-for-update.ts).
      if grep -Eq '"reason"[[:space:]]*:[[:space:]]*"restart-held"' <<<"${out%$'\n'*}"; then
        echo "held|restart held: the server would not stop for the update while a restart is held (HTTP 409)"
      else
        echo "unasked|the server says it is not running this update (HTTP 409)"
      fi ;;
    404) echo "unasked|the server is too old to be asked to stop (HTTP 404)" ;;
    *) echo "unasked|the server refused the request to stop (HTTP $code)" ;;
  esac
}

# Stop the server for its restart, only while its pid still names the process this
# update started beside ($SERVER_ID, read by server_identity when the script started).
# One that could not be read then is not stopped either. It is asked first
# (request_server_exit) and given STAGE_UPDATE_EXIT_WAIT_SEC (the server's
# EXIT_WAIT_SEC, main/services/exit-bound.ts, handed over by the updater) to exit;
# only one still running then is killed (SIGKILL). One that could not be asked is
# signalled (SIGTERM), which on Linux and macOS runs the same way out. The pid's
# identity is read again right before any signal. A restart the server holds (a 409
# whose reason is restart-held), and whatever is not stopped, leaves the restart pending, so a
# server still running offers it in Settings rather than waiting on a restart that is
# not coming. stop_note, which each script defines, says it is waiting before it does.
# The same functions are in scripts/update.sh and install.sh, and their PowerShell
# twins in update.ps1 and install.ps1; scripts/update-scripts.test.ts holds each pair
# to the same text and runs all four. Returns 0 when it stopped the server, printing
# how; otherwise prints why not, and says so when the marker could not be written.
stop_server() {
  local pid="${STAGE_UPDATE_SERVER_PID:-}" why asked start polls
  if [ -z "$SERVER_ID" ]; then
    why="restart held: the server's process (pid $pid) could not be identified when this update started, so it is not signalled"
  elif [ "$(server_identity)" != "$SERVER_ID" ]; then
    why="not signalling pid $pid, which is no longer the server this update started beside: that process has exited, and the number may now be another process's"
  else
    asked="$(request_server_exit)"
    case "$asked" in
      "asked|"*)
        stop_note "asked the server (pid $pid) to stop for the restart; waiting up to $STAGE_UPDATE_EXIT_WAIT_SEC s for it to exit"
        # Counted in polls, not SECONDS, which ticks in whole seconds and would cut the wait short.
        start=$SECONDS polls=$((STAGE_UPDATE_EXIT_WAIT_SEC * 5))
        while kill -0 "$pid" 2>/dev/null && [ "$polls" -gt 0 ]; do sleep 0.2; polls=$((polls - 1)); done
        if ! kill -0 "$pid" 2>/dev/null; then
          echo "the server (pid $pid) exited within $((SECONDS - start + 1)) s of being asked to stop"
          return 0
        fi
        # Read again just before the signal: in the wait the server may have gone and
        # its number passed to another process.
        if [ "$(server_identity)" != "$SERVER_ID" ]; then
          echo "the server (pid $pid) was asked to stop, and $STAGE_UPDATE_EXIT_WAIT_SEC s later that pid is not the server this update started beside; not forcing it"
          return 0
        fi
        kill -9 "$pid" 2>/dev/null
        echo "the server (pid $pid) was still running $STAGE_UPDATE_EXIT_WAIT_SEC s after it was asked to stop; forced it to stop (SIGKILL), and anything it had not written is lost"
        return 0 ;;
      "held|"*) why="${asked#held|}" ;;
      *)
        if kill "$pid" 2>/dev/null; then
          echo "${asked#unasked|}; signalled it to stop (SIGTERM) instead"
          return 0
        fi
        why="${asked#unasked|}; could not signal the server (pid $pid)" ;;
    esac
  fi
  local pending="the new build is installed and waits for a restart from Settings"
  if [ -n "${STAGE_UPDATE_RESTART_PENDING:-}" ] && ! date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null >"$STAGE_UPDATE_RESTART_PENDING"; then
    pending="the new build is installed, but the restart-pending marker at $STAGE_UPDATE_RESTART_PENDING could not be written, so the app offers the restart in Settings only after a few minutes"
  fi
  echo "$why; $pending"
  return 1
}
SERVER_ID="$(server_identity)"

# ── Where things go ───────────────────────────────────────────────────────────
case "$(uname -s)" in
  Linux)  OS=linux;  PREFIX="${STAGE_PREFIX:-/opt/stage-utility}";       DATA="${STAGE_DATA:-/var/lib/stage-utility}" ;;
  Darwin) OS=darwin; PREFIX="${STAGE_PREFIX:-/usr/local/stage-utility}"; DATA="${STAGE_DATA:-/usr/local/var/stage-utility}" ;;
  *) die "Unsupported system: $(uname -s). Windows users: see install.ps1." ;;
esac

case "$(uname -m)" in
  x86_64|amd64) ARCH=x64 ;;
  aarch64|arm64) ARCH=arm64 ;;
  armv7l|armv6l) die "32-bit ARM is not published. A 64-bit Raspberry Pi OS runs the arm64 build." ;;
  *) die "Unsupported architecture: $(uname -m)." ;;
esac
PLATFORM="${OS}-${ARCH}"

# ── Preconditions, checked before anything is written ─────────────────────────
# Root is needed to REGISTER a service — write a unit, create the account, grant
# the port-80 capability. It is NOT needed to swap in a new release: the service
# account owns $PREFIX and $DATA (see the chown below), which is the whole point
# of installing under a dedicated account.
#
# This gate used to be unconditional, and it ran before the swap branch. On
# Linux the server runs as `stage-utility`, so the in-app updater spawned this
# script unprivileged and it died here every time — in-app updates, including
# the scheduled auto-apply, could never work on a Linux one-line install. macOS
# hid it: that LaunchDaemon has no UserName key, so it runs as root and passed.
if [ "${STAGE_UPDATE_MODE:-}" = "swap" ]; then
  # Fail before the download rather than half-way through the swap.
  [ -w "$PREFIX" ] || die "Cannot write to ${PREFIX} as $(id -un). A swap-mode update must run as the account that owns the install."
else
  [ "$(id -u)" -eq 0 ] || die "Run with sudo — this installs a system service.

  curl -fsSL https://raw.githubusercontent.com/${REPO}/main/install.sh | sudo bash"
fi

# Installs the system's ffmpeg for the Video relay's audio conversion. Best
# effort: whatever happens here, the install carries on, because video works
# without it and Advanced says whether the server found one.
# Kept identical in install.sh and scripts/install.sh (scripts/installer-ffmpeg.test.ts).
install_ffmpeg() {
  if command -v ffmpeg >/dev/null 2>&1; then
    log "ffmpeg is already installed."
    return 0
  fi
  if [ "$(id -u)" -ne 0 ]; then
    warn "ffmpeg is not installed and this is not running as root, so it was not installed. Audio conversion needs it; video works without it."
    return 0
  fi
  local out="" status=1
  if command -v apt-get >/dev/null 2>&1; then
    log "Installing ffmpeg with apt-get..."
    if out="$(DEBIAN_FRONTEND=noninteractive apt-get install -y ffmpeg 2>&1)"; then status=0
    elif apt-get update >/dev/null 2>&1 && out="$(DEBIAN_FRONTEND=noninteractive apt-get install -y ffmpeg 2>&1)"; then status=0
    fi
  elif command -v dnf >/dev/null 2>&1; then
    log "Installing ffmpeg with dnf..."
    if out="$(dnf install -y ffmpeg 2>&1)"; then status=0
    elif out="$(dnf install -y ffmpeg-free 2>&1)"; then status=0
    fi
  elif command -v pacman >/dev/null 2>&1; then
    log "Installing ffmpeg with pacman..."
    if out="$(pacman -S --noconfirm --needed ffmpeg 2>&1)"; then status=0; fi
  else
    warn "No apt-get, dnf or pacman found, so ffmpeg was not installed. Audio conversion needs it; video works without it."
    return 0
  fi
  if [ "$status" -eq 0 ]; then
    log "ffmpeg installed."
  else
    warn "Could not install ffmpeg: $(printf '%s' "$out" | tail -n 1). Audio conversion needs it; video works without it."
  fi
  return 0
}

for tool in curl tar; do
  command -v "$tool" >/dev/null || die "'$tool' is required but not installed."
done

# One of these must exist to verify the download. Refusing to continue without
# one is deliberate: an unverified archive is the thing this script must not
# install.
if command -v sha256sum >/dev/null; then SHASUM="sha256sum"
elif command -v shasum   >/dev/null; then SHASUM="shasum -a 256"
else die "Neither sha256sum nor shasum is available; cannot verify the download."
fi

# ── Which release ─────────────────────────────────────────────────────────────
api() { curl -fsSL -H "Accept: application/vnd.github+json" "https://api.github.com/repos/${REPO}/$1"; }

if [ -n "${STAGE_VERSION:-}" ]; then
  TAG="${STAGE_VERSION#v}"; TAG="v${TAG}"
else
  say "Finding the newest ${TRACK} release"
  # `beta` takes prereleases and releases both; `main` takes only full releases.
  if [ "$TRACK" = beta ]; then
    RELEASE_JSON=$(api "releases?per_page=20") || die_untried "Could not read the ${TRACK} releases. Is the repository reachable?"
  else
    RELEASE_JSON=$(api "releases/latest") || die_untried "Could not read the ${TRACK} releases. Is the repository reachable?"
  fi
  # A here-string, not `printf … |`: the beta response is ~275 KB, far past the
  # 64 KB pipe buffer, and `head -1` stops reading after the first match. The
  # writer then takes SIGPIPE and `set -o pipefail` turns that into a failed
  # install. A here-string is backed by a temp file, so nothing can SIGPIPE.
  TAG=$(grep -o '"tag_name": *"[^"]*"' <<<"$RELEASE_JSON" | head -1 | sed 's/.*"\([^"]*\)"$/\1/')
fi
[ -n "${TAG:-}" ] || die_untried "Could not determine a release to install. Is the repository reachable?"
VERSION="${TAG#v}"
ARCHIVE="stage-utility-${VERSION}-${PLATFORM}.tar.gz"
BASE="https://github.com/${REPO}/releases/download/${TAG}"

log "mode=${STAGE_UPDATE_MODE:-install} track=${TRACK} tag=${TAG} platform=${PLATFORM}"
log "prefix=${PREFIX} data=${DATA} port=${PORT} user=$(id -un) pid=$$"
log "archive=${ARCHIVE}"
log "url=${BASE}/${ARCHIVE}"
say "Installing ${TAG} for ${PLATFORM}"
write_progress pull

# ── Download and verify ───────────────────────────────────────────────────────
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

log "downloading to $WORK/$ARCHIVE"
curl -fsSL --retry 3 -o "$WORK/$ARCHIVE" "$BASE/$ARCHIVE" \
  || die_untried "No build for ${PLATFORM} in ${TAG}. Check that the release publishes ${ARCHIVE}."
log "downloaded $(wc -c < "$WORK/$ARCHIVE" | tr -d " ") bytes"

# The expected hash comes from the releases API, not from anything inside the
# archive — a checksum shipped inside the file it describes proves nothing,
# because whoever alters the file alters the checksum with it.
#
# Pinned to a specific release when STAGE_VERSION was given, since the payload
# fetched above is then the wrong one (or absent).
if [ -z "${RELEASE_JSON:-}" ]; then
  RELEASE_JSON=$(api "releases/tags/${TAG}") \
    || die_untried "Could not read release ${TAG} to verify the download."
fi

write_progress install
say "Verifying"
# The digest the releases API lists for asset $1 in the release JSON $2, or nothing.
#
# Within an asset object the API emits "name" before "digest", so the digest we
# want is the first one after this archive's name. Anchoring on the exact name is
# what stops another platform's hash being read as this one's, and every "name"
# line resets the match, so an asset that lists no digest of its own (null, or no
# key) never takes the NEXT asset's. The response is pretty-printed, so the two
# fields are never on the same line, and this reads that form: a record in any
# other layout finds nothing, and the install refuses rather than guesses.
#
# The JSON arrives by here-string and awk `exit`s the moment it has the digest —
# which for the newest release is in the first few KB — so a pipe's writer was
# still pushing 275 KB into a closed pipe. Observed as `printf: write error:
# Broken pipe` on a real beta install, with the script dying before it verified
# anything.
#
# No interval expression (`{64}`) anywhere below. mawk — the DEFAULT awk on
# Debian and Ubuntu, i.e. most Linux servers — does not support them and offers
# no flag to enable them, so `match($0, /[0-9a-f]{64}/)` simply never matched
# there. The extraction returned empty, and the install died with "publishes no
# checksum … refusing to install unverified": the one-line installer could not
# install on a stock Debian or Ubuntu box at all. It failed safe, which is why it
# stayed quiet; GitHub's runners and any machine with gawk installed take the same
# path and pass.
#
# So: strip the prefix, strip anything from the first non-hex character, and
# check the length. Plain POSIX awk, identical result under mawk and gawk.
#
# The same extraction as digest_from_release in scripts/kiosk/install-macos.sh;
# scripts/kiosk-install-macos.test.ts runs both over the same fixtures.
release_digest() {
  awk -v want="\"name\": \"$1\"" '
    /"name": "/ { found = (index($0, want) > 0); next }
    found && /"digest": "sha256:/ {
      line = $0
      sub(/.*sha256:/, "", line)
      sub(/[^0-9a-f].*$/, "", line)
      if (length(line) == 64) { print line; exit }
    }
  ' <<<"$2"
}
WANT=$(release_digest "$ARCHIVE" "$RELEASE_JSON")

[ -n "${WANT:-}" ] \
  || die_untried "Release ${TAG} publishes no checksum for ${ARCHIVE}; refusing to install unverified."

GOT=$(cd "$WORK" && $SHASUM "$ARCHIVE" | cut -d" " -f1)
log "checksum expected=${WANT}"
log "checksum actual  =${GOT}"
[ "$WANT" = "$GOT" ] \
  || die "Checksum mismatch — the download does not match the published release. Nothing installed."
log "checksum verified"

# ── Unpack beside the current release, then switch ────────────────────────────
# A versioned directory plus a pointer means the running install is untouched
# until the new one is complete, and the previous release stays on disk.
RELEASE_DIR="${PREFIX}/releases/${VERSION}"
say "Unpacking to ${RELEASE_DIR}"
rm -rf "$RELEASE_DIR"
mkdir -p "$RELEASE_DIR"
log "unpacking into ${RELEASE_DIR}"
tar -xzf "$WORK/$ARCHIVE" -C "$RELEASE_DIR" || die "Could not unpack ${ARCHIVE} into ${RELEASE_DIR}."
log "unpacked $(find "$RELEASE_DIR" -mindepth 1 -maxdepth 1 | wc -l | tr -d " ") entries"
[ -x "${RELEASE_DIR}/node" ] || die "Archive is missing its runtime — refusing to switch to it."

mkdir -p "$DATA"

# Record the track this install follows, in the same file the in-app updater
# writes (data dir, so it outlives every release).
#
# Without this the track is INFERRED from the version string — a hyphen means
# beta — and that inference flips silently the moment a beta box is on a stable
# version. That is not hypothetical: `beta` deliberately takes stable releases
# too (a release outranks the prereleases that led to it), so `STAGE_TRACK=beta`
# today installs v1.10.0 and the next check would read "main" and never offer
# another beta. The operator asked for beta and would quietly be on stable.
printf '%s' "$TRACK" > "$DATA/update-track" 2>/dev/null \
  || warn "Could not record the update track in ${DATA}; the app may infer it from the version instead."

# ── Service user ──────────────────────────────────────────────────────────────
# A dedicated account owns the data and the install, so an update needs no
# elevation and a compromise of the server is not a compromise of root.
SERVICE_USER="${STAGE_USER:-stage-utility}"
if [ "$OS" = linux ]; then
  if ! id -u "$SERVICE_USER" >/dev/null 2>&1; then
    say "Creating the ${SERVICE_USER} account"
    useradd --system --no-create-home --shell /usr/sbin/nologin "$SERVICE_USER" 2>/dev/null \
      || useradd -r -s /bin/false "$SERVICE_USER"
  fi
else
  SERVICE_USER="${STAGE_USER:-root}" # launchd daemons run as root unless told otherwise
fi

chown -R "$SERVICE_USER" "$PREFIX" "$DATA" 2>/dev/null || true

# The swap. Flipping a symlink is atomic, and the running server keeps its open
# inodes on the old release, so it carries on serving until it is restarted.
write_progress build
log "pointing ${PREFIX}/current at ${RELEASE_DIR}"
ln -sfn "$RELEASE_DIR" "${PREFIX}/current"
log "swap complete"

# ── Update mode ───────────────────────────────────────────────────────────────
# The service already exists and is RUNNING: every slow step above - download,
# verify, unpack - happened while it kept serving, and the swap above is done.
# So do not stop it and do not re-register it. Ask it to exit; the service
# manager relaunches it on the new files.
#
# The ordering is the point. Stopping the service first would blank every
# display for the length of the download, and on systemd it would tear down the
# cgroup this script runs in, killing the update midway through the swap.
if [ "${STAGE_UPDATE_MODE:-}" = "swap" ]; then
  # Port 80 across a swap. New installs carry AmbientCapabilities on the unit and
  # need nothing here. A box installed before that still has the old unit, and its
  # port-80 binding lived on the PREVIOUS release's node binary — so say what
  # happened rather than letting :80 quietly stop answering after an update.
  if [ "$OS" = linux ] && [ -f "/etc/systemd/system/${SERVICE_NAME}.service" ] \
     && ! grep -q "AmbientCapabilities" "/etc/systemd/system/${SERVICE_NAME}.service"; then
    if [ "$(id -u)" -eq 0 ] && command -v setcap >/dev/null 2>&1; then
      if setcap 'cap_net_bind_service=+ep' "${RELEASE_DIR}/node" 2>/dev/null; then
        log "granted port-80 binding to the new release"
      else
        warn "Could not grant port-80 binding to the new release; the app still serves on ${PORT}."
      fi
    else
      warn "This install predates the port-80 service capability, so :80 will stop answering after this update. Re-run the installer once with sudo to restore it; ${PORT} is unaffected."
      log "port-80 capability not carried across the swap (old unit, unprivileged swap)"
    fi
  fi

  # auto-install mode: the new release is staged and swapped, but the operator
  # chooses when the displays go dark. Leave the restart-pending marker the app
  # reports (same contract as scripts/update.sh) and stop here — the running
  # server keeps serving the OLD build from its open inodes until restarted.
  # A restart the server holds (a service under way) ends the same way.
  RESTART_HELD=""
  if [ -z "${STAGE_UPDATE_DEFER_RESTART:-}" ]; then
    GATE="$(may_restart)" || RESTART_HELD=1
    # [update], so the server forwards the decision to /log as an [updater] line.
    [ -n "$GATE" ] && echo "[update] $GATE"
  fi
  if [ -n "${STAGE_UPDATE_DEFER_RESTART:-}" ] || [ -n "$RESTART_HELD" ]; then
    say "Swap complete. Restart deferred."
    if [ -n "${STAGE_UPDATE_RESTART_PENDING:-}" ]; then
      # The marker is how the app learns a restart is pending; log a failure, carry on.
      date -u +%Y-%m-%dT%H:%M:%SZ > "$STAGE_UPDATE_RESTART_PENDING" 2>/dev/null ||
        echo "[update] could not write the restart-pending marker at $STAGE_UPDATE_RESTART_PENDING; the app offers the restart in Settings only after a few minutes"
    fi
    write_result true ""
    log "update staged; restart deferred"
    exit 0
  fi
  say "Swap complete. Restarting the running server."
  write_progress restarting
  write_result true ""
  if [ -n "${STAGE_UPDATE_SERVER_PID:-}" ]; then
    log "stopping server pid ${STAGE_UPDATE_SERVER_PID} for the restart"
    sleep 1  # let the HTTP response that triggered this flush first
    # [update], so a server that is still running forwards it to /log. stop_server's
    # own note, written while its output is captured, goes out on stderr.
    stop_note() { echo "[update] $*" >&2; }
    STOPPED="$(stop_server)" || true
    [ -z "$STOPPED" ] || echo "[update] $STOPPED"
  else
    log "WARNING: no STAGE_UPDATE_SERVER_PID given - the new build is in place but nothing was restarted"
  fi
  log "update finished"
  exit 0
fi

# ── ffmpeg (optional) ─────────────────────────────────────────────────────────
# Fresh installs only: an update swap runs unprivileged and changes no packages.
if [ "$OS" = linux ]; then
  install_ffmpeg
else
  log "ffmpeg: on macOS run  brew install ffmpeg  as your own user for audio conversion (video works without it)."
fi

if [ -n "${STAGE_NO_SERVICE:-}" ]; then
  say "Files installed. Skipping service registration (STAGE_NO_SERVICE set)."
  echo "  start it with: STAGE_UTILITY_DATA=$DATA ${PREFIX}/current/node ${PREFIX}/current/server.mjs"
  exit 0
fi

# ── Register the service ──────────────────────────────────────────────────────
# The value of one environment key in a launchd plist, or nothing.
plist_env() { sed -n "s:.*<key>$1</key><string>\(.*\)</string>.*:\1:p" "$2" | head -n1; }

if [ "$OS" = linux ]; then
  command -v systemctl >/dev/null || die "systemd not found. Re-run with STAGE_NO_SERVICE=1 and start it yourself."
  say "Installing the systemd service"
  # A path with a space must survive systemd's parsing: ExecStart= and Environment=
  # take double-quoted words (\ and " escaped, % doubled, and $ doubled in ExecStart=).
  # WorkingDirectory= takes the rest of the line and does not unquote, so it is bare.
  unit_q() { printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/%/%%/g'; }
  U_DATA="$(unit_q "STAGE_UTILITY_DATA=${DATA}")"
  U_ROOT="$(unit_q "STAGE_UTILITY_ROOT=${PREFIX}/current")"
  U_NODE="$(unit_q "${PREFIX}/current/node" | sed 's/\$/$$/g')"
  U_SERVER="$(unit_q "${PREFIX}/current/server.mjs" | sed 's/\$/$$/g')"
  U_WORK="$(printf '%s' "${PREFIX}/current" | sed 's/%/%%/g')"
  cat > "/etc/systemd/system/${SERVICE_NAME}.service" <<UNIT
[Unit]
Description=Stage Utility
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${SERVICE_USER}
Environment=NODE_ENV=production
Environment="${U_DATA}"
Environment=STAGE_UTILITY_PORT=${PORT}
Environment="${U_ROOT}"
# Declares how this copy was installed, so the in-app updater picks the right
# strategy instead of inferring one from the path.
Environment=STAGE_UTILITY_INSTALL_KIND=tarball
WorkingDirectory=${U_WORK}
ExecStart="${U_NODE}" "${U_SERVER}"
# Port 80 for a non-root service. Declared on the UNIT, not stamped onto a
# binary: setcap applies to one release directory, so it was silently lost the
# first time an in-app update swapped in a new one. An ambient capability is a
# property of how the service is launched and survives every swap.
AmbientCapabilities=CAP_NET_BIND_SERVICE
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
UNIT
  # Belt and braces behind AmbientCapabilities on the unit above, which is what
  # actually carries port 80 across an update. Kept for systemd older than 229,
  # where ambient capabilities are not honoured; it binds to this release
  # directory only, so it cannot be the durable mechanism.
  setcap 'cap_net_bind_service=+ep' "${RELEASE_DIR}/node" 2>/dev/null \
    || warn "Could not grant port-80 binding; the app will still serve on ${PORT}."
  systemctl daemon-reload
  # NOT "|| true". This is the line that decides whether the server comes back
  # after a power cut, and an install that silently skipped it looks identical
  # to one that worked until the day the building loses power.
  systemctl enable "${SERVICE_NAME}" >/dev/null 2>&1 \
    || die "Could not enable ${SERVICE_NAME} to start at boot. It would not survive a restart."
  systemctl restart "${SERVICE_NAME}"
else
  say "Installing the launchd daemon"
  # An install from before the rename is still registered under the old label.
  # Take it down FIRST: two daemons running one server fight over the port, and
  # the loser's KeepAlive keeps restarting it. bootout is asynchronous, so wait
  # for the label to actually go before the new one is loaded.
  if [ -f "$LEGACY_PLIST" ] || launchctl print "system/${LEGACY_LAUNCHD_LABEL}" >/dev/null 2>&1; then
    log "launchd: migrating ${LEGACY_LAUNCHD_LABEL} to ${LAUNCHD_LABEL}"
    # The new plist is written from THIS run's settings, so a custom data
    # directory or port the old one carried is lost unless it is passed again.
    # Say what the old one had, and where this run differs, before it is gone.
    if [ -f "$LEGACY_PLIST" ]; then
      OLD_DATA="$(plist_env STAGE_UTILITY_DATA "$LEGACY_PLIST")"
      OLD_PORT="$(plist_env STAGE_UTILITY_PORT "$LEGACY_PLIST")"
      log "launchd: the old daemon used data directory ${OLD_DATA:-?} and port ${OLD_PORT:-?}"
      if { [ -n "$OLD_DATA" ] && [ "$OLD_DATA" != "$DATA" ]; } || { [ -n "$OLD_PORT" ] && [ "$OLD_PORT" != "$PORT" ]; }; then
        warn "This run will use data directory ${DATA} and port ${PORT}, not the old daemon's. Your configuration is still in ${OLD_DATA:-the old data directory}; to keep using it, re-run with STAGE_DATA=${OLD_DATA:-<old path>} STAGE_PORT=${OLD_PORT:-<old port>}."
      fi
    fi
    launchctl bootout "system/${LEGACY_LAUNCHD_LABEL}" >/dev/null 2>&1 || true
    for _ in $(seq 1 25); do
      launchctl print "system/${LEGACY_LAUNCHD_LABEL}" >/dev/null 2>&1 || break
      sleep 0.2
    done
    if launchctl print "system/${LEGACY_LAUNCHD_LABEL}" >/dev/null 2>&1; then
      die "Could not stop the old launchd daemon ${LEGACY_LAUNCHD_LABEL}. Run: sudo launchctl bootout system/${LEGACY_LAUNCHD_LABEL}   then re-run this installer."
    fi
    if [ -f "$LEGACY_PLIST" ]; then
      rm -f "$LEGACY_PLIST"
      log "launchd: removed ${LEGACY_PLIST}"
    fi
  fi
  cat > "$LAUNCHD_PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${PREFIX}/current/node</string>
    <string>${PREFIX}/current/server.mjs</string>
  </array>
  <key>EnvironmentVariables</key><dict>
    <key>NODE_ENV</key><string>production</string>
    <key>STAGE_UTILITY_DATA</key><string>${DATA}</string>
    <key>STAGE_UTILITY_PORT</key><string>${PORT}</string>
    <key>STAGE_UTILITY_ROOT</key><string>${PREFIX}/current</string>
    <key>STAGE_UTILITY_INSTALL_KIND</key><string>tarball</string>
  </dict>
  <key>WorkingDirectory</key><string>${PREFIX}/current</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
</dict></plist>
PLIST
  launchctl unload "$LAUNCHD_PLIST" 2>/dev/null || true
  launchctl load  -w "$LAUNCHD_PLIST"
fi

# ── Will it come back by itself? ──────────────────────────────────────────────
# Registering a service and having it start at boot are different things. This
# checks the second one, because the first is what an installer usually proves.
if [ "$OS" = linux ]; then
  if systemctl is-enabled "${SERVICE_NAME}" >/dev/null 2>&1; then
    log "boot: enabled - will restart after a power loss"
  else
    die "${SERVICE_NAME} is not enabled at boot; it would not survive a restart."
  fi
else
  if launchctl print "system/${LAUNCHD_LABEL}" >/dev/null 2>&1; then
    log "boot: loaded as a launchd daemon - will restart after a power loss"
  else
    warn "The launchd daemon does not appear loaded; it may not survive a restart."
  fi
fi

# ── Confirm it is actually serving ────────────────────────────────────────────
say "Waiting for it to come up"
for _ in $(seq 1 30); do
  sleep 1
  if curl -fsS --max-time 2 "http://127.0.0.1:${PORT}/api/state" >/dev/null 2>&1; then
    IP=$(hostname -I 2>/dev/null | awk '{print $1}')
    [ -n "${IP:-}" ] || IP=$(ipconfig getifaddr en0 2>/dev/null || echo localhost)
    printf '\n\033[1;32mStage Utility %s is running.\033[0m\n\n' "$TAG"
    printf '  Open   http://%s:%s/\n' "$IP" "$PORT"
    printf '  Data   %s\n' "$DATA"
    printf '  Update from Settings → Advanced → Updates\n\n'
    exit 0
  fi
done

die "Installed, but it did not answer on port ${PORT} within 30s.
  Linux: journalctl -u ${SERVICE_NAME} -n 50
  macOS: log show --predicate 'process == \"node\"' --last 5m"
