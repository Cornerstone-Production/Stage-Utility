#!/usr/bin/env bash
#
# install.sh — One-command installer for Stage Utility on Linux + systemd.
#
# Run from a checked-out copy of the repo:
#     sudo ./scripts/install.sh
#
# Idempotent: re-run after a `git pull` to update an existing install
# (re-installs deps, rebuilds the UI, and restarts the service).
#
# Environment / flag overrides:
#     STAGE_UTILITY_DATA=/path   data directory (default: /var/lib/stage-utility)
#     --data-dir <path>          same as STAGE_UTILITY_DATA
#     --user <name>              run the service as this user (default: $SUDO_USER)
#     --no-service               build only; don't install/enable the systemd unit
#
set -euo pipefail

# ── Constants ───────────────────────────────────────────────────────────────
SERVICE_NAME="stage-utility"
UNIT_PATH="/etc/systemd/system/${SERVICE_NAME}.service"
PORT=8788
FRIENDLY_PORT=80   # bound in addition to PORT so the LAN URL needs no port
MIN_NODE_MAJOR=24

# Repo root = parent of this script's directory.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

# ── Defaults (overridable) ────────────────────────────────────────────────────
DATA_DIR="${STAGE_UTILITY_DATA:-/var/lib/stage-utility}"
SERVICE_USER="${SUDO_USER:-$(id -un)}"
INSTALL_SERVICE=1

# ── Parse flags ───────────────────────────────────────────────────────────────
while [[ $# -gt 0 ]]; do
  case "$1" in
    --data-dir) DATA_DIR="$2"; shift 2 ;;
    --user)     SERVICE_USER="$2"; shift 2 ;;
    --no-service) INSTALL_SERVICE=0; shift ;;
    -h|--help)
      # The leading comment block only: stop at the first line that is not a comment.
      awk 'NR > 1 { if ($0 !~ /^#/) exit; sub(/^# ?/, ""); print }' "${BASH_SOURCE[0]}"
      exit 0 ;;
    *) echo "error: unknown argument: $1" >&2; exit 2 ;;
  esac
done

log()  { printf '\033[1;36m[install]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[install]\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31m[install]\033[0m %s\n' "$*" >&2; exit 1; }

# The systemd unit. A value with a space in it (a checkout under "My Projects", a
# data directory on a labelled volume) must survive systemd's own parsing:
#   - ExecStart= and Environment= split on whitespace, so each word is wrapped in
#     double quotes with \ and " escaped (systemd.syntax).
#   - % starts a specifier in every value, so it is doubled; $ starts an
#     environment substitution in ExecStart= only, so it is doubled there.
#   - WorkingDirectory= takes the rest of the line as one path and does NOT unquote:
#     a quoted value is kept literally and rejected as "not an absolute path". It is
#     written bare, with only % doubled.
unit_word() {
  local w="${1//\\/\\\\}"
  w="${w//\"/\\\"}"
  printf '%s' "${w//%/%%}"
}
render_unit() {
  local exec_node exec_server env_data work
  exec_node="$(unit_word "${NODE_BIN}")"
  exec_server="$(unit_word "${REPO_ROOT}/server.ts")"
  exec_node="${exec_node//\$/\$\$}"
  exec_server="${exec_server//\$/\$\$}"
  env_data="$(unit_word "STAGE_UTILITY_DATA=${DATA_DIR}")"
  work="${REPO_ROOT//%/%%}"
  cat <<UNIT
[Unit]
Description=Stage Utility
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${SERVICE_USER}
WorkingDirectory=${work}
Environment="${env_data}"
Environment=NODE_ENV=production
Environment=STAGE_UTILITY_FRIENDLY_PORT=${FRIENDLY_PORT}
# Let the (non-root) service user bind the low friendly port (80) so the LAN URL
# needs no port. Least-privilege: grants ONLY the bind-low-port capability.
AmbientCapabilities=CAP_NET_BIND_SERVICE
ExecStart="${exec_node}" --import tsx "${exec_server}"
# Restart=always (not on-failure) so the in-app updater can restart the service by
# exiting the process after it pulls + rebuilds.
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
UNIT
}

