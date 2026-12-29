#!/usr/bin/env bash
#
# update.sh — Applies an in-app update, then triggers a restart.
#
#   fast-forward to a release tag → take the pages the release was built with →
#   npm ci (without the build tools) → swap the pages in ; or, when they cannot be
#   taken or swapped in, npm ci with the build tools → npm run build. Each only when
#   it is needed.
#   on success: write the result file + kill the running server (the service
#               manager — systemd Restart=always / launchd KeepAlive / NSSM —
#               relaunches it with the new build).
#   on failure: write the result file and leave the running server untouched.
#
# Spawned detached by main/services/updater.ts (also runnable by hand). Inputs
# come from env vars:
#   STAGE_UPDATE_REPO        repo root (default: this script's parent dir)
#   STAGE_UPDATE_BRANCH      branch to pull (default: current branch)
#   STAGE_UPDATE_TAG         release tag to land on; empty = follow the branch tip
#   STAGE_UPDATE_TAG_COMMIT  the commit GitHub names for that tag; empty = unchecked
#   STAGE_UPDATE_STEP_DOWN   a track switch's target, which may be older than the
#                            installed version (set by the server's switchTrack only)
#   STAGE_UPDATE_ALLOW_UNSIGNED  1 = allow a tag older than the installed version or
#                            than the first signed release (set by hand, never by the server)
#   STAGE_UPDATE_NODE_DIR    dir holding node/npm, prepended to PATH
#   STAGE_UPDATE_SERVER_PID  server pid to signal on success, while it is still that process
#   STAGE_UPDATE_RESULT      path to write the JSON result file
set -uo pipefail

# Take the token the server made for this update (main/services/update/exit-for-update.ts)
# out of the environment, into a shell variable that is not exported, so nothing this
# script starts inherits it. Called first thing, before anything is started.
take_exit_token() {
  EXIT_TOKEN="${STAGE_UPDATE_EXIT_TOKEN:-}"
  unset STAGE_UPDATE_EXIT_TOKEN
}

take_exit_token

REPO="${STAGE_UPDATE_REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
[ -n "${STAGE_UPDATE_NODE_DIR:-}" ] && PATH="${STAGE_UPDATE_NODE_DIR}:${PATH}"
BRANCH="${STAGE_UPDATE_BRANCH:-$(git -C "$REPO" rev-parse --abbrev-ref HEAD)}"
RESULT="${STAGE_UPDATE_RESULT:-$REPO/update-result.json}"
PROGRESS="${STAGE_UPDATE_PROGRESS:-$REPO/update-progress.json}"
# Persistent, size-capped update log (server trims it; we only append a bounded
# tail per run so it can't balloon). Empty = don't persist (e.g. run by hand).
ULOG="${STAGE_UPDATE_LOG:-}"

cd "$REPO" || exit 1
# The live log goes somewhere the (still-running) server can tail, so /log shows
# what is happening DURING the update rather than only a summary afterwards. Falls
# back to a temp file when run by hand with no data dir wired in.
LOG="${STAGE_UPDATE_LIVE_LOG:-$(mktemp)}"
: >"$LOG" 2>/dev/null || LOG="$(mktemp)"
# Commit before the pull, for the log's account of what this update brings. What to
# reinstall and rebuild is judged from build/.built-rev instead (below).
OLD_REV="$(git rev-parse HEAD 2>/dev/null || echo none)"

# Publish the current step so the (still-running) server can broadcast progress.
write_progress() {
  printf '{"step":"%s","at":"%s"}' "$1" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$PROGRESS" 2>/dev/null || true
}

# Write {ok, finishedAt, log} via node (guaranteed present — we're updating a
# node app and NODE_DIR is on PATH), which handles JSON escaping safely.
# Append this run's outcome + a bounded tail of its output to the persistent
# update log, so the git/npm detail survives the restart and shows in /log. The
# server hard-caps the file's size; the `tail -c` keeps any single run small.
persist_run() {
  [ -n "$ULOG" ] || return 0
  local kind=update
  if [ -n "${STAGE_UPDATE_CHECKOUT:-}" ]; then kind=track-switch; fi
  {
    printf '%s [update.sh] ==== %s on %s finished: %s ====\n' \
      "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$kind" "$BRANCH" "$1"
    tail -c 8000 "$LOG" 2>/dev/null
  } >>"$ULOG" 2>/dev/null || true
}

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

