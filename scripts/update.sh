#!/usr/bin/env bash
#
# update.sh — Applies an in-app update, then triggers a restart.
#
#   fast-forward to a release tag → npm ci → npm run build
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
#   STAGE_UPDATE_SERVER_PID  server pid to kill on success
#   STAGE_UPDATE_RESULT      path to write the JSON result file
set -uo pipefail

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

# Where a release's assets download from. main/services/github-repo.ts spells the
# same place for the server; this script cannot import it.
RELEASE_DOWNLOAD="https://github.com/Cornerstone-Production/Stage-Utility/releases/download"
# The manifest is one line and its signature a few hundred bytes.
ASSET_CAP=4096

# One asset of release $TAG into a file, or WHY says why not. GitHub answers a release
# download with a redirect to its asset host: that redirect is followed by hand,
# only to that host and only once, so a download cannot be steered anywhere else.
# The same function, in PowerShell, is Get-ReleaseAsset in scripts/update.ps1.
fetch_asset() { # name dest
  local out rc code loc
  out="$(curl -sS --proto =https --max-redirs 0 --connect-timeout 10 --max-time 30 --max-filesize "$ASSET_CAP" \
    -o "$2" -w '%{http_code} %{redirect_url}' "$RELEASE_DOWNLOAD/$TAG/$1" 2>/dev/null)" ||
    { rc=$?; WHY="could not download $1 for $TAG (curl exit $rc)"; return 1; }
  code="${out%% *}"
  loc="${out#* }"
  case "$code" in
    200) ;;
    301 | 302 | 303 | 307 | 308)
      case "$loc" in
        https://objects.githubusercontent.com/* | https://release-assets.githubusercontent.com/*) ;;
        *)
          WHY="GitHub sent the download of $1 for $TAG to $(printf '%s' "${loc%%\?*}" | LC_ALL=C tr -cd '[:alnum:]:/._-' | cut -c 1-120), which is not its release asset host"
          return 1
          ;;
      esac
      out="$(curl -sS --proto =https --max-redirs 0 --connect-timeout 10 --max-time 30 --max-filesize "$ASSET_CAP" \
        -o "$2" -w '%{http_code}' "$loc" 2>/dev/null)" ||
        { rc=$?; WHY="could not download $1 for $TAG from GitHub's asset host (curl exit $rc)"; return 1; }
      [ "$out" = 200 ] || { WHY="could not download $1 for $TAG (HTTP ${out:0:3} from GitHub's asset host)"; return 1; }
      ;;
    *) WHY="could not download $1 for $TAG (HTTP ${code:0:3})"; return 1 ;;
  esac
  [ "$(wc -c <"$2" | tr -d ' ')" -le "$ASSET_CAP" ] || { WHY="$1 for $TAG is larger than $ASSET_CAP bytes"; return 1; }
}

# Is release $TAG ours? Its signed manifest (release-commit.txt) must verify against
# the release signing key of the tree installed now, never the fetched one, and name
# $TAG at the commit the fetched tag is at. WHY says why not; nothing is left behind.
verify_release() {
  local dir have
  dir="$(mktemp -d)" || { WHY="could not make a temporary folder to check $TAG in"; return 1; }
  have="$(git rev-parse -q --verify "refs/tags/$TAG^{commit}")"
  if ! git show "HEAD:scripts/kiosk/release-signing.pub.pem" >"$dir/key.pem" 2>/dev/null; then
    WHY="the installed tree has no release signing key (scripts/kiosk/release-signing.pub.pem) to check $TAG against"
  elif fetch_asset release-commit.txt "$dir/release-commit.txt" && fetch_asset release-commit.txt.sig "$dir/release-commit.txt.sig"; then
    if WHY="$(bash "$REPO/scripts/release-manifest.sh" check "$dir/release-commit.txt" "$dir/release-commit.txt.sig" "$dir/key.pem" "$TAG" "$have")"; then
      rm -rf "$dir"
      echo "[update] $WHY"
      return 0
    fi
    [ -n "$WHY" ] || WHY="scripts/release-manifest.sh could not check release-commit.txt"
  fi
  rm -rf "$dir"
  return 1
}

write_result() {
  node -e 'const fs=require("fs");let log="";try{log=fs.readFileSync(process.argv[3],"utf8").slice(-4000)}catch{}fs.writeFileSync(process.argv[2],JSON.stringify({ok:process.argv[1]==="true",finishedAt:new Date().toISOString(),log}))' \
    "$1" "$RESULT" "$LOG" 2>/dev/null || true
  persist_run "$([ "$1" = "true" ] && echo success || echo FAILED)"
}