# PIDs listening on $1, one per line. Returns 2 when no tool here can ask. Only
# listeners: a browser connected to the port is not a stray server.
listening_pids() {
  local port="$1"
  if command -v lsof >/dev/null 2>&1; then
    lsof -t -iTCP:"${port}" -sTCP:LISTEN 2>/dev/null || true
  elif command -v fuser >/dev/null 2>&1; then
    fuser -n tcp "${port}" 2>/dev/null | tr -s ' ' '\n' | grep -E '^[0-9]+$' || true
  elif command -v ss >/dev/null 2>&1; then
    ss -H -ltnp "sport = :${port}" 2>/dev/null | grep -o 'pid=[0-9]*' | cut -d= -f2 | sort -u || true
  else
    return 2
  fi
}

# Library mode for tests: define the functions above and stop.
if [[ -n "${STAGE_INSTALL_SOURCED:-}" ]]; then return 0; fi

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

# ── 1. Check Node ≥ 24 and npm ────────────────────────────────────────────────
command -v node >/dev/null 2>&1 || die \
  "Node.js not found. Install Node >= ${MIN_NODE_MAJOR} (https://github.com/nodesource/distributions) and re-run."
command -v npm >/dev/null 2>&1 || die "npm not found. Install Node.js (which bundles npm) and re-run."

NODE_BIN="$(command -v node)"
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [[ "${NODE_MAJOR}" -lt "${MIN_NODE_MAJOR}" ]]; then
  die "Node >= ${MIN_NODE_MAJOR} required; found $(node -v). Upgrade Node and re-run."
fi
log "Node $(node -v) at ${NODE_BIN} — OK"

log "Repo: ${REPO_ROOT}"
cd "${REPO_ROOT}"

# ── 2. Build ──────────────────────────────────────────────────────────────────
# With the running server left up: a failed install leaves the displays on the
# build they had. It is stopped in step 4, once the new build exists.
log "Installing dependencies (npm ci --include=dev)..."
# --include=dev so build tooling (vite, etc., in devDependencies) is installed
# even if this runs in an environment with NODE_ENV=production preset.
npm ci --include=dev
log "Building the web UI (npm run build)..."
npm run build

# ── 2b. Repo ownership ────────────────────────────────────────────────────────
# `npm ci` / `npm run build` above ran as root (this script needs root for the
# systemd unit), leaving node_modules/ and build/ root-owned. The in-app updater
# runs as the SERVICE_USER and must be able to `git pull`, `npm ci`, and
# `npm run build` — so hand it the whole repo. Without this, "Update now" fails
# with EACCES on node_modules.
if [[ "$(id -u)" -eq 0 ]] && id "${SERVICE_USER}" >/dev/null 2>&1; then
  log "Handing repo ownership to ${SERVICE_USER} (so in-app updates work)..."
  chown -R "${SERVICE_USER}" "${REPO_ROOT}" 2>/dev/null || \
    warn "Could not chown ${REPO_ROOT} to ${SERVICE_USER}; in-app updates may fail with EACCES."
fi

# ── 2c. ffmpeg (optional) ─────────────────────────────────────────────────────
install_ffmpeg

# ── 3. Data directory ─────────────────────────────────────────────────────────
log "Data directory: ${DATA_DIR} (owner: ${SERVICE_USER})"
mkdir -p "${DATA_DIR}"
if id "${SERVICE_USER}" >/dev/null 2>&1; then
  chown -R "${SERVICE_USER}" "${DATA_DIR}" 2>/dev/null || \
    warn "Could not chown ${DATA_DIR} to ${SERVICE_USER} (run with sudo?). Continuing."
else
  warn "User '${SERVICE_USER}' does not exist; skipping chown. Pass --user <name> for a real user."
fi