# Run a command of the release's scripts/fetch-web-build.ts, and log the one line it says.
# Returns 0 only for its own exit 0; anything else is logged as why the pages are built here.
web_build() {
  local rc=0 why
  why="$(node --no-warnings "$REPO/scripts/fetch-web-build.ts" "$@" 2>/dev/null)" || rc=$?
  why="${why%%$'\n'*}"
  if [ "$rc" = 0 ] && [ -n "$why" ]; then
    echo "[update] $why"
    return 0
  fi
  if [ "$rc" != 1 ] || [ -z "$why" ]; then
    why="the check of the built pages (scripts/fetch-web-build.ts $1) exited $rc without deciding"
  fi
  echo "[update] $why - building the pages here"
  return 1
}

# The install a build needs: with the build tools, and also when the dependencies did not
# change but node_modules lacks them. An install that takes built pages has none, or old
# ones, whatever the lockfile did this time: judged by what is there (scripts/build-tools.ts).
choose_build_install() {
  local missing
  NPM_CI=(ci --include=dev --no-audit --no-fund)
  if [ "$NEED_BUILD" = "1" ] && [ "$NEED_INSTALL" = "0" ]; then
    if missing="$(node --no-warnings "$REPO/scripts/build-tools.ts" 2>/dev/null)"; then :; else
      echo "[update] ${missing:-build-tools.ts ended without deciding} - installing the build tools first"
      NEED_INSTALL=1
    fi
  fi
}

# --include=dev is REQUIRED to build: the service runs with NODE_ENV=production (set in
# the systemd unit), which this detached updater inherits. Under that env npm
# omits devDependencies by default — but the build tooling (vite, etc.) lives
# in devDependencies, so a plain `npm ci` installs prod-only deps and the next
# step fails with "vite: not found". Forcing dev deps keeps the build working.
npm_ci() {
  write_progress install
  echo "[update] npm ${NPM_CI[*]}"
  npm "${NPM_CI[@]}"
}

# `write_result true unchanged`: finished, and nothing was moved, installed or restarted.
# `write_result false untried`: a read that failed before anything changed (the fetch):
# the release was not tried, and the app tries it again at its next scheduled time.
write_result() {
  node -e 'const fs=require("fs");let log="";try{log=fs.readFileSync(process.argv[3],"utf8").slice(-4000)}catch{}fs.writeFileSync(process.argv[2],JSON.stringify({ok:process.argv[1]==="true",finishedAt:new Date().toISOString(),log,...(process.argv[4]==="unchanged"?{unchanged:true}:{}),...(process.argv[4]==="untried"?{untried:true}:{})}))' \
    "$1" "$RESULT" "$LOG" "${2:-}" 2>/dev/null || true
  persist_run "$([ "$1" = "true" ] && { [ "${2:-}" = unchanged ] && echo "nothing to do" || echo success; } || echo FAILED)"
}

