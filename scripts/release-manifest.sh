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
# A git install checks it with scripts/verify-release.ts (scripts/update.sh and
# scripts/update.ps1 call it), and so does scripts/release-signing-dry-run.sh.
#
# The signature is RSA PKCS#1 v1.5 over SHA-256, made by
# scripts/sign-release-assets.sh, as for every other payload a machine updates from.
set -euo pipefail

VERSION_RE='^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'
COMMIT_RE='^[0-9a-f]{40}$'

case "${1:-}" in
  write)
    [ "$#" -eq 3 ] || { echo "usage: release-manifest.sh write <version> <commit>" >&2; exit 2; }
    [[ $2 =~ $VERSION_RE ]] || { echo "'$2' is not a release version" >&2; exit 1; }
    [[ $3 =~ $COMMIT_RE ]] || { echo "'$3' is not a full commit sha" >&2; exit 1; }
    printf 'v%s %s\n' "$2" "$3"
    ;;
  *)
    echo "usage: release-manifest.sh write <version> <commit>" >&2
    exit 2
    ;;
esac
