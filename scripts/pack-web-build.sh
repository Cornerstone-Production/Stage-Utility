#!/usr/bin/env bash
# Pack the built pages for the release: web-build.tar.gz, what a git install takes
# instead of building them (scripts/fetch-web-build.ts).
#
#   scripts/pack-web-build.sh <build-dir> <out-dir>
#
# Holds <build-dir>'s renderer/ and servicecue/ and nothing else. Run after
# scripts/build-artifacts.sh, which fails unless both are there and newer than what they
# are built from. The format is plain ustar, the one the reader takes: it refuses the
# extended headers other formats add. A path ustar cannot hold (about 255 characters)
# fails here.
#
# What it packed is then read back by the reader an update uses (fetch-web-build.ts read),
# which fails this for an archive no update would take: a page missing, an entry it refuses,
# or either size over its cap. Plain node, as an update runs it.
set -euo pipefail

BUILD="${1:?usage: pack-web-build.sh <build-dir> <out-dir>}"
OUT="${2:?usage: pack-web-build.sh <build-dir> <out-dir>}"

mkdir -p "$OUT"
# COPYFILE_DISABLE: macOS tar would add a ._ file beside each one that has attributes.
COPYFILE_DISABLE=1 tar --format=ustar -czf "$OUT/web-build.tar.gz" -C "$BUILD" renderer servicecue
node --no-warnings "$(dirname "${BASH_SOURCE[0]}")/fetch-web-build.ts" read "$OUT/web-build.tar.gz"
echo "web-build.tar.gz  $(wc -c <"$OUT/web-build.tar.gz" | tr -d ' ') bytes"