{
  write_progress pull
  # A tag is verified code (the release workflow tests and builds before tagging);
  # the branch tip may still be in CI or have failed it. TAG is resolved by the
  # server, which orders versions properly — a shell `sort -V` ranks a prerelease
  # above its own release. Empty TAG = the server pinned no release: the tip is followed
  # only by a hand run with the override (scripts/update-gate.ts). A TAG that is set
  # and missing fails.
  TAG="${STAGE_UPDATE_TAG:-}"
  echo "[update] git fetch --tags --force origin $BRANCH"
  git fetch --tags --force origin "$BRANCH" || { echo "[update] git fetch failed (offline?)"; write_result false untried; exit 1; }

  # The one commit this run decides on: the release the server pinned, or the tip a
  # hand run with the override follows. Resolved once, here. Every check below (the
  # commit GitHub names, the release check, the signature) is of this commit, and the
  # move goes to it by sha, never by name: a name is read again at the move, and a
  # concurrent `git fetch --tags --force` (the server's own update check, or a second
  # run) can move a tag in between, which would install a commit nothing checked.
  # The branch tip may still be in CI, so a missing tag fails the run rather than
  # quietly installing whatever merged last.
  if [ -n "$TAG" ]; then
    TARGET="$TAG"
    WANT="$(git rev-parse -q --verify "refs/tags/$TAG^{commit}")" || {
      echo "[update] release tag $TAG is not on origin after the fetch - refusing to update to the branch tip instead; nothing was changed"
      write_result false; exit 1
    }
  else
    TARGET="origin/$BRANCH"
    WANT="$(git rev-parse -q --verify "refs/remotes/origin/$BRANCH^{commit}")" || {
      echo "[update] $TARGET does not name a commit after the fetch - refusing; nothing was changed"
      write_result false; exit 1
    }
  fi
  # `fetch --tags --force` takes whatever origin says the tag is, so the commit
  # GitHub names for it (passed by the server when it could read it) has the
  # final say. A mismatch is a tag moved or served from somewhere else.
  TAG_COMMIT="${STAGE_UPDATE_TAG_COMMIT:-}"
  if [ -n "$TAG" ] && [ -n "$TAG_COMMIT" ] && [ "$WANT" != "$TAG_COMMIT" ]; then
    echo "[update] release tag $TAG is at ${WANT:0:12} after the fetch, but GitHub names ${TAG_COMMIT:0:12} for it - refusing; nothing was changed"
    write_result false; exit 1
  fi
  # A checkout already past the newest release (commits on top of it, none released
  # yet) has nothing to install: a fast-forward cannot go back, and this is not a
  # failure. Told from a rollback by the installed version (HEAD:package.json, the tree
  # the box runs now): past the release it is still that release's version, while a
  # rollback runs a newer one.
  if [ -n "$TAG" ] && [ -z "${STAGE_UPDATE_CHECKOUT:-}" ] && [ "$(git rev-parse HEAD)" != "$WANT" ] &&
    git merge-base --is-ancestor "$WANT" HEAD; then
    RUNNING="$(git show HEAD:package.json 2>/dev/null | node -e 'let s="";process.stdin.on("data",(d)=>(s+=d)).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).version??""))}catch{}})' 2>/dev/null)"
    if [ -n "$RUNNING" ] && [ "v${RUNNING#v}" = "$TAG" ]; then
      echo "[update] this install is newer than $TAG, the latest release; it will update at the next one - nothing was changed"
      write_result true unchanged; exit 0
    fi
  fi
  # May this box move to $TAG at all (scripts/update-gate.ts: no older version, no
  # unsigned release, no unverified tip without the override), and is it ours?
  # Any doubt refuses: there is no path past a check that could not be made.
  if GATE="$(node --no-warnings "$REPO/scripts/update-gate.ts" "$BRANCH" "$TAG" 2>&1)"; then GATE_RC=0; else GATE_RC=$?; fi
  [ -z "$GATE" ] || printf '%s\n' "$GATE"
  # Only a decision goes ahead: 0 (verify the release) or 3 (unverified, saying why on a
  # line that starts with "[update] ", as update.ps1 requires too). A refusal (1) says
  # why the same way. Anything else, either of those silent, or any other status (a
  # node too old to run it, a crash), is a check that did not decide, and refuses on a
  # line /log shows.
  case "$GATE_RC" in
    0) ;;
    1 | 3) [[ $'\n'$GATE == *$'\n[update] '* ]] || GATE_RC="undecided $GATE_RC" ;;
    *) GATE_RC="undecided $GATE_RC" ;;
  esac
  # Fail closed: an unverified go-ahead is only ever for a hand run with the override,
  # a pinned release and a branch tip alike. Any other run installs what verifies or
  # nothing, whatever the release check said.
  if [ "$GATE_RC" = 3 ] && [ "${STAGE_UPDATE_ALLOW_UNSIGNED:-}" != 1 ]; then
    echo "[update] the release check (scripts/update-gate.ts) let $TARGET through unverified without STAGE_UPDATE_ALLOW_UNSIGNED=1 - refusing; nothing was changed"
    write_result false; exit 1
  fi
  case "$GATE_RC" in
    0)
      # Is it ours? Its signed manifest must verify against the release signing key
      # of the tree installed now and name $TAG at $WANT, the commit this run moves to
      # (scripts/verify-release.ts, run from this working tree, which the fetch has
      # not touched). Only its own exit 0 goes ahead.
      if WHY="$(node --no-warnings "$REPO/scripts/verify-release.ts" "$TAG" "$WANT" 2>/dev/null)"; then VERIFY_RC=0; else VERIFY_RC=$?; fi
      if [ "$VERIFY_RC" = 0 ] && [ -n "$WHY" ]; then
        echo "[update] $WHY"
      else
        if [ "$VERIFY_RC" != 1 ] || [ -z "$WHY" ]; then
          WHY="the signature check (scripts/verify-release.ts) exited $VERIFY_RC without deciding"
        fi
        echo "[update] ${WHY%%$'\n'*} - refusing $TAG; nothing was changed"
        write_result false; exit 1
      fi
      ;;
    3) ;;
    1) write_result false; exit 1 ;;
    *)
      echo "[update] the release check (scripts/update-gate.ts) exited ${GATE_RC#undecided } without deciding - refusing; nothing was changed"
      write_result false; exit 1
      ;;
  esac

  if [ -n "${STAGE_UPDATE_CHECKOUT:-}" ]; then
    # Switching tracks: point the local branch at the target, wherever it was.
    echo "[update] git checkout -B $BRANCH $WANT ($TARGET)"
    git checkout -B "$BRANCH" "$WANT" || { echo "[update] git checkout failed"; write_result false; exit 1; }
  else
    # --ff-only so a box that has somehow diverged fails loudly instead of having
    # its history rewritten underneath it.
    echo "[update] git merge --ff-only $WANT ($TARGET)"
    git merge --ff-only "$WANT" || { echo "[update] git merge failed (diverged or offline)"; write_result false; exit 1; }
  fi
  # A fast-forward to an ancestor (an older tag, or a tip the checkout is already
  # past) succeeds and moves nothing, so every move is judged by where HEAD is,
  # never by the command's status.
  if [ "$(git rev-parse HEAD 2>/dev/null)" != "$WANT" ]; then
    echo "[update] the checkout is not at $TARGET (${WANT:0:12}) after the move (a fast-forward cannot go back; STAGE_UPDATE_CHECKOUT=1 moves it) - refusing"
    write_result false; exit 1
  fi
  [ -n "$TAG" ] && echo "[update] now on release $TAG"
  # Decide what's actually needed. The backend runs via tsx (no build), so a
  # backend-only update just needs a restart. Reinstall only when the lockfile
  # changed; rebuild only when renderer/build inputs changed. Default to doing the
  # work whenever we can't tell (no record of a finished build, or build/ missing, or
  # no build/servicecue: a build whose page bundle failed leaves none, and the next
  # update tries again).
  NEW_REV="$(git rev-parse HEAD 2>/dev/null || echo none)"
  if [ "$OLD_REV" != "none" ] && [ "$NEW_REV" != "none" ] && [ "$OLD_REV" != "$NEW_REV" ]; then
    echo "[update] $(git rev-parse --short "$OLD_REV") -> $(git rev-parse --short "$NEW_REV") ($(git rev-list --count "$OLD_REV..$NEW_REV" 2>/dev/null || echo '?') commits)"
    echo "[update] what changed:"
    # `-n 40`, not `| head -40`: under `set -o pipefail` a reader that stops
    # early SIGPIPEs the writer and fails the whole pipeline — which here would
    # abort the update at the narration step, after the pull. Letting git limit
    # itself removes the early-closing reader entirely. (Same shape as the
    # installer's release-JSON pipes.)
    git log --no-merges -n 40 --pretty=format:'[update]   %s' "$OLD_REV..$NEW_REV" 2>/dev/null
    echo ""
  fi
  NEED_INSTALL=1
  NEED_BUILD=1
  # Whether a package the server runs changed, or only the build tools did.
  RUNTIME_CHANGED=1
  # What is installed and built is judged from the commit the last clean install and build
  # finished on (build/.built-rev, removed before any install or build and written again
  # only once the install has succeeded and the pages are in place), not from HEAD before
  # the pull: a failed `npm ci` or build leaves HEAD on the new commit, and a retry that diffed
  # from there would see nothing to do and restart onto a tree that never built.
  BASE=none
  if [ -f build/.built-rev ]; then
    BASE="$(head -n 1 build/.built-rev)"
    if ! git cat-file -e "${BASE}^{commit}" 2>/dev/null; then
      echo "[update] build/.built-rev names a commit this checkout does not have - reinstalling and rebuilding"
      BASE=none
    fi
  else
    echo "[update] no record of a finished install and build (build/.built-rev) - reinstalling and rebuilding"
  fi
  # A missing page bundle is a reason to build, unless the build that left it missing says it
  # failed on the commit this update starts from (build/servicecue.failed: the commit, then why):
  # a bundle that keeps failing must not cost every update a reinstall and a build.
  BUNDLE_KNOWN_FAILED=0
  if [ ! -f build/servicecue/deploy.json ] && [ -f build/servicecue.failed ] && [ "$(head -n 1 build/servicecue.failed)" = "$BASE" ]; then BUNDLE_KNOWN_FAILED=1; fi
  if [ "$BASE" != "none" ] && [ "$NEW_REV" != "none" ] && [ -d build ] && { [ -f build/servicecue/deploy.json ] || [ "$BUNDLE_KNOWN_FAILED" = "1" ]; }; then
    # A diff that fails is not "nothing changed": the work stays on.
    if CHANGED="$(git diff --name-only "$BASE" "$NEW_REV" 2>/dev/null)"; then
      echo "[update] $(printf '%s\n' "$CHANGED" | grep -c .) file(s) changed since the last build"
      NEED_INSTALL=0; NEED_BUILD=0
    else
      echo "[update] git diff $BASE $NEW_REV failed - reinstalling and rebuilding"
    fi
  fi
  if [ "$NEED_INSTALL" = "0" ]; then
    # The manifests are judged by CONTENT, not filename. Every release carries a
    # version bump that rewrites package.json and package-lock.json without
    # changing a single dependency — matching on the path made this skip fire on
    # every update, so it never once saved the work it exists to save.
    # A helper that exits non-zero keeps the safe default, and the log says which one.
    if MANIFEST="$(node --no-warnings "$REPO/scripts/manifest-changed.ts" "$BASE" "$NEW_REV" 2>/dev/null)"; then :; else
      echo "[update] manifest-changed.ts exited $? - reinstalling and rebuilding"
      MANIFEST='{"deps":true,"manifest":true,"runtime":true}'
    fi
    case "$MANIFEST" in *'"deps":true'*) NEED_INSTALL=1; NEED_BUILD=1 ;; esac
    case "$MANIFEST" in *'"manifest":true'*) NEED_BUILD=1 ;; esac
    case "$MANIFEST" in *'"runtime":false'*) RUNTIME_CHANGED=0 ;; esac
    # Any build input change (scripts/build-inputs.ts lists them: the interface, and the
    # public ServiceCue page's Worker and contract) -> rebuild. Unreadable means rebuild.
    if INPUTS="$(node --no-warnings "$REPO/scripts/build-inputs.ts" 2>/dev/null <<<"$CHANGED")"; then :; else
      echo "[update] build-inputs.ts exited $? - rebuilding"
      INPUTS=true
    fi
    [ "$INPUTS" = "false" ] || NEED_BUILD=1
  fi

  # Nothing changed that the build reads: the failed bundle is still the failed bundle, now on this commit.
  if [ "$BUNDLE_KNOWN_FAILED" = "1" ] && [ "$NEED_BUILD" = "0" ]; then
    { printf '%s\n' "$NEW_REV"; tail -n +2 build/servicecue.failed; } > build/servicecue.failed.tmp && mv build/servicecue.failed.tmp build/servicecue.failed
    echo "[update] the page bundle failed to build on the last build and no build input changed — not retrying (build/servicecue.failed)"
  fi

  # The record names a tree this run is about to change: gone until the work succeeds, so a
  # failed install or build leaves none and the next run does the whole of it again, whatever
  # the commit it lands on. A record left behind would name the last good commit over a
  # node_modules that `npm ci` has already emptied.
  if [ "$NEED_INSTALL" = "1" ] || [ "$NEED_BUILD" = "1" ]; then
    rm -f build/.built-rev || { echo "[update] could not remove build/.built-rev before the install and build"; write_result false; exit 1; }
  fi

  # The pages this release was built with, in place of building them here: the most of an
  # update's time on a small machine. Only a release has them, never a branch tip.
  # scripts/fetch-web-build.ts, which came with the release, checks them with the release
  # signing key of the tree installed before the move ($OLD_REV), as the release itself was
  # checked, and only its own exit 0 takes them. Anything else, a refused signature
  # included, builds here and never fails the update: what is built is the release's own
  # source, which was verified before the move. Taken now and swapped in last, after the
  # install, so an install that fails leaves the old pages under the old server.
  PAGES_READY=0
  BUILD_INSTALL=$NEED_INSTALL
  if [ "$NEED_BUILD" = "1" ] && [ -n "$TAG" ]; then
    if [ ! -f scripts/fetch-web-build.ts ]; then
      echo "[update] $TAG is from before releases carried their built pages - building them here"
    else
      write_progress pages
      if web_build take "$TAG" "$NEW_REV" "$OLD_REV"; then PAGES_READY=1; fi
    fi
  fi
  UNCHANGED="dependencies unchanged"
  if [ "$PAGES_READY" = "1" ]; then
    # The server runs without the build tools, so none are installed for it.
    NPM_CI=(ci --omit=dev --no-audit --no-fund)
    if [ "$NEED_INSTALL" = "1" ] && [ "$RUNTIME_CHANGED" = "0" ]; then
      UNCHANGED="only build tools changed, and the pages came built"
      NEED_INSTALL=0
    fi
  else
    choose_build_install
  fi

  if [ "$NEED_INSTALL" = "1" ]; then
    if ! npm_ci; then
      # Nothing was swapped, so the pages in use are still the old ones and nothing here is needed.
      if [ "$PAGES_READY" = "1" ]; then rm -rf build/.web-build; fi
      echo "[update] npm ci failed"; write_result false; exit 1
    fi
  else
    echo "[update] $UNCHANGED — skipping npm ci"
  fi

  # On what this run took, never on finding the folder there.
  if [ "$PAGES_READY" = "1" ]; then
    if web_build place "$TAG" "$NEW_REV"; then
      NEED_BUILD=0
    else
      # As if nothing had been taken: this run may have left the build tools out, or removed them.
      NEED_INSTALL=$BUILD_INSTALL
      choose_build_install
      if [ "$NEED_INSTALL" = "1" ]; then
        npm_ci || { echo "[update] npm ci failed"; write_result false; exit 1; }
      fi
    fi
  fi

  if [ "$NEED_BUILD" = "1" ]; then
    write_progress build
    echo "[update] npm run build"
    npm run build || { echo "[update] npm run build failed"; write_result false; exit 1; }
    # What a run that could not swap the pages in, or was stopped, left. Only now: its old/
    # may hold the only copy of the pages the build has just replaced.
    rm -rf build/.web-build
  elif [ "$PAGES_READY" = "0" ]; then
    echo "[update] no renderer changes — skipping npm run build (backend runs via tsx)"
  fi
  # Installed, and its pages in place, on this commit: the next update judges what it needs from here.
  # A record that cannot be written costs the next update a full install and build.
  if ! { mkdir -p build && printf '%s\n' "$NEW_REV" > build/.built-rev.tmp && mv build/.built-rev.tmp build/.built-rev; }; then
    echo "[update] could not record $NEW_REV as installed and built (build/.built-rev); the next update reinstalls and rebuilds"
  fi
} >>"$LOG" 2>&1