{
  write_progress pull
  # A tag is verified code (the release workflow tests and builds before tagging);
  # the branch tip may still be in CI or have failed it. TAG is resolved by the
  # server, which orders versions properly — a shell `sort -V` ranks a prerelease
  # above its own release. Empty TAG = the track has never released, so follow the
  # tip rather than refusing to update at all. A TAG that is set and missing fails.
  TAG="${STAGE_UPDATE_TAG:-}"
  echo "[update] git fetch --tags --force origin $BRANCH"
  git fetch --tags --force origin "$BRANCH" || { echo "[update] git fetch failed (offline?)"; write_result false; exit 1; }

  # The server pinned this release; landing anywhere else is not this update. The
  # branch tip may still be in CI, so a missing tag fails the run rather than
  # quietly installing whatever merged last.
  if [ -n "$TAG" ] && ! git rev-parse -q --verify "refs/tags/$TAG^{commit}" >/dev/null; then
    echo "[update] release tag $TAG is not on origin after the fetch - refusing to update to the branch tip instead; nothing was changed"
    write_result false; exit 1
  fi
  # `fetch --tags --force` takes whatever origin says the tag is, so the commit
  # GitHub names for it (passed by the server when it could read it) has the
  # final say. A mismatch is a tag moved or served from somewhere else.
  TAG_COMMIT="${STAGE_UPDATE_TAG_COMMIT:-}"
  if [ -n "$TAG" ] && [ -n "$TAG_COMMIT" ]; then
    HAVE="$(git rev-parse -q --verify "refs/tags/$TAG^{commit}")"
    if [ "$HAVE" != "$TAG_COMMIT" ]; then
      echo "[update] release tag $TAG is at ${HAVE:0:12} after the fetch, but GitHub names ${TAG_COMMIT:0:12} for it - refusing; nothing was changed"
      write_result false; exit 1
    fi
  fi
  # May this box move to $TAG at all (scripts/update-gate.ts: no older version, no
  # unsigned release, no unverified tip on a track that releases), and is it ours?
  # Any doubt refuses: there is no path past a check that could not be made.
  if GATE="$(node --no-warnings "$REPO/scripts/update-gate.ts" "$BRANCH" "$TAG" 2>&1)"; then GATE_RC=0; else GATE_RC=$?; fi
  [ -z "$GATE" ] || printf '%s\n' "$GATE"
  case "$GATE_RC" in
    0)
      if ! verify_release; then
        echo "[update] $WHY - refusing $TAG; nothing was changed"
        write_result false; exit 1
      fi
      ;;
    3) ;;
    *)
      # Its own refusal says why. Anything else (a node too old to run it, a crash)
      # still refuses, and says so on a line /log shows.
      if [ "$GATE_RC" != 1 ] || [[ $GATE != *"[update] "* ]]; then
        echo "[update] the release check (scripts/update-gate.ts) exited $GATE_RC without deciding - refusing; nothing was changed"
      fi
      write_result false; exit 1
      ;;
  esac
  TARGET="${TAG:-origin/$BRANCH}"
  # The commit this run decided on (the verified release, or the tip it may follow),
  # resolved before the move: after any move, HEAD must be exactly there.
  if [ -n "$TAG" ]; then WANT_REF="refs/tags/$TAG^{commit}"; else WANT_REF="refs/remotes/origin/$BRANCH^{commit}"; fi
  WANT="$(git rev-parse -q --verify "$WANT_REF")" || { echo "[update] $TARGET does not name a commit after the fetch - refusing; nothing was changed"; write_result false; exit 1; }

  if [ -n "${STAGE_UPDATE_CHECKOUT:-}" ]; then
    # Switching tracks: point the local branch at the target, wherever it was.
    echo "[update] git checkout -B $BRANCH $TARGET"
    git checkout -B "$BRANCH" "$TARGET" || { echo "[update] git checkout failed"; write_result false; exit 1; }
  else
    # --ff-only so a box that has somehow diverged fails loudly instead of having
    # its history rewritten underneath it.
    echo "[update] git merge --ff-only $TARGET"
    git merge --ff-only "$TARGET" || { echo "[update] git merge failed (diverged or offline)"; write_result false; exit 1; }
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
  # What is installed and built is judged from the commit the last clean install and build
  # finished on (build/.built-rev, removed before any install or build and written again
  # only once both have succeeded), not from HEAD before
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
      MANIFEST='{"deps":true,"manifest":true}'
    fi
    case "$MANIFEST" in *'"deps":true'*) NEED_INSTALL=1; NEED_BUILD=1 ;; esac
    case "$MANIFEST" in *'"manifest":true'*) NEED_BUILD=1 ;; esac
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

  if [ "$NEED_INSTALL" = "1" ]; then
    write_progress install
    echo "[update] npm ci --include=dev"
    # --include=dev is REQUIRED: the service runs with NODE_ENV=production (set in
    # the systemd unit), which this detached updater inherits. Under that env npm
    # omits devDependencies by default — but the build tooling (vite, etc.) lives
    # in devDependencies, so a plain `npm ci` installs prod-only deps and the next
    # step fails with "vite: not found". Forcing dev deps keeps the build working.
    npm ci --include=dev || { echo "[update] npm ci failed"; write_result false; exit 1; }
  else
    echo "[update] dependencies unchanged — skipping npm ci"
  fi

  if [ "$NEED_BUILD" = "1" ]; then
    write_progress build
    echo "[update] npm run build"
    npm run build || { echo "[update] npm run build failed"; write_result false; exit 1; }
  else
    echo "[update] no renderer changes — skipping npm run build (backend runs via tsx)"
  fi
  # Installed and built on this commit: the next update judges what it needs from here.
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
      echo "[update] could not write the restart-pending marker at $STAGE_UPDATE_RESTART_PENDING; the app will not show that a restart is waiting" >>"$LOG" 2>&1
  fi
  [ -n "$RESTART_HELD" ] || echo "[update] build applied; restart deferred (auto-install mode)" >>"$LOG" 2>&1
  exit 0
fi

write_progress restarting
write_result true

# Let the HTTP response flush, then restart by exiting the server.
sleep 2
if [ -n "${STAGE_UPDATE_SERVER_PID:-}" ]; then
  kill "$STAGE_UPDATE_SERVER_PID" 2>/dev/null || true
fi
