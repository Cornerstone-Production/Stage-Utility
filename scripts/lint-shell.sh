#!/usr/bin/env bash
# ShellCheck over every shell script in the repo.
#
#   scripts/lint-shell.sh           lint
#   scripts/lint-shell.sh --list    print the scripts it would lint, sorted, one per line
#                                   (scripts/lint-shell.test.ts holds that list exactly)
#
# CI (.github/workflows/shellcheck.yml) calls this rather than carrying its own
# file list, so the check you run here is the check that runs there.
#
# A script is every tracked `*.sh`, plus any tracked file with no extension whose
# first line is a shell shebang (scripts/stage-upgrade). ShellCheck reads the
# dialect from each script's own shebang, so the POSIX installers are checked as
# `sh` and the bash scripts as `bash` with no flag from here. A script run through
# `curl | sh` must therefore carry a `#!/bin/sh` shebang: with a bash one it would
# be checked as bash and run as dash.
#
# A suppression has to name the check it silences, with the reason after it. A
# disable that names no SCxxxx code (`all`, a range, a bare `=`) fails here before
# ShellCheck gets a say, and so does a .shellcheckrc, which would switch a check off
# for every script at once.
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"

files=()
while IFS= read -r f; do
  [[ -f $f && ! -L $f ]] || continue
  case "${f##*/}" in
    *.sh) files+=("$f") ;;
    *.*) ;;
    *)
      # CR too: a CRLF shebang ends in \r, and would drop the script from the lint.
      first=$(head -n 1 "$f" | LC_ALL=C tr -d '\0\r' || true)
      [[ $first =~ ^#!.*[/\ ](ba|da|k)?sh([\ ]|$) ]] && files+=("$f")
      ;;
  esac
done < <(git ls-files)

# A discovery that finds nothing would pass every run, which is the one result a
# linter must never give for the wrong reason.
if [[ ${#files[@]} -eq 0 ]]; then
  echo "no shell scripts found: refusing to report a vacuous pass" >&2
  exit 1
fi
if [[ ${1:-} == --list ]]; then
  printf '%s\n' "${files[@]}" | LC_ALL=C sort
  exit 0
fi

command -v shellcheck >/dev/null || {
  echo "shellcheck is not installed (brew install shellcheck, or apt install shellcheck)" >&2
  exit 127
}
echo "shellcheck $(shellcheck --version | sed -n 's/^version: //p') over ${#files[@]} scripts"

status=0

# Only a code-named disable passes, and every `disable=` on a directive is held to it:
# `disable=SC2034 disable=all` would otherwise pass on its first word. A directive runs
# to the next `#`, where the reason starts. `|| true`: grep exits 1 when nothing matches.
while IFS=: read -r where line directive; do
  read -ra words <<<"$directive"
  for word in "${words[@]}"; do
    [[ $word == disable=* && ! $word =~ ^disable=SC[0-9]{4}(,SC[0-9]{4})*$ ]] || continue
    [[ $status -eq 0 ]] && echo "A shellcheck disable must name the check it silences (disable=SCxxxx):" >&2
    echo "$where:$line: $word" >&2
    status=1
  done
done < <(grep -HnoE '#[[:space:]]*shellcheck[[:space:]][^#]*' "${files[@]}" || true)

# Not `git ls-files | grep -q`: under pipefail grep's early exit can kill git with
# SIGPIPE and the pipeline then reads as "not found".
if [[ -n $(git ls-files -- .shellcheckrc '*/.shellcheckrc') ]]; then
  echo "A .shellcheckrc is not allowed: suppress at the line, naming the check." >&2
  status=1
fi

shellcheck "${files[@]}" || status=1

# On a runner, also say it where the reviewer is looking: an annotation on the
# line in the PR diff, not only a log to open.
if [[ $status -ne 0 && -n ${GITHUB_ACTIONS:-} ]] && command -v jq >/dev/null; then
  shellcheck -f json1 "${files[@]}" \
    | jq -r '.comments[] | "::\(if .level == "error" then "error" elif .level == "warning" then "warning" else "notice" end) file=\(.file),line=\(.line),col=\(.column),title=ShellCheck SC\(.code)::\(.message)"' \
    || true
fi

exit "$status"