# auto-install mode: the build is applied but the operator chooses when the
# displays go dark. Leave a marker the app reports as "restart pending" and stop
# here — the running process keeps serving the OLD build until someone restarts.
# A restart the server holds (a service under way) ends the same way.
RESTART_HELD=""
if [ -z "${STAGE_UPDATE_DEFER_RESTART:-}" ]; then
  GATE="$(may_restart)" || RESTART_HELD=1
  [ -n "$GATE" ] && echo "[update] $GATE" >>"$LOG" 2>&1
fi
if [ -n "${STAGE_UPDATE_DEFER_RESTART:-}" ] || [ -n "$RESTART_HELD" ]; then
  write_result true
  if [ -n "${STAGE_UPDATE_RESTART_PENDING:-}" ]; then
    # The marker is how the app learns a restart is pending; without it the update
    # is applied but nothing says so. Log the failure, and carry on: the build is done.
    date -u +%Y-%m-%dT%H:%M:%SZ > "$STAGE_UPDATE_RESTART_PENDING" 2>/dev/null ||
      echo "[update] could not write the restart-pending marker at $STAGE_UPDATE_RESTART_PENDING; the app offers the restart in Settings only after a few minutes" >>"$LOG" 2>&1
  fi
  [ -n "$RESTART_HELD" ] || echo "[update] build applied; restart deferred (auto-install mode)" >>"$LOG" 2>&1
  exit 0
fi

write_progress restarting
write_result true

# Let the HTTP response flush, then restart by stopping the server (stop_server). Its
# lines go to update.log as well as /log: the server they would reach /log through
# is stopping, or already gone.
stop_note() {
  echo "[update] $*" >>"$LOG" 2>&1
  [ -z "$ULOG" ] || echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) [update.sh] $*" >>"$ULOG" 2>/dev/null || true
}
sleep 2
if [ -n "${STAGE_UPDATE_SERVER_PID:-}" ]; then
  STOPPED="$(stop_server)" || true
  [ -z "$STOPPED" ] || stop_note "$STOPPED"
fi
