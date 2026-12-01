#!/usr/bin/env bash
# Has the commit at <rev> anything for a beta release? Reads git and the commit's
# `build` status, and hands them to scripts/release-pending.ts, which decides,
# logs the [release] line and writes `release` to $GITHUB_OUTPUT.
#
#   scripts/release-pending.sh refs/remotes/origin/beta   (the hourly job: beta as data)
#   scripts/release-pending.sh HEAD                       (a release run on beta)
#
# Env: GH_TOKEN and GITHUB_REPOSITORY for the status, DISPATCH ("true" for a run
# started by hand). It only reads: <rev> need not be checked out.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HEAD_SHA=$(git rev-parse --verify "$1^{commit}")

# Measured from the tag Decide the version measures from, the nearest of any
# kind: after a stable release is merged back, a beta tag would still count the
# fixes the stable one shipped, and this would gate a head that Decide then
# stands down, every hour.
TAG=$(git describe --tags --abbrev=0 --match 'v[0-9]*' "$HEAD_SHA" 2>/dev/null || true)
HEAD_IS_BUMP=false HEAD_IN_TAG=false COMMITS=0
if [[ "$(git log -1 --format=%s "$HEAD_SHA")" == "chore(release): v"* ]]; then HEAD_IS_BUMP=true; fi
# Any release tag, stable included: a release PR can ship beta's head before an
# hourly run tags it, and a beta after that stable would be a lower version
# carrying the same work.
if [ -n "$(git tag --list 'v[0-9]*' --contains "$HEAD_SHA")" ]; then HEAD_IN_TAG=true; fi
if [ -n "$TAG" ]; then COMMITS=$(git rev-list --count --no-merges "$TAG..$HEAD_SHA"); fi
LEVEL=$("$here/release-level.sh" "${TAG:+$TAG..}$HEAD_SHA")
# Only the release workflow writes it: success once the gate passed, failure
# once it failed. So the hourly run does not judge the same head twice.
BUILD=$(gh api "repos/${GITHUB_REPOSITORY}/commits/${HEAD_SHA}/status" \
  --jq '[.statuses[] | select(.context == "build")][0].state // ""')
export HEAD_SHA TAG HEAD_IS_BUMP HEAD_IN_TAG COMMITS LEVEL BUILD
node --no-warnings "$here/release-pending.ts"
