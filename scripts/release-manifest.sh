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
#   scripts/release-manifest.sh check <manifest> <signature> <public-key> <tag> <commit>
#       exit 0 when <signature> is the key's signature of <manifest> and the
#       manifest is exactly the line for <tag> at <commit>; otherwise exit 1 and
#       say why on one line. scripts/update.sh calls it with the key from the
#       installed tree and the commit the fetched tag is at. scripts/update.ps1
#       does the same in PowerShell; scripts/update-scripts.test.ts runs both on
#       the same releases.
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
  check)
    [ "$#" -eq 6 ] || { echo "usage: release-manifest.sh check <manifest> <signature> <public-key> <tag> <commit>" >&2; exit 2; }
    manifest="$2" sig="$3" key="$4" tag="$5" commit="$6"
    [[ $commit =~ $COMMIT_RE ]] || { echo "'$commit' is not a full commit sha, so there is nothing to check the manifest against"; exit 1; }
    if ! command -v openssl >/dev/null 2>&1; then
      echo "openssl is not installed, so the release's signature cannot be checked"
      exit 1
    fi
    # The signature first: nothing in the manifest is read until it is ours.
    if ! openssl dgst -sha256 -verify "$key" -signature "$sig" "$manifest" >/dev/null 2>&1; then
      echo "release-commit.txt.sig does not verify against the installed release signing key"
      exit 1
    fi
    # Byte for byte the line the release workflow signs: one line, nothing more.
    if [ "$(cat "$manifest")" != "$tag $commit" ] || [ "$(wc -c <"$manifest" | tr -d ' ')" -ne $((${#tag} + 1 + ${#commit} + 1)) ]; then
      # Signed by our key, so it is ours to show, cut to one bounded line.
      said="$(head -c 120 "$manifest" | LC_ALL=C tr -c '0-9A-Za-z.\n -' '?' | head -n 1)"
      echo "the signed manifest names '$said', not $tag at $commit"
      exit 1
    fi
    echo "release-commit.txt is signed by the installed release signing key and names $tag at ${commit:0:12}"
    ;;
  *)
    echo "usage: release-manifest.sh write <version> <commit> | check <manifest> <signature> <public-key> <tag> <commit>" >&2
    exit 2
    ;;
esac
