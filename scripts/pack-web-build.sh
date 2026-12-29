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
set -euo pipefail

BUILD="${1:?usage: pack-web-build.sh <build-dir> <out-dir>}"
OUT="${2:?usage: pack-web-build.sh <build-dir> <out-dir>}"

mkdir -p "$OUT"
# COPYFILE_DISABLE: macOS tar would add a ._ file beside each one that has attributes.
COPYFILE_DISABLE=1 tar --format=ustar -czf "$OUT/web-build.tar.gz" -C "$BUILD" renderer servicecue
echo "web-build.tar.gz  $(wc -c <"$OUT/web-build.tar.gz" | tr -d ' ') bytes"
