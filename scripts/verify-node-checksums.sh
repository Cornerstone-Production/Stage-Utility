#!/usr/bin/env bash
#
# verify-node-checksums.sh — check a Node release's signed checksum list.
#
#   Usage: scripts/verify-node-checksums.sh <SHASUMS256.txt.asc> <out SHASUMS256.txt>
#
# nodejs.org signs SHASUMS256.txt with the release team's keys. The archive and
# its checksum come from the same host, so a checksum alone proves only that the
# download was not corrupted. This verifies the signature against the keys pinned
# in scripts/node-release-keys.asc (the active keys of github.com/nodejs/release-keys),
# and writes the SIGNED text to <out>, so the hashes the caller checks are the ones
# that were signed. Needs gpg. Exits non-zero on a missing key, a bad signature or
# no gpg.
set -euo pipefail

SIGNED="${1:?usage: verify-node-checksums.sh <SHASUMS256.txt.asc> <out>}"
OUT="${2:?usage: verify-node-checksums.sh <SHASUMS256.txt.asc> <out>}"
KEYS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/node-release-keys.asc"

command -v gpg >/dev/null || { echo "gpg is required to verify the Node release signature" >&2; exit 1; }

home="$(mktemp -d)"
trap 'rm -rf "$home"' EXIT
chmod 700 "$home"
export GNUPGHOME="$home"
gpg --batch --quiet --import "$KEYS" 2>/dev/null

# --decrypt on a clearsigned file verifies it and writes the text that was signed.
status="$(gpg --batch --status-fd 1 --output "$OUT" --decrypt "$SIGNED" 2>/dev/null)" \
  || { rm -f "$OUT"; echo "Node checksum signature check failed for $SIGNED" >&2; exit 1; }
grep -q '^\[GNUPG:\] VALIDSIG ' <<<"$status" \
  || { rm -f "$OUT"; echo "no valid signature on $SIGNED" >&2; exit 1; }