# ── 4. Stop the existing server (free the port for the new one) ───────────────
# Started again on any failure from here until the restart below, so an install
# that stops partway does not leave the service down.
STOPPED=""
start_previous() {
  local status=$?
  if [[ -n "${STOPPED}" && "${status}" -ne 0 ]]; then
    warn "Install failed after stopping ${SERVICE_NAME}; starting it again on the build it had."
    systemctl start "${SERVICE_NAME}" || warn "Could not start ${SERVICE_NAME}. Run: systemctl start ${SERVICE_NAME}"
  fi
}
trap start_previous EXIT
# --no-service is a build only: it never restarts the service afterwards, so it must not stop it.
if [[ "${INSTALL_SERVICE}" -eq 1 ]] && command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet "${SERVICE_NAME}" 2>/dev/null; then
  log "Stopping ${SERVICE_NAME} service..."
  systemctl stop "${SERVICE_NAME}"
  STOPPED=1
fi
# Also kill any stray process holding the port (e.g. a manual server start).
if [[ "${INSTALL_SERVICE}" -eq 0 ]]; then
  STRAY_PIDS="" SCAN_OK=1
else
  STRAY_PIDS="$(listening_pids "${PORT}")" && SCAN_OK=1 || SCAN_OK=""
fi
if [[ -z "${SCAN_OK}" ]]; then
  warn "Skipped the check for a stray process on port ${PORT}: none of lsof, fuser or ss is installed."
elif [[ -n "${STRAY_PIDS}" ]]; then
  while IFS= read -r pid; do
    warn "Killing stray process on port ${PORT} (PID ${pid})..."
    kill "${pid}" 2>/dev/null || warn "Could not stop PID ${pid}; port ${PORT} may still be busy."
  done <<< "${STRAY_PIDS}"
  sleep 1
fi

# ── 5. systemd service ────────────────────────────────────────────────────────
if [[ "${INSTALL_SERVICE}" -eq 0 ]]; then
  log "Skipping systemd setup (--no-service)."
  log "Start manually with:  STAGE_UTILITY_DATA=${DATA_DIR} npm start"
  exit 0
fi

if ! command -v systemctl >/dev/null 2>&1; then
  warn "systemctl not found — this host doesn't use systemd."
  warn "Build is done. Start manually with:  STAGE_UTILITY_DATA=${DATA_DIR} npm start"
  exit 0
fi

if [[ "$(id -u)" -ne 0 ]]; then
  die "Installing the systemd service needs root. Re-run with sudo, or use --no-service."
fi

log "Writing ${UNIT_PATH}..."
render_unit > "${UNIT_PATH}"

log "Enabling and (re)starting the service..."
systemctl daemon-reload
systemctl enable "${SERVICE_NAME}"

# Registering a service and having it start at boot are different things. This
# checks the second, because the first is what an installer usually proves - and
# an install that skipped it looks identical to one that worked, right up until
# the building loses power.
if systemctl is-enabled "${SERVICE_NAME}" >/dev/null 2>&1; then
  echo "==> boot: enabled - will restart after a power loss"
else
  echo "error: ${SERVICE_NAME} is not enabled at boot; it would not survive a restart." >&2
  exit 1
fi
systemctl restart "${SERVICE_NAME}"
STOPPED=""

sleep 1
systemctl --no-pager --lines=0 status "${SERVICE_NAME}" || true

# ── 6. Report ─────────────────────────────────────────────────────────────────
LAN_IP="$(node -e 'const n=require("os").networkInterfaces();for(const k in n)for(const a of n[k])if(a.family==="IPv4"&&!a.internal){console.log(a.address);process.exit(0)}' 2>/dev/null || echo "<server-ip>")"
echo
log "Stage Utility is running."
log "  Kiosk display : http://${LAN_IP}/  (or http://${LAN_IP}:${PORT}/)"
log "  Settings      : http://${LAN_IP}/settings-window.html"
log "Configure it in the Settings page → Integrations (Planning Center App ID + Secret, Shure gear)."
log "Logs:  journalctl -u ${SERVICE_NAME} -f"
