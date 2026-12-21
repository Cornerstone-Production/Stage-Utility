#!/usr/bin/env bash
#
# build-artifacts.sh — assemble one downloadable archive per platform.
#
# Each archive is a complete install: the bundled server, the compiled interface,
# and a Node runtime. A machine that unpacks one needs nothing else — no Node, no
# npm, no build toolchain, not to install and not to update.
#
# Every platform is built HERE, on one runner, because there is nothing to
# cross-compile. The per-platform part is which Node binary gets copied in, and
# which prebuilt sharp (stage-plot backgrounds) goes into the node_modules/ beside
# server.mjs: sharp and its JavaScript dependencies, plus that platform's libvips
# build, each the exact version and hash package-lock.json pins
# (stage-native-modules.ts). The rest of the server is bundled pure JavaScript.
#
#   Usage: scripts/build-artifacts.sh <version> [outdir]
#
set -euo pipefail

VERSION="${1:?usage: build-artifacts.sh <version> [outdir]}"
OUT="${2:-dist}"
NODE_VERSION="${NODE_VERSION:-24.18.1}"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$OUT"
# An archive or checksum list left by an earlier run would be hashed into SHA256SUMS below.
rm -f "$OUT"/stage-utility-*.tar.gz "$OUT"/SHA256SUMS

# platform:node-dist-name:archive-ext-of-the-node-download
PLATFORMS=(
  "linux-x64:node-v${NODE_VERSION}-linux-x64:tar.xz"
  "linux-arm64:node-v${NODE_VERSION}-linux-arm64:tar.xz"
  "darwin-arm64:node-v${NODE_VERSION}-darwin-arm64:tar.gz"
  "darwin-x64:node-v${NODE_VERSION}-darwin-x64:tar.gz"
  "win-x64:node-v${NODE_VERSION}-win-x64:zip"
)

echo "==> building the server bundle and interface"
node scripts/bundle-server.ts
[ -d build/renderer ] || { echo "build/renderer missing — run npm run build first" >&2; exit 1; }
# The public ServiceCue page, ready to upload. `npm run build` makes it too, but lets a
# failure pass so an update never stops on it; a release must not ship without it, so
# one that is missing here is made by the command that fails.
[ -f build/servicecue/deploy.json ] || node --import tsx scripts/servicecue-bundle.ts
[ -f build/servicecue/deploy.json ] || { echo "build/servicecue/deploy.json missing" >&2; exit 1; }
# Present is not current: a build left from an earlier checkout would ship under this
# VERSION. Nothing records the commit a build came from, so compare times: no file a
# build reads may be newer than what it produced.
if stale="$(node scripts/build-inputs.ts --newer-than build/renderer build/servicecue)"; then :; else
  echo "the build is older than its inputs - run npm run build first:" >&2
  printf '%s\n' "$stale" | sed -n 1,10p >&2
  exit 1
fi

# One signed checksum list from nodejs.org covers every download below. Its signature is
# checked against the release keys pinned in the repo, so the hashes are the Node team's
# and not merely whatever the download host served beside the archive. An unverified
# runtime is the last thing that should end up inside something people install.
echo "==> fetching and verifying Node ${NODE_VERSION} checksums"
curl -fsSL -o "$WORK/SHASUMS256.txt.asc" "https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt.asc"
scripts/verify-node-checksums.sh "$WORK/SHASUMS256.txt.asc" "$WORK/SHASUMS256.txt"

for entry in "${PLATFORMS[@]}"; do
  IFS=: read -r plat dist ext <<<"$entry"
  echo "==> $plat"
  archive="${dist}.${ext}"

  curl -fsSL -o "$WORK/$archive" "https://nodejs.org/dist/v${NODE_VERSION}/${archive}"
  ( cd "$WORK" && grep " ${archive}\$" SHASUMS256.txt | sha256sum -c - >/dev/null ) \
    || { echo "checksum failed for $archive" >&2; exit 1; }

  stage="$WORK/stage-$plat"
  mkdir -p "$stage/build"
  cp build/server.mjs "$stage/"
  [ -f build/server.mjs.map ] && cp build/server.mjs.map "$stage/"
  cp -R build/renderer "$stage/build/renderer"
  cp -R build/servicecue "$stage/build/servicecue"
  cp -R public "$stage/public"
  # The kiosk installers. Served over HTTP by /kiosk/<name>, and the command an
  # operator is told to paste is printed in the app's own Advanced settings -- so
  # leaving them out of the artifact made the release's headline feature a 404 on
  # every install that is not a git checkout.
  mkdir -p "$stage/scripts"
  cp -R scripts/kiosk "$stage/scripts/kiosk"
  cp LICENSE "$stage/"
  printf '%s\n' "$VERSION" > "$stage/VERSION"
  # sharp is left out of the bundle (it loads native code), so it ships here.
  node scripts/stage-native-modules.ts "$plat" "$stage"

  # Just the runtime. npm, corepack and the headers are build tooling that a
  # packaged install never invokes.
  case "$ext" in
    zip)
      ( cd "$WORK" && unzip -q -o "$archive" "${dist}/node.exe" )
      cp "$WORK/${dist}/node.exe" "$stage/"
      ;;
    *)
      tar -xf "$WORK/$archive" -C "$WORK" "${dist}/bin/node"
      cp "$WORK/${dist}/bin/node" "$stage/"
      chmod +x "$stage/node"
      ;;
  esac

  out="$OUT/stage-utility-${VERSION}-${plat}.tar.gz"
  tar -czf "$out" -C "$stage" .
  echo "    $(basename "$out")  $(du -h "$out" | cut -f1)"
done

# Not published as a release asset — GitHub already serves a per-asset digest
# through the releases API, and that is what the installers verify against. This
# file exists so the Homebrew formula generator can read the hashes without a
# network call of its own.
echo "==> checksums (local, for the Homebrew formula)"
( cd "$OUT" && sha256sum stage-utility-*.tar.gz > SHA256SUMS && cat SHA256SUMS )
