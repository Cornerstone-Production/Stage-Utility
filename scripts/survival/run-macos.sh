#!/usr/bin/env bash
#
# run-macos.sh — does a detached child survive `launchctl bootout`?
#
# This is the teardown `brew services stop` performs, and a Homebrew track
# switch depends on surviving it: uninstall stops the agent, and the work
# (install, then services start) continues afterwards.
#
# launchd kills by JOB, and spawning with detached:true calls setsid(), which
# escapes it. Verified by hand on 2026-08-02; this makes it repeatable.

set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
NODE="$(command -v node)"
LABEL="com.stageutility.survival-test"
# What this test registered before the rename. A run that died then left it
# loaded in the user's domain, so cleanup removes it too.
OLD_LABEL="com.cornerstone.stage-survival-test"

# wait_for_spawn / wait_for_finish / report_no_spawn — shared with run-linux.sh.
# shellcheck source=scripts/survival/lib.sh
. "$HERE/lib.sh"
# One private folder for both files, removed whole. `mktemp -t survival` made a
# file and the ".plist" appended to its name made a second path, so the first was
# never removed; the log was never removed at all.
WORK="$(mktemp -d)"
PLIST="$WORK/survival.plist"
LOG="$WORK/survival.log"

cleanup() {
  launchctl bootout "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || true
  launchctl bootout "gui/$(id -u)/$OLD_LABEL" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

cat > "$PLIST" <<PLISTEOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>$NODE</string><string>$HERE/parent.ts</string></array>
  <key>EnvironmentVariables</key><dict>
    <key>SURVIVAL_LOG</key><string>$LOG</string>
  </dict>
  <key>RunAtLoad</key><true/>
</dict></plist>
PLISTEOF

launchctl bootstrap "gui/$(id -u)" "$PLIST"
# bootstrap does not reliably honour RunAtLoad, so start it explicitly.
launchctl kickstart "gui/$(id -u)/$LABEL"

if ! wait_for_spawn "$LOG"; then
  report_no_spawn macos "launchd job" "$LOG"
  exit 1
fi
launchctl bootout "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || true
# Until the worker has finished or is gone, not a fixed number of seconds.
wait_for_finish "$LOG" || true

if grep -q FINISHED "$LOG" 2>/dev/null; then
  echo "  macos survival: detached child outlived launchctl bootout and finished"
elif ! grep -q "^START " "$LOG" 2>/dev/null; then
  # "no FINISHED" is also what a worker that never ran looks like. Same
  # distinction run-linux.sh makes: that is a broken test, not a result.
  echo "  macos survival: INVALID - the parent ran but the worker never started"
  echo "  --- log ---"; sed 's/^/    /' "$LOG"
  exit 1
else
  echo "  macos survival: FAILED - the child did not finish after bootout"
  echo "  --- log ---"; sed 's/^/    /' "$LOG"
  echo "  A Homebrew track switch cannot be trusted while this fails: the"
  echo "  install step runs after the agent has been stopped."
  exit 1
fi
