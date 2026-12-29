#!/usr/bin/env bash
# The release manifest: one line naming a release tag and the commit it is at,
# signed with the release signing key, which a git install checks before it moves
# to a tag.
#
#   scripts/release-manifest.sh write <version> <commit>
#       prints the manifest: `v<version> <commit>` and a newline. The release
#       workflow's sign job writes release-commit.txt with it, and the artifacts job
#       writes it again to check the signature against before it attaches both.
#
#   scripts/release-manifest.sh web-build <version> <commit> <archive>
#       prints web-build.txt: `v<version> <commit> <sha256 of the archive>` and a
#       newline, for web-build.tar.gz (scripts/pack-web-build.sh). Written and checked
#       by the same two jobs. A line of its own: installed servers compare the manifest
#       above byte for byte, so nothing can be added to it.
#
# A git install checks the manifest with scripts/verify-release.ts (scripts/update.sh and
# scripts/update.ps1 call it) and web-build.txt with scripts/fetch-web-build.ts, and
# so does scripts/release-signing-dry-run.sh.
#
# Each signature is RSA PKCS#1 v1.5 over SHA-256, made by
# scripts/sign-release-assets.sh, as for every other payload a machine updates from.
set -euo pipefail

VERSION_RE='^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'
COMMIT_RE='^[0-9a-f]{40}$'

usage() {
  echo "usage: release-manifest.sh write <version> <commit> | web-build <version> <commit> <archive>" >&2
  exit 2
}

case "${1:-}/$#" in
  write/3 | web-build/4) ;;
  *) usage ;;
esac
[[ $2 =~ $VERSION_RE ]] || { echo "'$2' is not a release version" >&2; exit 1; }
[[ $3 =~ $COMMIT_RE ]] || { echo "'$3' is not a full commit sha" >&2; exit 1; }
if [ "$1" = write ]; then
  printf 'v%s %s\n' "$2" "$3"
else
  hash="$(openssl dgst -sha256 -r "$4")"
  hash="${hash%% *}"
  [[ $hash =~ ^[0-9a-f]{64}$ ]] || { echo "could not hash $4" >&2; exit 1; }
  printf 'v%s %s %s\n' "$2" "$3" "$hash"
fi
