# Contributing

## Commit convention

Stage Utility uses [Conventional Commits](https://www.conventionalcommits.org/).
CI checks every subject and the release tooling reads the types, so the convention
decides the version number.

`node scripts/check-commit-subjects.ts [base]` runs the same check locally over
the commits since `base` (default `origin/beta`), naming each subject that does
not conform.

### Format

```
type(scope): subject
```

- **type** — required, from the table below.
- **scope** — optional, lower-case, the area touched, written from `a-z`, `0-9`,
  `.`, `+`, `/` and `-`: no spaces and no commas. Two areas can be joined with
  `+` (`feat(history+servicecue):`). Scopes in use:
  `design`, `patch`, `history`, `servicecue`, `attendance`, `integrations`, `sse`,
  `recorders`, `layout`, `layout-editor`, `advanced`, `server`, `pco`, `updater`,
  `types`, `rosstalk`.
- **scope, when it names the machinery** — `release`, `ci`, `dx` and `test` name
  this project's own tooling. A `feat`, `add`, `fix`, `perf` or `polish` under one of them
  is typed honestly and still invisible to every operator, so it appears in no
  release notes and mints no release. The list is
  `main/services/internal-scopes.json`, read by the notes generator, the update
  dialog and the workflow alike. A breaking `!` is shown and counted whatever its
  scope or type.
- **subject** — imperative mood, no trailing period. Say what the change does, not
  what you did: "add rack color to the header", not "added rack color".

Body is free-form and encouraged for anything non-obvious — this repo's habit of
explaining *why* in the body is worth keeping.

### Types and what they release

| Type | Meaning | Version bump |
|---|---|---|
| `feat` | A new capability a user can see, of the kind a release is named for | **minor** |
| `add` | A small new capability that does not change what the release is about | **patch** |
| `fix` | A bug fix | **patch** |
| `perf` | Faster or lighter with no behavior change | **patch** |
| `polish` | A visible refinement with no new capability: spacing, layout, wording | **patch** |
| `refactor` | Restructuring with no behavior change | none |
| `docs` | Documentation only | none |
| `test` | Tests only | none |
| `build` | Build system, dependencies | none |
| `ci` | CI configuration | none |
| `chore` | Anything else with no user impact | none |
| `revert` | Reverts a previous commit; takes no `!` | none |

The table is the whole list: `style:` and any other type fails the check. The
types and what each releases are `main/services/commit-types.json`.
`git revert`'s own `Revert "<original subject>"` form is accepted as written.

### Breaking changes

Append `!` after the type/scope of any type but `revert`, **and** explain the break
in the body:

```
feat(types)!: rename Slot.channel to Slot.channelId

Any saved slots.json from before this release will not load; the migration in
slots-store.ts rewrites them on first read.
```

A `!` bumps the **major** version, and so does a Conventional Commits footer: a body
line that starts `BREAKING CHANGE:` or `BREAKING-CHANGE:`. The phrase elsewhere in a
body is prose and counts for nothing. Nothing in this repo has used one yet, which is
worth keeping true — most "breaking" changes here can be handled with a migration
in the store instead, the way the data-dir rename was.

### Why the level matters

The release flow reads these to decide the version, so the type is not cosmetic. A
`feat` shipped as `fix` produces a version number that lies about what changed. When
in doubt: could a user tell? Then it is `feat`, `add`, `fix`, `perf` or `polish`. Could only
a developer tell? Then it is `refactor`, `docs`, `test`, `build`, `ci` or `chore`.

The minor number is for capabilities. A change that makes something that already
exists look or behave better, and lets nobody do anything they could not before, is
`polish`, not `feat`; one that repairs something broken is `fix`. `polish` is a patch
like `fix` and `perf`, and it is listed under **Improved** in the release notes,
beside `perf`. A release whose only releasable commits are `polish`, `fix` and `perf`
is X.Y.Z+1; any `feat` among them makes it a minor.

A new capability is `feat` when it is something the release is about, the line a
reader would put in its title, and `add` when it is a small one beside the release's
real work: a button that generates a token the operator used to paste. `add` is
listed under **New** like `feat`, releases as a patch, and is never Beta-only.

### Merge commits

Merge commits (`Merge pull request #NNN from …`) are exempt — GitHub generates them
and they carry no release meaning. The release tooling ignores them and reads the
individual commits instead. This repo merges rather than squashes, so **the commits
you write are the ones that count** — the PR title is not what gets released from.

### Trailers

Commits and pull requests carry no tool or session attribution, and no emoji. The
one trailer the tooling reads is `Beta-only: true`, below.

#### `Beta-only: true`

Put this on a `fix:`, `perf:` or `polish:` commit whose bug, or unrefined state,
**never reached a stable release** — a regression introduced and repaired, or a
feature built and refined, inside the same release cycle.

```
fix(integrations): the Setup guide links to this build's branch

Beta-only: true
```

The release-notes generator drops such a commit from a stable release's
**Fixed** list (**Improved**, for `perf` and `polish`), and counts it into a line
at the end of that section — "N further fixes … were never in a released version",
or "N further improvements …" under **Improved** — so the omission is stated rather
than silent. A prerelease keeps it: somebody on the beta track has been running the
broken version, and for them the fix is the news.

The generator already suppresses a fix whose whole **scope** is new this release.
That rule cannot see a new feature built under an existing scope — in 1.13.0,
thirteen scopes carried both a `feat` and 42 fixes, and `integrations` is years
old even though the setup-guide link it fixes shipped in the same release. Only
the author knows whether the bug ever shipped, so only the author can say.

Rule of thumb: if somebody upgrading from the last stable release could not have
hit the bug, mark it.

CI runs a heuristic check (`scripts/check-beta-only.ts`) that warns, but never
fails the build, on a `fix:`, `perf:` or `polish:` commit that touches a file also
touched by a `feat:` or `add:` commit from this release cycle. It is a reminder, not a
judge: sharing a file does not mean sharing a bug, and a fix to a new feature in a
file no `feat:` commit happened to touch is invisible to it — the trailer remains
the author's call.

#### Correcting a trailer after the commit is on `beta`

A trailer that was missed, or added to a commit that did not need one, can only
be repaired in the commit until the commit reaches `beta`. `beta` is never
force-pushed, so from then on the body is fixed and the notes generator is the
only place left to say otherwise.

`docs/release-notes/overrides/<version>.json` is that place — a JSON array read
only when generating the notes for that exact version:

```json
[
  {
    "commit": "c9d5c299",
    "betaOnly": true,
    "reason": "The body says all five findings are in code from this branch, and the trailer was never added."
  }
]
```

| Field | |
|---|---|
| `commit` | a commit SHA, seven characters or more. Not a branch or a tag: a name that can move would apply the correction to whatever it points at on the day the release is cut |
| `betaOnly` | the decision the commit **should** have carried. `true` holds the fix back; `false` shows it, overriding both a wrong trailer and the new-scope heuristic |
| `reason` | required. An override with no reason is the same silent decision moved to a different file |

The reason is printed to the release log when the override is applied, so the
run says what it changed and why.

Everything here is a hard failure rather than a fallback: unreadable or
unparseable JSON, a missing field, a commit that does not resolve, one commit
listed twice, a `betaOnly` entry naming a commit that is not a non-breaking
`fix:`/`perf:`/`polish:` in the release's range, an `omit` or `as` naming a commit
not in it, and an `as` that would raise the level or names a breaking commit —
an override that matches nothing is a correction that would never be applied, which
reads as handled and is not.

A prerelease reads no override file. It keeps every fix regardless, because
somebody on the beta track has been running the broken version.

#### Leaving a commit out of a release's notes

A feature can be built on `beta` and then held out of the release it was heading
for: a `revert:` lands in the same release and the change is not in it. The
original commits are still in the history, and a `feat` cannot be held back as
beta-only, so the notes would announce something the release does not have. An
override entry with `"omit": true` in place of `"betaOnly"` leaves the commit out
of every section and counts it nowhere, since nothing was held back:

```json
{ "commit": "22bf4ddf", "omit": true, "reason": "Held out of this release and shipped in its own; a revert in it takes the change out again." }
```

It takes any visible commit, `feat` included, and it is a hard failure when the
commit is not one in the release's range, as above. An entry has `betaOnly` or
`omit`, never both. A prerelease reads no file, so a beta still lists the commit.

#### Counting a commit as another type

A commit whose type claims more than it is, most often a `feat` too small to name
a release after, takes `"as"` in place of `"betaOnly"`, and is counted as that type
by the notes and the release level both:

```json
{ "commit": "7d42707e", "as": "add", "reason": "Too small a feature to make this release a minor." }
```

`as` can only lower the level a commit releases at; one that would raise it fails
the release. The level is computed before the version exists, so the release level
reads the `as` entries of every override file and applies those whose commit is in
its range. An entry has one of `betaOnly`, `omit` and `as`.

## Releases

Automated from the commit types above, by `.github/workflows/release.yml`. Your
commit type is what picks the version, so it is worth getting right.

| Branch | Released | Produces |
|---|---|---|
| `beta` | at the top of the hour after a merge, when anything is new since the last tag | a prerelease `X.Y.Z-beta.N`, tagged, published as a GitHub prerelease |
| `main` | on every push | the release `X.Y.Z`, tagged, published as the latest GitHub release |

A release containing only `docs`/`chore`/`refactor`/`test`/`ci`/`build`/`revert`, or only
`feat`/`add`/`fix`/`perf`/`polish` commits scoped to the tooling (`release`, `ci`, `dx`,
`test`), produces **no release at all**, so documentation churn and
release-machinery fixes do not mint versions. The rule is
`scripts/release-level.sh`. Otherwise the level is the highest severity among
every commit since the last stable release — one `feat` among twenty `docs` makes
it a minor.

How that turns into a number, and how a running server gets the result, is in
[Releases and distribution](ops/distribution.md).

`package.json` is bumped and committed forward, then tagged. **Nothing is ever
force-pushed** — deployments track `beta` and a rewrite breaks their in-app updater.
Releases are immutable on GitHub, so each published release is locked to the commit
its tag was at, and the workflow refuses to publish a tag that moved between
tagging and publishing ([A tag that moved is not
published](ops/distribution.md#a-tag-that-moved-is-not-published)).
The workflow runs lint, type-check, tests and build over the merged tree, on every
push to `main` and on `beta`'s head at the top of the hour after a merge, releasable
or not, and only then tags, so a red build cannot become a release. It is the one gate a push gets: the CI workflow runs on
pull requests only, and the release PR from `beta` to `main` is skipped there
because its head is a `beta` commit the release run verifies and marks with a
`build` status at the top of the hour after its merge. On `main` the gate is not run again when beta's release
run passed it on the same tree, apart from the version its release bump changed in
`package.json` and `package-lock.json` (`scripts/verified-tree.ts`); any other
difference, or any doubt, and it runs.

What a release carries is in
[What a release contains](ops/distribution.md#what-a-release-contains). A file every
release must have is listed in `scripts/release-assets.ts`, which stops a release short of
one; [the built pages](ops/distribution.md#the-built-pages) a git install takes instead of
building are among them.

To force a major, mark the commit breaking — `feat(types)!: …` plus an explanation in
the body.

### Release rhythm

Beta prereleases ship on the hour: a merge to `beta` starts a wait, a later merge
restarts it for the same hour, and at the top of the hour one run releases every merge
since the last tag as one prerelease when any is releasable
([Beta on the hour](ops/distribution.md#beta-on-the-hour); `gh workflow run
release.yml --ref beta` releases it now). Stable releases are promoted on a cadence instead: the release PR
from `beta` to `main` stays open and accumulates, and is merged about every two
weeks, or sooner for a fix that cannot wait. The release it produces is the level of
everything since the last stable tag.

## Branching

`main` ← `beta` ← feature branches.

- Feature work branches off `beta`, never off `main`.
- **Never force-push `beta` or `main`.** Deployments track `beta` and a rewrite
  breaks their in-app updater.
- **PRs are merged by the maintainer, and only by the maintainer.** An agent
  never runs `gh pr merge` — verbal approval in conversation is not
  authorisation. Get CI green, report the PR ready, and stop. (This replaces an
  earlier "explicit per-PR approval" wording, under which an agent once merged
  two PRs on a casual "you can merge them".)
- **Nothing is pushed directly to `beta` or `main`.** Every change — including a
  one-line fix — goes through a pull request off `beta`. Release automation is the
  exception: it commits the version bump and tag to those branches by design. A
  ruleset can enforce this, admitting only the maintainer and the release app (see
  [The release app](ops/distribution.md#the-release-app)).

## Running it locally

```bash
npm run server   # the Node server, port 8788
npm run dev      # the UI on 3000, proxying /api to that server
```

Both halves read `STAGE_UTILITY_PORT`, so they move together:

```bash
STAGE_UTILITY_PORT=8799 npm run server
STAGE_UTILITY_PORT=8799 npm run dev
```

Set it on one and not the other and the UI talks to whatever is on 8788 —
which, on a machine that already runs a Stage Utility, is somebody's live
instance. The dev server prints its target on start; read it before you edit
anything.

Point a test server at an empty data dir:

```bash
STAGE_UTILITY_DATA="$(mktemp -d)" STAGE_UTILITY_PORT=8799 npm run server
```

Never a copy of a real install's data dir. Its config holds live device
addresses and credentials, and the test server will connect to all of them.

## Before you open a PR

```bash
npm run lint && npm run type-check && npm test && npm run build
```

Every PR body carries a `Net:` line: production lines added and removed, then test
lines. A fix, chore, refactor or polish aims for a negative production number, and
says in a few words why when it cannot (see "Fix the code, not around it" in
CLAUDE.md):

```bash
git diff --numstat origin/beta...HEAD -- main renderer publish scripts ':(exclude)*.test.*' ':(exclude)**/test/**' | awk '{a+=$1; d+=$2} END {printf "production +%d -%d\n", a, d}'
git diff --numstat origin/beta...HEAD -- '*.test.*' '**/test/**' | awk '{a+=$1; d+=$2} END {printf "tests +%d -%d\n", a, d}'
```

`npm run type-check` compiles the whole app, then `main/` on its own
(`main/tsconfig.json`), then the tooling scripts. The second pass is why a server
file must import every type it names: the renderer declares `View`, `Output`, `Slot`
and about a hundred more as globals, and the whole-app pass lets a server file use
one it never imported. `main/` may not import `renderer/`; shared code lives under
`main/` and the renderer imports it as `@main/...`. A test that must drive renderer
code against the server is named in that config's `exclude`, which
`main/main-program.test.ts` holds to an exact list.

CI runs the same four, plus `npm audit --audit-level=high`. Lint is clean; a new
warning is yours to fix. Two cheap checks run on every pull request and are worth
running first: `node scripts/check-public-hygiene.ts` (see
[Public hygiene](#public-hygiene)) and `node scripts/check-commit-subjects.ts`.

A test never resolves the machine's own data directory: under the test runner,
`getUserDataPath` (`main/services/app-paths.ts`) throws, and fails the file's process,
when `STAGE_UTILITY_DATA` is unset. Call `tempDataDir()`
(`main/services/fixtures/temp-data-dir.ts`) at the top of any test that reaches code
reading it.

`npm test` runs three test files at once (`--test-concurrency=3` in
`scripts/run-tests.ts`), so two runs side by side still leave cores free; a later
`--test-concurrency` passed after `--` wins. With no arguments it starts the longest files
first (`LONGEST` in `scripts/run-in-order.ts`) and the rest by name; a file not on that
list still runs. Each test file's process loads tsx
through `scripts/tsx-cached.mjs`, which keeps tsx's compiled output in the checkout's
`node_modules/.cache/tsx` rather than the machine-wide temporary directory. tsx keys an
entry on the file's absolute path and its source, so a checkout shares nothing with
another, and an edited file is compiled afresh rather than run stale. A cache holding
one checkout's files keeps the expiry pass tsx makes on each miss cheap. A test's own
temporary files still go to the system temporary directory. Delete the folder to start
cold.

A test file whose process passes 3 GB is stopped, and the run fails naming it
(`scripts/test-memory.ts`). `STAGE_UTILITY_TEST_MEMORY_MB` sets another limit.

CI runs them side by side rather than one after another: lint, type-check, build
and the audit in one job, the test suite split across four more with
`npm test -- --test-shard=N/4`, and the public ServiceCue Worker package
(`publish/servicecue/`, which has its own dependencies) in one of its own: install,
type-check, audit, and a test that runs the Worker in workerd. A PR shows each, plus
one `build` check that passes only when every job the change needs did: a job passes
it when it succeeded, or when it was skipped because the change did not need it, and
any job that failed or was cancelled fails it. The release workflow
verifies a push with the same split, minus the audits and the action-pin check. Of
the Worker package's job it runs the bundle-against-wrangler test (a dry run, with no
account). The update-script tests run in its test shards with
`UPDATE_REQUIRE_PWSH=1`, so a runner without pwsh fails the gate rather than skipping
their PowerShell rows. The package's own type-check and workerd test stay in CI. Its first job also runs the display-bundle
check on the build. `scripts/release-gate-workflow.test.ts` holds the two workflows to
one list: every command CI runs is run by the gate too, or named there with the reason
it is not. Coverage is not part of the PR gate: `coverage.yml` reports it
for `beta` weekly, and on demand from the Actions tab once the workflow is on `main`.

When a change touches `publish/servicecue/`, run that job's three commands too. The
root `npm run type-check` and `npm test` cannot see the files that import
`cloudflare:workers`, so a type error in the Durable Object passes them:

```bash
npm --prefix publish/servicecue ci
npm --prefix publish/servicecue run typecheck && npm --prefix publish/servicecue test
```

Not every check runs on every pull request. The secret scan, the commit
convention check and the public-hygiene check (below) run on all of them,
docs-only included. The script and workflow checks (below) run only when the files
they read change. CodeQL (`codeql.yml`, the extended query suite; see
[CodeQL](#codeql)) runs on pull requests to `beta` or `main`, on pushes to them,
weekly, and by hand. JavaScript/TypeScript is analysed every time; the other
languages only when a change touches what they analyse: Swift for what the
helper's Swift build compiles (`helper/macos/Package.swift`, `Sources/` and `Vendor/`)
or the Xcode selection (`.github/actions/select-xcode`), C/C++ for any of
`helper/macos/` or the Xcode selection, Ruby for a
`.rb` file, and the workflows for `.github/`. A change to either CodeQL workflow,
or to the configuration they share, runs all of them, and so does every push to
`main`, the weekly run and a manual one. A change under `.github/codeql/` also runs
the model tests. A language that does not run shows as skipped, and on a pull
request uploads an empty result under its own category, so the `CodeQL` check still
finds every configuration the base branch has instead of reporting "configurations
not found". A change is the pull request's files, except on the release
pull request (`beta` into `main`), which always holds the helper: there a push is
judged by the files that push changed, so a merge into `beta` that leaves the helper
alone queues no macOS job. Its CodeQL runs are therefore never cancelled by a newer
push, since each covers only its own; a run that fails or never gets a runner is
re-run by hand. A Swift or C/C++ analysis cancelled before a macOS runner took it has
no steps and no log, so a `runner-check` job names it and says to rerun (ignore it
when a newer push replaced the run). A pull request from a fork whose branch is named `beta`,
and an opened or reopened release pull request, are judged by all their files. Any
listing that cannot be read, comes back empty or may be cut off runs everything.
`.github/actions/changed-files` does the listing for this, the helper's build and the CI workflow's `scope` job (below).
What the scanner flags, and what is dismissed, is in
[Code scanning](reference/code-scanning.md). No check is a required status check on
`beta` or `main`: the release workflow pushes its version bump to both directly,
which a required check would refuse, so a merge is gated by review of a green PR.
Which of the CI workflow's jobs a pull request needs is decided by one script,
`scripts/ci-scope.ts`, in a `scope` job on the files `.github/actions/changed-files`
lists. A PR that touches only documentation (Markdown, anywhere; an image or any other
file under `docs/` is not) runs none of them, and `build` passes. Documentation the test suite reads is
not documentation for this: the release notes and their overrides, the integration
pages, `docs/contributing.md` and `docs/reference/widgets.md` (`TEST_INPUTS` in the
script). A PR that touches only test files (`*.test.ts`, `.tsx`) and
documentation skips the app build, and runs lint, type-check, the audit, every test
shard and the Worker's job. A PR that touches only `publish/servicecue/` and
documentation runs the Worker's job alone, which then also lints the package, runs the
root type-check, builds the public page's bundle, and runs the root tests that read or
import the Worker
(`WORKER_TESTS`, plus the Worker's own tests under `src/`). `npm test` keeps both lists
true: it watches the files each test file's process reads or imports through Node's
`fs` (not a directory listing, a `git` query or a process started without the
test's flags) and fails,
naming the test and the file, when a test reads documentation the script would skip
it for, or a root test outside `WORKER_TESTS` reads the Worker. It also fails, naming the test, when a
test dials `planningcenteronline.com`: answer the transport with `stubPcoRequest`
(`main/services/fixtures/pco-request.ts`) instead. Anything else (tests
and the Worker together, support code a test imports, a listing that cannot be read,
comes back empty or may be cut off, a manual run) runs everything. The secret scan,
commit-lint and public-hygiene workflows are separate and run on every PR, whatever
the scope. Dependency
review runs only when `package.json` or the lockfile changes; the updater
survival matrix runs only for the updater, the installers and its own scripts,
and its macOS job only on a push to `beta`, the release pull request and a manual
run, since macOS runners are scarce (a survival job cancelled before any runner
took it is named by a `runner-check` job, so the answer is a rerun; CodeQL's
macOS analyses use the same check, `.github/actions/runner-check`);
and the Mac output helper's Swift build and tests (`helper-macos.yml`, on a
macOS runner) run only when `helper/`, the macOS kiosk installer script its tests
read, or the Xcode selection (`.github/actions/select-xcode`) that the release
workflow's helper build shares, changes. A gate job on Ubuntu decides that, and the
build shows as skipped when it says no. On the release pull request the gate looks
at the files of the latest push, as CodeQL does (above).
A push to `main`, and `beta`'s head at the top of the hour after a merge, runs the gate
once, in the release workflow, before it tags, and writes the result to the commit
as a `build` status, red or green. The
release PR from `beta` to `main` therefore shows no CI job of its own: its
`build` is that status on the `beta` head.

Chain them with `&&`, not `;`. With `;` a failure scrolls past and the commit
lands anyway — that is how a type error once reached `beta`.

While working, run `npm run test:affected` in place of the full suite. It runs only
the test files that import a file your branch changed, directly or through any chain
of imports (against `origin/beta`, plus uncommitted and untracked files; `--base <ref>` picks another base,
`--list` prints the selection and runs nothing, and file paths after it stand in for
the changes). It runs the whole suite, saying why on one line, when it cannot be sure:
a changed `package.json`, lockfile or tsconfig, the test runner or what it loads, a
deleted file, or a non-documentation file nothing imports. It follows imports only, so a
test that reads or spawns a file at run time is missed: the full `npm test` stays the
gate before a pull request, and is what CI runs.

Wrap the run in `~/.local/bin/su-heavy` when it is more than a handful of files, and
always when it falls back to the full suite; a run of one file or a few you name goes
straight to `node scripts/run-tests.ts <files>`. `--list` first tells you which it is.

Green is not finished. Two more questions, answered in the PR body:

- **Do the docs still describe this correctly?** A new integration, layout
  object, route, setting or changed default lands in the same commit as its
  entry in `docs/`. A capability documented nowhere gets used by nobody.
- **Does it log anything?** If it can fail, retry, reconnect or silently skip
  work, it says so on a tagged line the `/log` page surfaces. Log the decisions
  and the failures, not every success.

"No docs needed" and "nothing worth logging" are fine answers — say which, so
it reads as a decision rather than an omission.

### Script and workflow checks

Four checks cover the code that is not TypeScript. The installers run as root or
elevated on display machines, and the release workflow holds write access to the
repository.

| Check | Looks at | Runs when | Locally |
|---|---|---|---|
| ShellCheck | every tracked `*.sh`, and extensionless scripts with a shell shebang (`scripts/stage-upgrade`) | a shell script changes | `brew install shellcheck`, then `scripts/lint-shell.sh` |
| PSScriptAnalyzer | `scripts/kiosk/install-windows.ps1`, `kiosk-windows.ps1`, `kiosk-update-windows.ps1` | any `.ps1` changes | `brew install powershell`, `pwsh -c 'Install-Module PSScriptAnalyzer -Scope CurrentUser'`, then `pwsh scripts/lint-powershell.ps1` |
| zizmor | `.github/**`: workflows, composite actions, Dependabot config | anything under `.github` changes | `brew install zizmor` (or `pip install zizmor`), then `GH_TOKEN=$(gh auth token) zizmor .github` |
| Secret scan | the PR's commits and the working tree | every pull request | `gitleaks git . --log-opts="origin/beta..HEAD" --redact` |

The first three also run on every push to `main` and weekly, because a new
release of the tool can flag a file nobody touched. All four fail the job on any
finding.

`scripts/lint-shell.sh` and `scripts/lint-powershell.ps1` hold the file lists and
CI calls them, so a local run is the CI run. PSScriptAnalyzer covers the Windows
kiosk's installer, launcher and updater only. `install.ps1`, `scripts/update.ps1` and
`scripts/survival/run-windows.ps1` are listed as deferred in
`scripts/lint-powershell.ps1` and fail the analyzer today; a `.ps1` in neither
list fails the check, so a new script is linted or deferred on purpose. The
installer stays ASCII (see the header of that script for why).

A script piped to `sh` carries a `#!/bin/sh` shebang, because ShellCheck picks the
dialect from it and a bash shebang would check one shell and run another.

Findings are fixed. Where one is kept on purpose, suppress it where it stands,
naming the check and giving the reason on the same line:

```sh
# shellcheck disable=SC2086 # $_logs is a space-separated list of paths, meant to split
```

```powershell
[Diagnostics.CodeAnalysis.SuppressMessageAttribute('PSAvoidUsingWriteHost', '', Justification = 'why')]
```

`scripts/lint-shell.sh` rejects a `disable=` that names no `SCxxxx` check (every
`disable=` on a directive, not only the first), and a `.shellcheckrc`;
`scripts/lint-powershell.ps1` rejects a suppression with no `Justification`. For zizmor, fix the workflow rather than adding a
`# zizmor: ignore`.

zizmor and the secret scan upload SARIF to code scanning, so their findings show
in the Security tab as well as the job log. ShellCheck and PSScriptAnalyzer have
no SARIF output; theirs are annotations on the PR diff. A fork or Dependabot pull
request cannot write to code scanning and skips the upload; the job still gates on
the scan.

### Tooling scripts

The scripts under `scripts/`, the screenshot kit and the ServiceCue Worker's
`scripts/deploy.ts` and tests are TypeScript run directly by Node 24, which strips
the types: no `tsx`, no build, no install. That is what lets a CI job that never runs
`npm ci` call one, and what lets the update scripts call them on an install that has
not fetched its dependencies yet. A script a test imports is run by `tsx` there, so
both ways of running a file have to work.

Node only erases types, so `tsconfig.tooling.json` makes `npm run type-check` refuse
what it cannot run: no `enum`, `namespace` or constructor parameter property; a
type-only import says `import type`; no path alias. A script run by `tsx` that imports
`main/` is left out of that project and is checked by `tsconfig.json` alone.

`npx tsx scripts/size-report.ts` reports code, comment and blank lines for the tracked source, by area, production and tests apart, with the 20 largest production files; `--json` prints the same as JSON and `--area N` lists one area's files, largest first.

A relative import names its `.ts` file. tsc cannot hold the tooling to that: it
resolves `./x.js` to `x.ts`, which plain Node does not. `scripts/tooling-imports.test.ts`
does, for every file that project includes and every file they import.

`scripts/manifest-changed.mjs` and `scripts/build-inputs.mjs` forward to their `.ts`
files, and stay. An update script is loaded before the pull, and an install updates
from whatever release it is on straight to the newest, so an older install runs an
update script that calls the `.mjs` paths. Renaming any script either update script
calls needs a permanent forwarder at the old path. The update script that calls one is the
one installed before the move, and the script it calls is the new release's, so the
arguments, exit statuses and output of `build-tools.ts`, `manifest-changed.ts` and
`build-inputs.ts` can be added to, never changed. `fetch-web-build.ts take` and `place` are
frozen as they are: a new need gets a new command, and `scripts/fetch-web-build.test.ts`
goes red for a change to either.

A script whose output a caller parses (`verified-tree.ts` writes `$GITHUB_OUTPUT`,
`release-notes.ts` writes the notes) or whose stderr an update script shows runs with
`node --no-warnings`: older Node 24 releases print a type-stripping warning to stderr.

Every `node … scripts/<file>` call, in a workflow, a composite action, any
`package.json` or a shell or PowerShell script, is one line of the sorted list in
`scripts/tooling-invocations.test.ts`, so a new or renamed call is added there. The same
test fails a workflow job that runs TypeScript without an `actions/setup-node` step for
Node 24 or later before it.

### Merge-friendly guards

A test that pins an exact registry (every layout object type, every route,
every config store) should assert a sorted list, one entry per line — never a
bare count like `assert.equal(TYPES.length, 62)`. Two PRs that each add a
different entry touch different lines and merge without a conflict; a bare
count sits on the same line every time, so the second PR to land always
conflicts with the first. A count is also a weaker guard on its own: two
additions and one removal leave the number unchanged and the test still green.

## Codex review

Codex reviews release pull requests only (beta into main, and `next` or a
`release/*` branch into beta), when asked: comment `@codex review` on the pull
request. Automatic reviews are off, so other pull requests get none. Codex posts
a GitHub review with each finding as an inline comment tagged by priority (P0,
P1, ...). It reviews against the `## Code Review Rules` section of
[AGENTS.md](../AGENTS.md).

## CodeQL

Code scanning is a workflow in this repository, not GitHub's default setup, so its
configuration is reviewed like code.

| File | What it is |
|---|---|
| `.github/workflows/codeql.yml` | Decides which languages a change touches, calls one analysis per language, and runs the model tests |
| `.github/workflows/codeql-language.yml` | One language's analysis, or an empty result for a language that was skipped |
| `.github/codeql/codeql-config.yml` | The query suite (`security-extended`) and the paths ignored, read by every language |
| `.github/codeql/extensions/stage-utility-models/` | The model pack: data extensions that teach the JavaScript analysis about this code |
| `.github/codeql/queries/` | A query pack: the one stock query this repository replaces (see Queries) |
| `.github/codeql/tests/` | CodeQL tests for the model pack and for the query pack |

An alert is fixed in the code, not dismissed. [Code scanning decisions](reference/code-scanning.md)
lists the two rules whose alerts are dismissed once each, with the reason.

### Paths ignored

`paths-ignore` lists tests and their support code, the vendored DeckLink SDK
(`helper/macos/Vendor`), the model pack's own test fixtures, the docs screenshot
tool, and the output of builds. For JavaScript/TypeScript an ignored file is not
extracted at all: it raises no alert and no flow runs through it. Swift and C/C++ do
not support path filtering, and CodeQL says so in their logs, so the helper entries
are inert and an alert under them would still be reported.

Ignoring the tests has a cost. They call route handlers directly, and that is the
only path CodeQL has into a handler's `c: RouteCtx` (see Models). With the tests
out of the database, a query parameter or header a future handler logs or writes to
a path has no source, and only request bodies are covered. The alerts on the tree
are the same either way today.

Add a path to the config and to the sorted list in `scripts/codeql-workflow.test.ts`.
That test also fails when a test or a test harness is not covered, when a pattern
covers product code, and when a pattern matches nothing and is not a build's output.

### Swift and C/C++

Both are built by hand on macOS (`build-mode: manual`) on the runner the helper's own
CI uses, so the tracer watches a build CI already proves. The C/C++ leg builds only
the DeckLink shim, not the whole package. C/C++ runs when a change touches
`helper/macos/` or the Xcode selection. Swift runs only for what `swift build`
reads: `Package.swift`, `Package.resolved`, `Sources/` and `Vendor/`, or the Xcode
selection. The helper's tests, fixtures, scripts and Markdown, and the CEF host
(built by CMake) are not in the Swift database.

### Models

The model pack extends `codeql/javascript-all`. The action has no input for a
repository's own model pack, so the JavaScript run passes it to the CLI through
`CODEQL_ACTION_EXTRA_OPTIONS`. It holds two kinds of model, in
`extensions/stage-utility-models/models/`:

- **Sources.** The three body readers in `main/services/routes/context.ts` return
  remote data: every route handler reads its request body through one of them.
- **Barriers for `js/log-injection`.** Functions whose result cannot hold a newline
  or a terminal escape, each with its reason in the model file. `js/log-injection`
  honours a barrier, not a barrier guard, so a predicate such as `isPcoId` cannot be
  modelled for it.

A route handler's `c: RouteCtx` cannot be a source. A data extension can name a
function's parameter only when the function is passed to a library call, and
handlers are called through a loop over an array, which CodeQL does not resolve.
Making `c.url` and `c.req` reachable would mean changing how handlers are dispatched.

A model's type is `file:<path>`, relative to the source root, naming the module the
calling code imports.

### Queries

`js/http-to-file-access` has a `Sanitizer` class meant to be subclassed, but a data
extension cannot add to it and the query reads no `barrierModel`, so the model pack
cannot mark anything safe for it. `.github/codeql/queries/` holds the stock query
unchanged (`HttpToFileAccess.ql`) plus `EncodeRowBarrier.qll`, which subclasses
`Sanitizer` for the result of `encodeRow` in `main/services/csv.ts`. The stock
configuration is reused as it is, so anything CodeQL adds to it applies here too.
`codeql-config.yml` drops the stock query with a `query-filters` entry by path (a filter
by id would drop the copy too), and the JavaScript run adds the copy through `init`'s
`queries` input (`+`, so it adds to the configuration's queries; an empty input is
unset, so the other languages ignore it). The rule id is kept so an alert the copy no
longer reports closes rather than being replaced by a new one.

The barrier asserts CSV structure only; `EncodeRowBarrier.qll` says what that leaves
uncovered. When the CodeQL version moves, compare `HttpToFileAccess.ql` with the stock
query (`Security/CWE-912/HttpToFileAccess.ql` in `codeql/javascript-queries`): a renamed
module or class fails the build of the query and the CodeQL tests with it, and a
changed select or metadata is for the comparison to catch.

To add a model:

1. Add the row to a file under `extensions/stage-utility-models/models/`, with a
   comment saying why the function qualifies. A barrier belongs there only if it
   neutralises every newline and control character.
2. Add the row to the sorted list in `scripts/codeql-workflow.test.ts`. That test
   checks that the file exports the function and that a fixture stands in for it.
3. Add the stand-in under `.github/codeql/tests/models/`, at the same path as the real
   file, and a call to it in `log-barriers.ts` or `route-sources.ts` there.
4. Record the alerts and read the diff of `LogInjection.expected`: a barrier's call
   shows no alert, a source's call shows one.
5. Delete the row and run the test again. It must fail.

```bash
codeql test run .github/codeql/tests --additional-packs=$PWD/.github/codeql/extensions:$PWD/.github/codeql/queries --learn
```

Drop `--learn` to run the tests. CI runs them whenever `.github/codeql/` changes, with
the CLI version the `models` job prints at the start. Record with that version: a
newer CLI can change how the expected output is written.

## Reuse before you write

Most questions a new feature asks, the app already answers somewhere: whether a
service is running, what day it is, how to read a request body, what to name a new
item, how to show a duration. Before writing that code, find the existing helper,
hook, gate or formatter and call it. The table below lists the shared homes. For
anything it does not list, search for the job (its regex, its constant, the noun
it is about) as well as a function name, since a copy rarely shares a name with
its original.

- **Extend, do not fork.** If the shared function is nearly right, change it and
  run its callers' tests. Do not write a near copy beside it.
- **A deliberate difference is a parameter.** Where one caller genuinely needs
  different behaviour, give the shared function a named option for it, with the
  reason beside it: `slugText` takes `fold` because a slug that is stored must
  keep the accent rule it was made with. Never a second copy with one line
  changed.
- **A copy you find is a repeated pattern.** Fix every instance, or remove the
  duplication, as [CLAUDE.md](../CLAUDE.md#fixing-a-repeated-pattern) describes.
- **A helper that replaces a copy goes in the table** in the same commit.

Copies cost correctness, not lines: two implementations of one job give different
answers once a fix lands in one of them. Two "is a service live" readings
disagreed about Planning Center's preservice countdown, and the scheduled
auto-update and the page deploy were held all week.

### Canonical modules

Sorted by module path, one row per module, so two changes that each add a row
merge without a conflict. `scripts/canonical-modules.test.ts` holds each row to the
code: the module exists and exports every name in its Call column.

| Module | Answers | Call |
|---|---|---|
| `main/services/app-timezone.ts` | What day or hour is it? | `zonedDateKey`, `zonedParts`, `startOfZonedDay`, `addDays` (civil days; never `instant ± n * 24h`), `addZonedDays` (the same clock time n civil days on) |
| `main/services/app-version.ts` | What version is running? (`package.json` in a checkout, the `VERSION` file in a packaged install, read once at start-up, since a failed update leaves the new one on disk under the old code; a bundle's `appVersion` stamp is this) | `pkgVersion` |
| `main/services/archive/merge-records.ts` | Which run of one recording is the same run in another; two recordings' runs merged with both sides' item time corrections (History's merge and an import's); would the edit route take this correction: does it leave its run a span, inside the record's window, and which of a record's corrections pass both (the last step before a merge writes them)? | `pairRuns`, `mergeRunsKeepingCorrections`, `correctionFits`, `correctionInWindow`, `correctionsTheRecordTakes` |
| `main/services/automation-param-validation.ts` | Is a rule, condition or action filled in well enough to run? And comma-separated text as a list (a multi-enum param, the ids of `?screens=a,b`) | `ruleIssues`, `validateParams`, `choiceList` |
| `main/services/broadcaster.ts` | Is anyone watching this SSE channel? | `channelHasSubscribers` |
| `main/services/bytes-format.ts` | A byte count | `formatBytes` |
| `main/services/cached-read.ts` | One read shared while it is out and kept for a while, that an invalidate stops any read already out from filling | `CachedRead` |
| `main/services/canonical-json.ts` | Do two records say the same thing? | `canonicalJson`, `sameJson` |
| `main/services/capped-download.ts` | Downloading under a size cap and a stall timeout; a GET to a device on the LAN, under a cap and one deadline for the whole answer | `readCapped`, `streamToPart`, `downloadWatchdog`, `httpGetText` |
| `main/services/commit-subject.ts` | Reading a commit subject | `parseSubject`, `isShownInNotes` |
| `main/services/companion-export.ts` | Which style layers a Companion key draws | `enabledLayers` |
| `main/services/cue-name.ts` | A cue name from typed words | `deriveCueName` |
| `main/services/data-store.ts` | Persisting a store; keeping a stored list's entries no reader can use in the file, named once (a list store's, or lists in an object store's fields); the copies of a store's file set aside as corrupt | `DataStore`, `keepUnreadableEntries`, `keepUnreadableEntriesIn`, `setAsideCopies` |
| `main/services/duration-format.ts` | Seconds as `h:mm:ss` | `formatHms`, `formatSignedHms` |
| `main/services/errors.ts` | An error as text | `errorMessage` |
| `main/services/exit-bound.ts` | How long does this server take to exit, and how long does anything waiting for it wait before ending it? | `EXIT_BOUND_MS`, `EXIT_WAIT_SEC`, `RESTART_BOUND_MS` |
| `main/services/export-filename.ts` | A download's file name header | `attachmentDisposition` |
| `main/services/field-rules.ts` | Is this field off the wire one the server takes? (a route lets the refusal throw; a restore check runs it inside `checked`) | `oneLine`, `optionalOneLine`, `oneOf`, `isPcoId`, `isWireId`, `isWireKey` (an id used as a property name), `canonicalInstant` (an ISO date and time as toISOString spells it, one with no zone read in the app time zone, or null) |
| `main/services/file-exists.ts` | Is there a file at this path? | `fileExists` |
| `main/services/first-free.ts` | A name or id not already taken; the name something from an imported file lands under ("<name> (imported)" when taken, within a length) | `firstFree`, `firstFreeNumbered`, `freeName` |
| `main/services/fixtures/ast-scan.ts` | What does this source do, parsed rather than grepped? (for a test that lists calls or comparisons; through the type checker, the string each call to a function passes whatever name reaches it, each subclass hands a base constructor, with every other reference listed, and every reference to a function or method, wherever it is called from) | `scanSource`, `SourceProgram`, `sourceFiles` |
| `main/services/fixtures/boot-server.ts` | Starting the real server.ts in a test, once, on a data dir it seeded, and stopping it (an API call while it is up, a fault loaded ahead of it, its own environment) | `bootServer`, `snapshotDir` |
| `main/services/fixtures/fake-network.ts` | The network in a test: the routes the test writes out, every request recorded, and a failed test for one no route answers | `fakeNetwork`, `reply`, `ok` |
| `main/services/fixtures/held-port.ts` | A port for the app's own server in a test, bound from the moment it is chosen and handed to the server's listen (bootServer loads it into the child; an in-process RemoteServer test imports it first) | `port` |
| `main/services/fixtures/own-process.ts` | A process a test started: reading its pid file, signalling it, ending it at teardown | `readPidFile` (waits for the whole number, not the file), `pidOrThrow` around any pid a test signals itself, `ownProcess` with `killIfStillOurs` |
| `main/services/history-edit.ts` | Is a service's recording open, so nothing may write over its records or raw files (an open record, the attendance taper, a baptism session not finished)? | `recordingOpen` |
| `main/services/history-item-times.ts` | An item time correction as the record is read, and carried through a rebuild; a correction a merge or an import did not keep, as its reply carries it and its log line names it | `overlaidTimeline`, `carryItemTimeEdits` (a rebuild), `removedCorrections`, `describeRemoved` |
| `main/services/http-origin.ts` | Host and Origin rules | `isCrossOrigin`, `hostnameOf`, `originFromHost` |
| `main/services/image-files.ts` | Raster dimensions declared in an image header | `imageDimensions` |
| `main/services/integration-base.ts` | An integration's connect, reconnect and outage log | `ConnectionLifecycle`, `StatusIntegration` |
| `main/services/item-counted.ts` | Does this recorded item count toward the service timers? (an operator's setting wins; unset leaves buffer and pre-service items out; the History page and a History merge read it) | `isCountedItem`, `isBufferItem`, `isPreServiceItem` |
| `main/services/kept-entries.ts` | Which entries of a stored list its store keeps aside, and naming them (the store's line, a backup's line, a restore's reply; `restoreKept` in `restore-check.ts` restores them as they are) | `idProblem`, `unreadIn`, `describeKept` |
| `main/services/keyed-record-store.ts` | One file per recorded service; a stored record as its readers get it (`asRead`: an `items` entry that is not an object set aside in `unreadableItems`) and as its file and a backup hold it (`asStored`) | `KeyedRecordStore` |
| `main/services/live-service-gate.ts` | Is a service running, or is Live on an item? Did one start or stop? Is a start near? Should a recorder record? | `serviceRunning`, `inLiveItem`, `serviceStarted`, `serviceStopped`, `nearStart` with `countdownStartMs`, `shouldRecordLive`; `asPcoLive` for a pco:live channel payload |
| `main/services/parse-json.ts` | Parsing JSON from a file or an answer: the failure says where, never what | `parseJson`, `parseJsonResponse` (in place of `res.json()`) |
| `main/services/pco-http.ts` | A request to Planning Center: its auth header, version pin, concurrency gate, rate limit and retry. The one transport for Services, Live, People and Calendar | `pcoHttp` |
| `main/services/pco-live.ts` | Which of a plan's service times is the relevant one? | `pickServiceTime` |
| `main/services/pco-read-cache.ts` | Caching a Planning Center read: its TTL, a held failure, a shared read in flight, the last good answer, its outage lines | `PcoReadCache`, `PCO_FAILURE_HOLD_MS` |
| `main/services/publish-target.ts` | Where a publisher sends, and hiding its token in what it says | `resolvePublishTarget`, `hideSecrets` |
| `main/services/refused.ts` | A request refused in words (a body that breaks a rule, an id that names nothing), with its status | `Refused` carrying 400, 404 or 409; a route lets it throw and the dispatcher answers it. A refusal that answers with a body stays its own class |
| `main/services/repeat-log.ts` | Logging a failure once per outage, not once per retry | `OutageLog`, `RepeatLog` |
| `main/services/reply-error.ts` | What a failure says to the caller: no path, no stack | `replyMessage` for a thrown value, `replyText` for a message in hand; a route's `error()` already runs its message through it |
| `main/services/retry-after.ts` | A `Retry-After` header | `retryAfterMs` |
| `main/services/routes/context.ts` | Reading a request body; a partial update's typed fields, or the one a route needs; a numeric query parameter | `readJsonObject` for an object, `readBody` for any JSON value, `typedFields`, `requiredField` (one field a route cannot do without), `queryNumber`; `readBodyOrEmpty`, `readBodyTolerant` and `readObjectBody` for the cases their comments name |
| `main/services/saved-list.ts` | Editing a list a manager holds in memory and saves whole: one edit at a time, applied once saved | `SavedList` |
| `main/services/screen-bundle.ts` | Which of a screen's fields travel in a file, whether its settings are ones a screen takes (a restore asks too), which views a file is about, and what is left of it once some of it is unticked | `toBundleScreen`, `screenOptionProblem`, `bundleRoots`, `pruneBundle` |
| `main/services/scrub.ts` | Outside text in a log line; a network address in text that is kept; a credential in a URL, a query, a form, JSON or a header (replies, the console and /log all take it out) | `scrub`, `scrubCause`, `scrubError`, `hideAddresses`, `withoutCredentials` (the one credential scrub every path calls: parses each URL and the value of each credential name, fails closed, linear since outside text reaches it unbounded), `withoutSeveredFirstLine` (a cut log tail) |
| `main/services/secret-compare.ts` | Comparing a presented secret | `secretsMatch` |
| `main/services/serial-queue.ts` | Running async work one piece at a time, in the order it was queued, on the server or in the browser (writes whose answers must land in order) | `WriteQueue` |
| `main/services/service-activity.ts` | May the server restart, update or deploy now? | `serviceActivity`; `unknownHolds`, whether not knowing the service state holds an update now (30 minutes at most; every update asks it: the server's, a Mac helper's, the page deploy); `restartLock` for the server's own restart |
| `main/services/service-key.ts` | Which service occurrence is this? | `currentServiceKey` |
| `main/services/service-recorder.ts` | Opening and closing a service record; did a recorder's last running tick fall within the gap between services? | `ServiceRecorder`, `ItemRecorder`, `closeTimelineItems`, `tickedWithinGap` |
| `main/services/slot-shape.ts` | Is a stored slot, or an entry of presets.json, one a reader can use? (what is not is skipped, said once, and kept in the file) | `readableSlots`, `readablePresets`, `isSavedLayout` |
| `main/services/slug.ts` | Text to a slug | `slugText` |
| `main/services/ticker.ts` | A repeating timer that never overlaps itself | `Ticker` |
| `main/services/timecode.ts` | A device's `HH:MM:SS.mmm` as milliseconds | `timecodeToMs` |
| `main/services/timers.ts` | Arming a timer whose delay is not a constant (Node runs one past 2^31-1 ms as 1 ms); clearing a timer held in a nullable field; the next delay of a backing-off retry; whether a promise settles within a time | `armTimeout`, `armInterval` (with the range the caller allows), `cleared` (a timeout handle), `clearedInterval` (an interval handle), `backoffMs`, `settles` |
| `main/services/uid.ts` | A new id in the browser (the renderer imports it as `@main/services/uid`) | `uid` |
| `main/services/video/bundle-feeds.ts` | What an import does with each video feed in a file of views: used, added under which id and name, or left to the feed here (the review and the import both ask it) | `planBundleFeeds`, `toBundleFeed` |
| `main/services/video/feed-secrets.ts` | What happens to a video feed's stored password when the feed is added, edited or imported (keep, clear, mint or set), and the shape of a push password | `secretChange`, `generatePushPassword`, `PUSH_PASSWORD_FORMAT` |
| `main/services/write-queue.ts` | Serialised, atomic writes to one file outside a store; `stageWrite` for a writer that must stage several files before replacing any | `WriteQueue`, `KeyedQueue`, `atomicWrite`, `stageWrite` |
| `main/services/zip-bounded.ts` | Unpacking an uploaded zip, counting what it really inflates to rather than what its headers claim | `inflateBounded` (each entry to a writer), `unzipToMemory`, `ZipLimitError` |
| `main/types/css-color.ts` | Is this text a color the app stores, and what is it as numbers? (the picker and the server read one grammar) | `parseColor`, `isColorText` |
| `main/types/is-record.ts` | Is this value a plain object? A bounded single line (no control, line-separator or text-direction character), or a bounded list of names? May a stored value skip a newer bound? Text from a file fitted to one line; text cut without splitting a surrogate pair | `isRecord`, `UNSAFE_TEXT`, `isOneLine`, `isNameList`, `storedOr`, `fitOneLine`, `cutText` |
| `main/types/live.ts` | Is this live reading the followed plan's? (a reading carries the plan it was read for) | `isReadFor` |
| `main/types/views.ts` | A view's layout revision as the number a save counts on from (a stored `"3"` is 3), and whether a value already is one | `layoutRevOf`, `isLayoutRev` |
| `renderer/components/ui/checkbox.tsx` | A tick, and the state of one tick over a list | `Checkbox`, `groupState` |
| `renderer/components/ui/number-input.tsx` | A numeric field | `NumberInput` |
| `renderer/lib/age-label.ts` | How long ago, in words | `ageLabel`, `formatAge` |
| `renderer/lib/api.ts` | Showing a write's reply that the server also pushes, without painting over a newer push; a fetch with its timeout armed and read, for a request whose reply is not JSON (`fetchWithin`) | `applyReplyUnlessPushed`, `fetchWithin` |
| `renderer/lib/app-zone.ts` | Which zone a page answers "what day is it" in | `appZoneOf` |
| `renderer/lib/brief-source.ts` | A video feed's source as one short line: its address, or its kind and protocol | `briefSource` |
| `renderer/lib/bundle-selection.ts` | What is ticked in a list of screens and views, and what each tick brings with it (the export picker and the import review) | `broughtBy`, `selectedRoots`, `withTick` |
| `renderer/lib/clipboard.ts` | Copying to the clipboard | `copyText` (returns whether it worked), `copyWithToast` |
| `renderer/lib/clock-format.ts` | A time or date of an instant shown in the browser, in the app's zone and hour cycle | `formatClock`, `formatDate`, `formatDateTime` (`viewerZone()` to choose the page's own machine) |
| `renderer/lib/download.ts` | Saving a file from the browser; a file the server answers as an attachment, fetched so a refusal is a toast (`fetchDownload` in `renderer/lib/api.ts`) | `downloadBlob`, `downloadJson`, `fileSlug` |
| `renderer/lib/import-batch.ts` | Several picked files as one import: which can be used, what each feed and friendly link becomes, what is left to pick here, sending them in order, and one report over them | `openFiles`, `keptOf`, `feedOutcomes`, `needsHere`, `linksLeftOff`, `sendFiles`, `mergeReports` |
| `renderer/lib/keyboard-target.ts` | Should a key press run a shortcut? | `isTypingTarget`, `modalOpen`, `isMod` |
| `renderer/lib/list-move.ts` | Moving an item within a list | `moveTo` |
| `renderer/lib/mask-field.ts` | A secret input over a stored credential: empty, the mask as its placeholder, Backspace to clear | `secretInputProps` |
| `renderer/lib/pointer-gesture.ts` | A drag or long press | `bindGesture` |
| `renderer/lib/report-failure.ts` | A failure the operator is told about; a History edit the server refused for a service that is recording (its sentence alone, nothing logged) | `reportFailure` (toast and `/log`), `logFailure`, `reportEditFailure`, `refusalSentence` |
| `renderer/lib/retry-delay.ts` | The next delay of a backing-off retry; spreading out clients that failed together | `nextRetryDelay`, `withJitter` |
| `renderer/lib/safe-storage.ts` | Reading and writing `localStorage` | `readStored`, `writeStored` |
| `renderer/lib/use-auto-close.ts` | A panel that closes itself after some seconds unless focus is in it or the pointer has moved on it (a pointer already there does not hold it) | `useAutoClose` |
| `renderer/lib/use-copy-feedback.ts` | A Copy button's copied or failed state (a failed copy is a toast and a `/log` line) | `useCopyFeedback` |
| `renderer/lib/use-element-size.ts` | An element's measured size; the one place a `ResizeObserver` is made | `useElementSize`, `observeResize` |
| `renderer/lib/use-latest-ref.ts` | A value a once-subscribed callback reads | `useLatestRef` |
| `renderer/lib/use-menu-editor-focus.ts` | A menu item that opens an inline editor ("Rename"): the caret goes to the field, and back to the trigger on Enter or Escape | `useMenuEditorFocus` |
| `renderer/lib/use-name-draft.ts` | A name field that saves when it is left | `useNameDraft` |
| `renderer/lib/use-now.ts` | Re-rendering on a clock | `useNow` |
| `renderer/lib/use-trailing-commit.ts` | A debounced save that is not lost on unmount | `useTrailingCommit` |
| `renderer/lib/zoned-time-input.ts` | A time typed into a field, in the app zone | `toZonedTimeInput`, `fromZonedTimeInput` |
| `renderer/main/use-patch-file.ts` | The patch file in a page: read once, live on `patch:updated`, read again on a backoff after a failure, a failure told from an empty patch (`/patch` and the stage plots pages both use it) | `usePatchFile`, `PATCH_REREAD` |
| `renderer/main/use-record-live.ts` | Is this History record the one a recorder is writing now? (an open record is not, on its own) | `useRecordLive`, `isRecordLive` |
| `renderer/settings/sections/param-fields.tsx` | One automation param rendered from its spec, a key-value table, or an action's whole param block (the rule editor, the New cue dialog and the layout editor's Button inspector all call these) | `ParamField`, `ActionParamsFields`, `seededParams`, `hasCustomParamsPicker`, `Row` |
| `renderer/settings/sections/pco-options.ts` | A stored choice Planning Center no longer offers, kept and marked in a picker; the saved service types it no longer lists, which only a list that has been read can say; the saved ones the Plan page has switched off | `optionsFor`, `goneTypes`, `inactiveTypes`, `NOT_OFFERED`, `INACTIVE` |
| `renderer/test-dom.ts` | A renderer test waiting for React, or setting the page's clock to its fixture's day | `settle`, and `settleChain` for six turns; a test does not declare its own wrapper. `pinPageClock` for dated fixtures that render anything reading the page's clock |
| `renderer/test-fixtures/app-providers.tsx` | What the app wraps its pages in, for a test of a page: the query client, the tooltip provider, History's kept lists, the toasts and the confirm dialog, with Testing Library loaded once there is a DOM | `appProviders` |
| `scripts/release-tag-test-helpers.ts` | Running a workflow step's shell in a test: what it called, in order (it records, it is not a sandbox: `escapesIn` refuses what it cannot stop); a GitHub URL sent to a local repository; git with no global config | `StepJail`, `runJailed`, `escapesIn`, `gitRewrite`, `gitEnv`, `git` |

### Shared test bases

A test starts from a shared base, and holds only what it is about. A base is the setup
a whole family of tests needs: the network, a DOM, a data dir, a running server. Look
for one here and in the table above before writing setup.

| For | Start from |
|---|---|
| The network, on the server or in the browser | `fakeNetwork` (`main/services/fixtures/fake-network.ts`) |
| Planning Center, under its client | `stubPcoRequest` (`main/services/fixtures/pco-request.ts`) |
| A recorded service, as the History stores keep it (timeline, people counts, sound levels, a baptism session) | `timelineRecord`, `attendanceRecord`, `splRecord`, `baptismSession` (`main/services/fixtures/history-records.ts`) |
| A temporary folder | `scratchDir` (`main/services/fixtures/scratch-dir.ts`) |
| A data directory | `tempDataDir` (`main/services/fixtures/temp-data-dir.ts`) |
| A program a script under test runs | `writeShim` (`main/services/fixtures/write-shim.ts`) |
| An HTTP server on a real loopback socket, for a client under test or the whole request handler | `serveOnSocket` (`main/services/fixtures/socket-server.ts`): 127.0.0.1 only, `port` and `host`, `send`/`head` for exact headers, `close` drops every connection. Not for a test of the listening itself, a port in use, TLS or a raw socket |
| An address nothing answers on, or a port to tell a service to bind | `tcpPort` (`main/services/fixtures/free-port.ts`), `udpPort` beside it |
| The clock | `t.mock.timers`, from `node:test`; `pinPageClock` (`renderer/test-dom.ts`) for a page with dated fixtures |
| The real server, running | `bootServer` (`main/services/fixtures/boot-server.ts`) |
| What the code wrote to the console, or a quiet one | `recordConsole` (`main/services/fixtures/console-record.ts`) |
| A DOM, with or without React | `installDom`, `installRenderDom`, and `settle` to wait (`renderer/test-dom.ts`) |
| What the app wraps a page in, and Testing Library | `appProviders` (`renderer/test-fixtures/app-providers.tsx`) |
| The live stream: pushes, and what was opened, listened to and closed, in order (`.last`, `.instances`, `.events`; a closed stream delivers nothing) | `FakeEventSource` (`renderer/test-fixtures/fake-event-source.ts`) |
| An element's size, where jsdom lays nothing out: a number or a function of the element, for the rect and the client, offset and scroll sizes; every read recorded (`.reads`); put back when the test ends, in any order | `stubSizes` for every element, `boxOf` for one, `withSizes` for a helper that has no `t` (`renderer/test-fixtures/element-size.ts`) |
| A `ResizeObserver` the test can see into and tell the box changed: every observer and every `observe()` (`.instances`, `.observations`), which are live, `fire(box)`, a box answered as soon as an element is observed (`.onObserve`); or none at all | `FakeResizeObserver.install(t)`, `.remove(t)` (`renderer/test-fixtures/fake-resize-observer.ts`) |
| A custom view with a layout object for each config given | `layoutView` (`renderer/test-fixtures/layout-view.ts`) |
| What a ProVideoPlayer widget is handed, live or stale | `pvpView` (`renderer/test-fixtures/pvp-view.ts`) |

- **A base records everything, and a test reads what it needs.** `fakeNetwork` keeps
  every request in full and in order, the page's own log lines and channel reports
  included, so a new request or a new log line needs no change to the base or to any
  other test.
- **What is true for the whole family goes in the base.** What one test needs stays in
  that test's file.
- **No option for a single caller.** Before adding one, ask whether recording more
  would serve it.
- **Expected values stay in the test.** A base never works out what the answer should be.

`fakeNetwork` takes the routes and what each answers, and a request none of them
answers fails the test when it ends, even where the app caught the failure. One sent
after the test ended, by a timer it left running, fails the file. Declare every request
the code makes. A test about a route that is down declares it as one that throws; there
is no way to allow the rest.

A route names the parameters its request carries, `"GET /api/plans?serviceTypeId"`, and
a request with one missing or one too many has no route. A path with no leading `/`,
`patch` in lower case, an object for a body and a GET with a body fail too. It does not
check a parameter's value, what a body says or a header. A stand-in moved here may have
answered only the right one: assert what it matched on, read from `net.sent(…)`.

Call it once at the top of the file when every test has the same routes, a route's
function reading what the test set. Pass the test's own `t` when each test has its own.
A held answer is rejected once its request is aborted, as a real fetch is. A test about a
file that lands after that returns a `Response` whose body is held instead.
A mistake inside a route's function reads as a dead network, so look there first when a
read fails that should not.

A page that opens many live reads and is about none answers them with `idleReads("GET /api/…")`
(renderer/test-fixtures/idle-reads.ts), quiet answers in the server's shapes, naming
each read it makes; `layoutEditorReads()` is the layout editor's set and
`settingsHookReads()` the one `useStageSettings` makes.

With a DOM, a failing `assert.equal`, `deepEqual` or the like on a page element says which
element, `<p data-also-on>…`, so hand it the element itself: there is no need for `!!` or
`=== null`. Node alone would print the whole page, which takes gigabytes
(`renderer/test-fixtures/element-asserts.ts`).

`appProviders` is called once at the top of the file, after `installDom`. It returns
Testing Library, with a `render` that draws a page inside the app's own providers, and
`client()`, the running test's query client, to seed, read or invalidate. Each test gets
its own client and an empty page, so a test does not unmount or clear anything when it
ends. A page that reads as it mounts is drawn with `mountInAct(render, <Page />)`. A
`mount` in the test's file holds only what is that test's: the props, a router, the first
pushes, what to wait for.

The history builders each give a whole, valid record of the same service. A test passes
the fields it is about, and always sets a field it asserts on, even where the builder's
value happens to match. `older`, `olderItem` and `without` take off the fields a record from
an older install lacks.

`scratchDir(t)` returns a new empty folder that is removed when its test ends, after the
test's own teardown, so a server stopped in `t.after()` still has it, unless the test
ran out of time. `scratchDir()`, with no context, lasts until the file has ended. A test
removes nothing itself. The path is the real one, so it equals what a child process or
git reports on a Mac, and it is short enough to hold a unix socket. A folder that needs
a name of its own is made inside. One that cannot be removed, because a mode was not put
back or a process is still writing in it, is named on stderr and fails the file.
`tempDataDir` is a `scratchDir()` that `STAGE_UTILITY_DATA` points into.

`writeShim(dir, name, body)` writes a stand-in program, a `/bin/sh` script, and returns its
path. Put `dir` first on the script's PATH. A stand-in that cannot be found or run is passed
over in silence and the machine's real program runs instead, so it refuses a relative folder,
replaces what is there rather than writing through a link, and can be run whatever the umask.

The clock is `t.mock.timers.enable({ apis: ["Date"], now })`, moved with `setTime` or `tick`. It
moves `Date.now()` and `new Date()` together and is put back when the test ends. An assigned
`Date.now` leaves `new Date()` at the real time, and stays for the next test unless something
puts it back.

`recordConsole` keeps every line at every level, in order, and prints none of them while
all is well, so a test that only wants the console quiet still shows what was said when it
fails. An object shows all its fields and an Error its fields, its cause and any errors it
holds, so a check that no secret was logged sees one there. A second recorder while the
first is in throws.

- **For one test**, hand it the test's own `t` (a `beforeEach` hook's works too). When that
  test fails, what it wrote is printed with its name.
- **For a whole file**, or for tests that run side by side, call it with none at the top,
  above `installDom`, whose teardown would take it out. When anything in the file fails,
  the whole record is printed in order, marked where each test started.

Read it at the assertion:

- `text()` is every line, and `text("warn", "error")` the lines at those levels. Prefer
  `assert.deepEqual(said.text(), [])` for "nothing was logged": it goes red on a line at
  a level nobody thought of, and shows the line.
- `matching("[updater]")` is the lines holding a tag or matching a pattern, at any level.
- `lines` is all of it, each with its `level`, its `text` and the raw `args`. Empty it with
  `lines.length = 0` to read only what the next call writes.
- `everything()` is every line and the stack of every Error in one, causes and nested errors
  included. A check that a secret was not logged reads this: an Error is printed with its stack,
  and `text()` leaves it out, so a secret only a stack holds passes a check made on `text()`.

A React act warning still fails the file while the console is recorded.

`scripts/shared-test-bases.test.ts` fails a test file that does a base's job by hand, and
a helper written for tests that does.
Its list of the files that still do only shrinks: moving a file to the base deletes its
line, and no line is added.

## Live data and storage

Installs run on modest hardware, Raspberry Pi displays included, so new server
work is efficient from the start rather than optimised later.

- **One stream.** Live data reaches the browser over the single shared SSE
  connection (`/api/events`, read with `onNotification(channel)`). A feature adds
  a named channel to it; it never opens its own `EventSource` or socket.
- **Broadcast on change, not on a timer.** Anything the browser can derive
  (countdowns, clocks) is sent when it changes, plus a slow keepalive. A time a
  device keeps, which can stop or jump, is not derivable: `pvp:time` sends it, to
  the pages that name it. A
  change-driven channel needs a matching hydration read, or a freshly loaded page
  shows "offline" until the next change.
- **Idle when unwatched.** A producer of display-only data checks
  `channelHasSubscribers(channel)` and skips its work when nobody is listening.
  Anything a recorder needs keeps running.
- **Serialise once per broadcast**, not once per client, and throttle
  high-frequency or O(n) payloads and drop frames that change nothing.
- **Persist through `DataStore`.** It writes atomically and durably (temp file,
  fsync, rename, directory fsync), serves readers only what has landed, as a
  copy, and hands `update()` mutators a copy. A change built on what the store
  holds goes through `update()`, which runs it on the committed value in the
  store's queue; `save()` is for a whole value that did not come from a read, and
  `load()` then `save()` loses any save in between. When a file will not parse,
  it moves it aside as `.corrupt-<ts>` rather than treating it as empty and
  overwriting it. Never hand-roll file writes. Each store declares itself
  `"config"` or `"runtime"` in its constructor, which is what decides whether
  backups carry it.
- **Key request-derived lookups with `Map`.** A store indexed by anything that
  arrives in a request (a view, display, plan or service-type id) holds a `Map`
  in memory and converts to a plain object only at the disk boundary.
  `obj[key] = value` with a request-derived key is a `js/remote-property-injection`
  finding. `assertSafeKey` still refuses a forbidden key such as `__proto__`, but
  CodeQL does not recognise it, so it is not the fix. Fix the store rather than
  dismissing the alert.

## Plain HTTP in production

Installs are reached over plain HTTP on a LAN address, which browsers do not
treat as a secure context. `localhost` is one, so a dev server hides the
difference.

- Do not call secure-context-only APIs (`crypto.randomUUID`, `crypto.subtle`,
  clipboard writes, service workers) without a fallback. `randomUUID` missing in
  production once made the layout editor's Add object do nothing.
- Never gate anything on `Sec-Fetch-*` headers. Browsers send them only to HTTPS
  and `localhost`, so production never sees them. Compare `Origin` with `Host`
  instead.
- Check UI work at the machine's LAN address, not `localhost`. To simulate a
  missing API on a dev server, delete it in the page:
  `Object.defineProperty(crypto, "randomUUID", { value: undefined })`.

Displays also run in old embedded browsers, a Ross Ultritouch panel's among them.
Nothing a panel can load (`index.html` for a display, `app.html` for
`/servicecue`, and every chunk either reaches, shared modules from `main/`
included) may use a regex lookbehind, `(?<=` or `(?<!`: an engine without one
fails to parse the chunk and the page goes blank. Match the character and keep
it, or test it in code. The same browser has no dynamic viewport units (`dvh`,
`svh`, `lvh`) and drops a declaration that uses one, so a page sized by `100dvh`
alone has no height. A page that owns the screen takes `su-h-viewport`
(`renderer/styles.css`: `100vh`, then `100dvh` behind `@supports`); any other use
of a dynamic unit sits behind `supports-[height:100dvh]:` with a `vh` value
before it. Not two declarations in one rule: the build's minifier keeps only the
last. `scripts/check-display-bundle.ts` fails CI, and the release gate, on a lookbehind in the build, and
on a dynamic unit with no fallback in a stylesheet or inline style the pages load.
It may have no `ResizeObserver` either, and `new ResizeObserver` in a layout
effect throws at mount and blanks the layout around it: observe a box through
`observeResize` (`renderer/lib/use-element-size.ts`), which falls back to window
resizes. `fit-one-measurement.test.ts` fails on a `new ResizeObserver` anywhere
else.

## React state

Do not mirror a prop or a server value into state with an effect:

```tsx
// no
useEffect(() => setDraft(rule), [rule]);
```

That renders twice for every change — once with the stale value, then again once
the effect fires — so a stage display briefly paints the previous value. Prefer, in
order:

1. **Derive it.** State that is purely a function of props needs no state.
2. **`useResyncOn([deps], fn)`** (`renderer/lib/use-resync-on.ts`) when the state
   genuinely has to persist between changes — a draft being edited, a retry
   counter. It adjusts state during render, so the re-render happens before the
   browser paints and the stale frame never reaches the screen.

Where an effect both clears state synchronously and starts an async fetch, split
it: the clear goes in `useResyncOn`, the fetch stays in the effect.

Never write a ref during render (`ref.current = value` in the component body) — a
render may be discarded or replayed, and the write would outlive it. Use
**`useLatestRef(value)`** (`renderer/lib/use-latest-ref.ts`) for a value that must
escape the render that produced it, such as one read by a `ResizeObserver`
subscribed once. Anything rendered from belongs in state.

`react-hooks/set-state-in-effect` and `react-hooks/refs` enforce both of these.

## Tooltips and theme

`<Tooltip>` waits **2s** before opening, with no skip window — every tooltip waits
its full turn rather than the next one appearing instantly after the first. These
label controls that are already legible from their icon and position, so a tooltip
is for the rare moment someone is unsure, not something to fire at every pointer
crossing a toolbar. Anything an operator *must* read belongs in visible text or an
`InfoHint`, which opens on click and so works on touch.

The theme is `system` | `light` | `dark`, stored under `stage-utility-theme`.
`system` follows `prefers-color-scheme` live via a `matchMedia` listener, and is the
default when nothing is stored — so an install predating the option keeps the
behaviour it had. The pre-paint script in `app.html` reads the same key
and must stay in step with `useTheme`, or the page flashes the wrong theme on load.

## Dependencies

Two rules, and they are not negotiable.

**Only add a dependency that is actively maintained.** Check its last few real releases
and its own dependency tree before proposing it — a package published recently that still
pins ancient transitives is not maintained in the way that matters. Prefer small trees.

**Fix vulnerabilities at the root.** No `overrides`, no forced resolutions, no pinning
around a problem. Trace the advisory to the direct dependency that drags the stale chain
in (`npm why <pkg>` — the flagged leaf is rarely the cause), then either upgrade that
dependency properly or replace it and port the code. `npm audit` reaching zero is not
enough on its own; the feature that used the package needs a functional test too.

The reasoning is that an override leaves the stale package in the tree, so the next
advisory lands in exactly the same place, and an abandoned package can never be fixed
upstream — which is why `exceljs` was replaced by `write-excel-file` / `read-excel-file`
rather than pinned around.

Keep unrelated risk out of a security fix. A major bump that touches live render code
belongs in its own PR.

## Docs

Update `docs/` in the same commit as the change it describes. An integration gets a
page in `docs/integrations/`; a feature that changes operator behavior gets a note
wherever that behavior is documented. Docs that lag the code are worse than no docs,
because they are believed.

## Public hygiene

This repository is public, so tracked files and commit messages carry no real
addresses, people or places. `node scripts/check-public-hygiene.ts` reads every
file `git ls-files` lists and exits 1 on any of the rules below. In CI it runs as
`node scripts/check-public-hygiene.ts --commits origin/<base> --pr-title`, which also reads
the subject and body of every commit in the PR (subjects become the public
release notes) and the PR's title, which it takes from `$PR_TITLE`. A base that
cannot be read fails the check rather than reading no commits, and an empty
`$PR_TITLE` fails it rather than passing a title it did not read.

Lockfiles are skipped, and so is a file whose extension and first bytes both
name one binary format (PNG, JPEG, GIF, ZIP, fonts and the others listed in the
script). Neither alone makes a file binary, and neither does a NUL byte: every
other file is read as text, UTF-16 when it has a byte-order mark, with NULs
dropped. A
tracked symlink is read as its target path, which is what git publishes for it.

| Rule | Fails on | Use instead |
|---|---|---|
| Private IPv4 | an address in 10/8, 172.16/12, 192.168/16, 100.64/10 (carrier-grade NAT, Tailscale) or 169.254/16 (link-local), outside `192.168.1.x` and `10.0.0.x`. Three whole addresses are allowed by name: the cloud-metadata endpoint `169.254.169.254`, `192.168.0.0` (INSTALL.md's firewall rule) and RossTalk's default device address `192.168.0.123`; the rest of `192.168.0.x` fails | `192.168.1.50` for a machine on the LAN; `10.0.0.x` for a second network |
| IPv6 | a unique-local (starting `fc` or `fd`), link-local (`fe80` to `febf`) or global unicast address. Allowed: the documentation ranges `2001:db8::/32` and `3fff::/20`, and a unique-local or link-local address in `fd00::/64` or `fe80::/64` whose interface id fits in 16 bits. Loopback, multicast, IPv4-mapped and unassigned shapes (the app's `c1::3` ids) name no one and are not flagged | `2001:db8::1`, `fe80::1`, `fd00::5` |
| Email | an address not at `example.com`, `example.org` or `example.net` (or a subdomain), a reserved TLD (`.example`, `.test`, `.invalid`, `.localhost`) or `users.noreply.github.com`. Four addresses are allowed by name: `noreply@anthropic.com`, `git@github.com`, Dependabot's sign-off `support@github.com` and the RFC 2617 example `testrealm@host.com` | `someone@example.org` |
| Home path | a macOS, Linux or Windows home-directory path whose user is not `x`, `op`, `pi`, `someone`, `<someone>`, `youruser` or `Shared`. A Windows one in any case, with its backslashes single, doubled or quadrupled (a path in a string, or in JSON in a string) | `/Users/someone/...` |
| LAN host name | a `.local`, `.lan` or `.home.arpa` name that is not one of the role names the script lists (`stage.local`, `cam.local`, `stage-utility.local` and the like) | `stage.local` |
| Private term | a case-insensitive substring match against a list the repository keeps secret. Each file is also matched after folding: full-width and other compatibility forms made plain, invisible characters (zero-width space, soft hyphen) removed, camelCase split, and any run of punctuation, whitespace or comment markers read as one gap. So a term is found as `FOO_BAR`, `fooBar`, `foo-bar`, `"Foo" + "Bar"` over two lines, or wrapped in a comment. A term of two or more words with at least six letters is also found with no gap at all (`foobar`); a one-word term is never joined across words | a generic name: "The Gathering", "Main Room", `Main_Projector` |

### What it prints

One line per finding, `path:line: rule`. For the generic rules the line includes
the matched value (`private IPv4 192.168.1.50`). A private-term finding prints
only `private term #N`, the entry's 1-based position in the list, never the term.
A term found in a file's name reports line `0`, with the term in the path replaced
by `***`, or the whole path withheld when the term is there only in a folded form
(`FooBar`). A term over several lines is reported on the line where it starts. A
finding in a commit message reads `commit <sha>:line: rule`, and one in the PR's
title `pull request title:1: rule`.

A home path whose user is a variable (`$USER`, `${ME}`, `$(id -un)`,
`%USERNAME%`) names nobody and is not flagged.

A line containing `hygiene-allow` is skipped by every rule except the private
term, which has no legitimate exception. Reserve it for a genuine exception, with
the reason beside it. Each line whose finding was skipped this way is listed at
the end of the output, under `[hygiene] N line(s) skipped by hygiene-allow`, so an
exception is never invisible.

### What it protects, and what it does not

The check blocks a merge, not publication. A pushed branch is already public, and
the history keeps what was pushed: a finding means "fix this before it lands on
`beta`", and anything already pushed has to be treated as published.

### The term list

The list is the `PRIVATE_TERMS` repository secret in CI. Locally it comes from
`PRIVATE_TERMS` in the environment and a `.private-terms` file at the repo root
(git-ignored); environment entries are numbered before the file's.

One term per line, blank lines ignored, matched as a case-insensitive substring.
Prefer full names and phrases over short words: a short first name also matches
inside identifiers (`tom` is inside `atomic`).

Create or rotate the secret from a file of terms kept outside the repository:

```sh
gh secret set PRIVATE_TERMS --repo Cornerstone-Production/Stage-Utility < terms.txt
```

Setting it again replaces the whole list. Entries are numbered by position, so
`private term #N` in an older log refers to the list as it was then.

### When there is no list

With no list the check prints `PRIVATE_TERMS not set; checking generic rules
only` and runs every rule but the private term. A fork's PR and a Dependabot PR see exactly
that, because neither can read the repository secret.

The workflow sets `REQUIRE_TERMS=1` for a PR from a branch of this repository
(not from a fork, and not by Dependabot). With `REQUIRE_TERMS=1` and no list the
check fails with an error instead, so a deleted or misnamed secret turns every
such PR red rather than quietly weakening the check.

### An accepted risk

A PR from a branch of this repository runs the version of the script in that
PR, with the secret in its environment, so it could be edited to print the list.
That is accepted: only people with write access open such a PR, and they can
already read the repository's workflows and settings. Forks and Dependabot never
receive the secret.
