#!/usr/bin/env bash
# A release manifest, signed and checked end to end with a key made for this run.
#
#   scripts/release-signing-dry-run.sh
#
# Writes a manifest the way the release workflow's sign job does
# (scripts/release-manifest.sh write), signs it the way that job does
# (scripts/sign-release-assets.sh, copied into a scratch tree with this run's key
# standing in for the RELEASE_SIGNING_KEY secret and its public half for the
# committed one), and checks
# it the way a git install does (scripts/verify-release.ts check, the check
# scripts/update.sh and scripts/update.ps1 run). Then it
# tampers with the manifest, checks against another key, another tag and another
# commit, and requires each to be refused. Exit 0 only when the genuine manifest
# passes and every tampered one is refused. The same for the pages a git install
# takes: a small build packed the way the archives job packs one
# (scripts/pack-web-build.sh), its web-build.txt written and signed the way the sign
# job does, and checked the way a git install does (scripts/fetch-web-build.ts check).
#
# The release workflow's gate runs this before a release is tagged, and
# scripts/release-signing-workflow.test.ts runs it on every pull request. It holds
# no secret and touches no real key.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
chmod 700 "$work"

fail() {
  echo "::error title=Release signing dry run::$*" >&2
  exit 1
}

openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out "$work/key.pem" 2>/dev/null || fail "could not make a throwaway key"
openssl pkey -in "$work/key.pem" -pubout -out "$work/pub.pem" 2>/dev/null || fail "could not take the throwaway key's public half"
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out "$work/other.pem" 2>/dev/null || fail "could not make a second throwaway key"
openssl pkey -in "$work/other.pem" -pubout -out "$work/other.pub.pem" 2>/dev/null || fail "could not take the second key's public half"

version=1.2.3-beta.4
commit=0123456789abcdef0123456789abcdef01234567
"$here/release-manifest.sh" write "$version" "$commit" >"$work/release-commit.txt"
mkdir -p "$work/build/renderer" "$work/build/servicecue"
printf 'display\n' >"$work/build/renderer/index.html"
printf 'app\n' >"$work/build/renderer/app.html"
printf '{}\n' >"$work/build/servicecue/deploy.json"
"$here/pack-web-build.sh" "$work/build" "$work/pages" >/dev/null || fail "the pages could not be packed"
"$here/release-manifest.sh" web-build "$version" "$commit" "$work/pages/web-build.tar.gz" >"$work/web-build.txt"
# The signer checks the secret against the public key it finds where a checkout has
# it, scripts/kiosk/release-signing.pub.pem beside scripts/sign-release-assets.sh,
# and nothing in the environment points it elsewhere. So it runs from a copy in a
# tree laid out that way, with the throwaway key's public half in that place, and
# from that tree, so a signer that reads the path from the working directory finds
# the same file.
mkdir -p "$work/tree/scripts/kiosk"
cp "$here/sign-release-assets.sh" "$work/tree/scripts/sign-release-assets.sh"
cp "$work/pub.pem" "$work/tree/scripts/kiosk/release-signing.pub.pem"
(cd "$work/tree" && env -u SIGN_TEST_PUBLIC_KEY RELEASE_SIGNING_KEY="$(cat "$work/key.pem")" \
  bash scripts/sign-release-assets.sh "$work/sig" "$work/release-commit.txt" "$work/web-build.txt" >/dev/null) ||
  fail "sign-release-assets.sh could not sign the manifest and web-build.txt"

check() { # manifest key tag commit
  node --no-warnings "$here/verify-release.ts" check "$1" "$work/sig/release-commit.txt.sig" "$2" "$3" "$4"
}
check_pages() { # web-build.txt key tag commit archive
  node --no-warnings "$here/fetch-web-build.ts" check "$1" "$work/sig/web-build.txt.sig" "$2" "$3" "$4" "$5"
}

said="$(check "$work/release-commit.txt" "$work/pub.pem" "v$version" "$commit")" ||
  fail "the genuine manifest was refused: $said"
echo "accepted: $said"

said="$(check_pages "$work/web-build.txt" "$work/pub.pem" "v$version" "$commit" "$work/pages/web-build.tar.gz")" ||
  fail "the genuine pages were refused: $said"
echo "accepted: $said"

checker=check
refused() { # label, then what $checker takes
  local label="$1"
  shift
  local rc=0
  said="$("$checker" "$@")" || rc=$?
  [ "$rc" -ne 0 ] || fail "$label was accepted: $said"
  # A refusal is exit 1 with its reason; anything else is the check failing to run.
  [ "$rc" -eq 1 ] && [ -n "$said" ] || fail "the check of $label exited $rc without deciding"
  echo "refused, $label: $said"
}

sed 's/0123/0124/' "$work/release-commit.txt" >"$work/tampered.txt"
refused "a manifest changed after signing" "$work/tampered.txt" "$work/pub.pem" "v$version" "0124456789abcdef0123456789abcdef01234567"
printf 'v%s %s\n\n' "$version" "$commit" >"$work/longer.txt"
refused "a manifest with a line added after signing" "$work/longer.txt" "$work/pub.pem" "v$version" "$commit"
refused "a signature checked against another key" "$work/release-commit.txt" "$work/other.pub.pem" "v$version" "$commit"
refused "a manifest for another tag" "$work/release-commit.txt" "$work/pub.pem" "v1.2.3-beta.5" "$commit"
refused "a manifest for another commit" "$work/release-commit.txt" "$work/pub.pem" "v$version" "fedcba9876543210fedcba9876543210fedcba98"

checker=check_pages
archive="$work/pages/web-build.tar.gz"
printf 'another build\n' >"$work/build/renderer/index.html"
"$here/pack-web-build.sh" "$work/build" "$work/pages-other" >/dev/null || fail "the second pages could not be packed"
other="$work/pages-other/web-build.tar.gz"
"$here/release-manifest.sh" web-build "$version" "$commit" "$other" >"$work/web-build-other.txt"
refused "pages other than the ones signed" "$work/web-build.txt" "$work/pub.pem" "v$version" "$commit" "$other"
refused "a web-build.txt changed after signing to name them" "$work/web-build-other.txt" "$work/pub.pem" "v$version" "$commit" "$other"
refused "pages checked against another key" "$work/web-build.txt" "$work/other.pub.pem" "v$version" "$commit" "$archive"
refused "another tag's pages" "$work/web-build.txt" "$work/pub.pem" "v1.2.3-beta.5" "$commit" "$archive"
refused "another commit's pages" "$work/web-build.txt" "$work/pub.pem" "v$version" "fedcba9876543210fedcba9876543210fedcba98" "$archive"
echo "release signing dry run: the signed manifest and pages verify, and every tampered one is refused"
