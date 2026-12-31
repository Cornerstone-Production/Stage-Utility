# Releases & distribution

How a version number is decided, what a release contains, and how a server gets one.

## Versioning

Releases are cut automatically from Conventional Commits by
`.github/workflows/release.yml`.

| Branch | Released | Produces |
|---|---|---|
| `beta` | at the top of the hour after a merge, when anything is new since the last tag | a prerelease `X.Y.Z-beta.N`, tagged and published as a GitHub prerelease |
| `main` | on every push | the release `X.Y.Z`, tagged and published as the latest GitHub release |

A release containing only `docs`/`chore`/`refactor`/`test`/`ci`/`build`/`revert` produces
**no release**, so documentation churn does not mint versions.

Otherwise the level is the highest severity among every commit since the last
**stable** release — one `feat` among twenty `docs` makes it a minor. `add`, `fix`,
`perf` and `polish` are patch level, so a release of only those is X.Y.Z+1. A
`feat`, `add`, `fix`, `perf` or `polish` scoped to the tooling itself (`release`, `ci`, `dx`,
`test`) is left out of that reading, and out of the notes; see
`scripts/release-level.sh`. Measuring from the last stable rather than the last
tag is what lets a beta line accumulate:

```
v1.9.2            last stable release
  fix    -> v1.9.3-beta.1     a patch line opens
  fix    -> v1.9.3-beta.2     refinements ride the same base
  feat   -> v1.10.0-beta.1    a feature raises the line to minor
  fix    -> v1.10.0-beta.2
  main   -> v1.10.0
```

The base version moves only when the pending release changes class; refinements
advance `-beta.N`. The version never decreases — if the beta line already sits above
what the level implies, it stays.

Stable releases are promoted about every two weeks, or sooner for a fix that
cannot wait; see [Release rhythm](../contributing.md#release-rhythm).

Nothing is ever force-pushed. Deployments track these branches, and a rewrite breaks
their updater.

### Beta on the hour

A merge to `beta` starts a wait (`.github/workflows/beta-release-wait.yml`). At the top
of the next hour, UTC, it dispatches the release workflow on `beta`, which runs the gate
once and releases every merge since the last tag together. A later merge cancels the
waiting run and starts its own for the same hour, so the hour's merges go out as one
release. A merge less than two minutes before the hour waits for the hour after, so a
burst of merges at :59 is one release, not two. The merge only sends a
`repository_dispatch`, and the wait runs from that, so its hour-long run reports on the
default branch, not as a pending check on `beta`'s head or the release PR. The wait logs when it will dispatch, and
when it has:

```
[release] merge 1a2b3c4 seen; dispatching the beta release at 15:00 UTC (in 47 min)
[release] dispatched the beta release for 15:00 UTC
```

The wait checks out nothing and runs none of the repository's code; its one permission
is the dispatch. The release run it starts asks `scripts/release-pending.sh` whether
there is anything to release, and says which on a tagged line in the log and on the run
page:

```
[release] releasing <sha>: 3 commit(s) since v1.29.1-beta.5
[release] nothing new since v1.29.1-beta.5
```

Nothing new means `beta`'s head is the last release's bump commit, is already inside a
release tag (a stable release can ship it before a beta release tags it), or has no
commits since the nearest tag (`main` merged back with nothing else). A head with
nothing releasable, a `chore`-only merge say, still runs the gate, so it carries a
`build` status, and then mints no version. Nothing retries on its own: a gate that failed,
or a release that passed but did not tag, waits for the next merge or a hand dispatch.

The release's own version-bump commit is pushed as `[skip ci]`, which GitHub honours for
push-triggered workflows, so a release does not start another wait.

If `beta` moves while the run is testing, the version-bump push is refused as not a
fast-forward and the run stands down green, logging `[release] beta advanced during this
run, skipping v…; the release at the next hour carries it`. The merge that moved it has
started its own wait.

To release `beta` now, for a fix that cannot wait for the hour, or to re-run a gate that
failed on a flaky test:

```bash
gh workflow run release.yml --ref beta
```

This is the same dispatch the wait makes. It releases `beta`'s head as it stands, and
stops, the same way, when nothing is new.

A push runs the copy of the workflow on the branch pushed to, so the wait runs from
`beta`'s own copy and a change to it takes effect when it merges to `beta`.

Until a run has gated it, `beta`'s newest merge carries no `build` status, and the wait
shows as a check in progress on it, so the release pull request shows its head pending for
up to an hour.

## Tracks

Two update tracks, selectable in **Settings → Advanced → Updates → Update track**:

- **main** — stable releases only.
- **beta** — prereleases *and* stable releases, so a beta server is never held back
  from the release its own prereleases produced.

## What a release contains

Every tag is built by CI into one archive per platform, attached to the GitHub
release:

```
stage-utility-<version>-<os>-<arch>.tar.gz
  node                  the Node runtime this release was tested against
  server.mjs            the bundled server
  build/renderer/**     the compiled interface
  public/**
  VERSION
```

Targets: `linux-x64`, `linux-arm64`, `darwin-arm64`, `darwin-x64`, `win-x64`.

The build refuses to archive an interface built from older files than the tree it
packs, and it checks each Node runtime against nodejs.org's `SHASUMS256.txt` only
after verifying that list's signature (`gpg`) against the release keys pinned in
`scripts/node-release-keys.asc`. Refresh that file from the active keys of
`github.com/nodejs/release-keys` when the Node team rotates a signer.

When the release's tree has the [Mac output helper](../kiosk-devices.md#installing-the-mac-output-helper)
(`helper/macos/build-app.sh`), it is built too, one zip per architecture, and the same
release carries two more assets:

```
StageUtilityOutput-arm64.zip
StageUtilityOutput-x86_64.zip
```

Each zip holds `StageUtilityOutput.app` (about 145 MB zipped and 330 MB unpacked, nearly all of it Chromium).
They are for the Mac installer, which a server serves from its own cache; the updater
never reads them. Like the archives, they are verified against the SHA-256 `digest`
the releases API lists for the asset; no checksum file is published beside them. A
release made before GitHub began serving asset digests (2025) has none, and its zips
cannot be verified, so a server running one refuses them. A tree without the
build script skips the helper jobs and releases as before.

Both architectures build on one Apple silicon runner (`macos-15`), one after the other,
x86_64 cross-compiled, through `.github/actions/helper-arch`. One that fails does not stop
the other from building and uploading; the job then ends failed, naming it. When that job
does not succeed, whether a build failed or GitHub never gave it a runner, a fallback job
builds whichever zips are missing on GitHub's Intel Mac runner (`macos-15-intel`), a
separate pool, from the same tagged tree and with the same checks. (A job left waiting
for a macOS runner has been seen cancelled after about 15 minutes, as v1.31.0's arm64 job
was; GitHub does not document that limit.) Nothing those checks do runs the built app, so
an arm64 build is checked on Intel as it is on Apple silicon. The archives are built
beside the helper; publishing waits for the helper job and its fallback, each bounded at
90 minutes of run time. The bound starts when a runner takes the job: time queued for a
macOS runner is not counted, so the wait can be longer.

#### Reading a release run that shows red

A `helper` job cancelled for want of a runner, with no step run, leaves the run
marked failed even when the release is whole: the `helper fallback (Intel)` job
builds whatever the helper job did not upload, `sign` and `artifacts` succeed, and
the release is published complete, but GitHub marks the run failed because a job in
it was cancelled. That is expected. To confirm the release is whole:

- the `artifacts` job succeeded, and its **Check the release is complete** step
  printed `[release] v<version> has all 15 assets` (11 for a tree without the
  helper);
- the release page lists both `StageUtilityOutput-arm64.zip` and
  `StageUtilityOutput-x86_64.zip`, each beside its `.sig`, the release
  manifest `release-commit.txt` beside its `.sig`, and `web-build.tar.gz` with
  `web-build.txt` and its `.sig`.

A red run is a problem when `helper fallback (Intel)` failed, when `sign` or
`artifacts` failed, or when **Check the release is complete** stopped the release
and named what is missing. Recover those as
[Recovering a stopped stable release](#recovering-a-stopped-stable-release)
describes. A beta short of an archive, the built pages or a helper zip is published without it; one
short of its signatures is stopped and published not at all, as
[below](#a-release-is-checked-complete-before-it-is-published).

### A release is checked complete before it is published

The assets are made before the release is created, because releases in this
repository are immutable: a published release cannot be added to, so a missing asset
cannot be uploaded afterwards, by a rerun or by hand. Just before `gh release create`,
the artifacts job's **Check the release is complete** step compares what the release
would carry with every file a release of that tree must carry
(`scripts/release-assets.ts`): an archive for each platform `scripts/build-artifacts.sh`
builds, `kiosk-windows.ps1.sig`, the release manifest `release-commit.txt` and its
`.sig`, the [built pages](#the-built-pages) `web-build.tar.gz`, `web-build.txt` and its
`.sig`, and, when the tagged tree has the helper, each architecture's zip and its `.sig`.
A `sign` job that failed or never ran leaves every signature and the manifest missing,
and so does a set that does not verify, since a partial set is never attached.

- **A beta** short of an archive, the built pages or a helper zip is published without it,
  with an error annotation naming each file. The next beta carries it.

  ```
  [release] v1.29.1-beta.5 published without: StageUtilityOutput-x86_64.zip, StageUtilityOutput-x86_64.zip.sig; a published release cannot be added to, so the next release carries them
  ```

- **A release without its signature set**, a beta included, is not published: a release
  is published signed or not at all ([When signing is
  broken](#when-signing-is-broken)). The step stops the job, naming the missing files,
  why the set was not attached, and the jobs to re-run, as for a stable release below:

  ```
  [release] v1.32.0-beta.2 is not published: it is missing kiosk-windows.ps1.sig, release-commit.txt, release-commit.txt.sig, web-build.txt, web-build.txt.sig, and a release is published signed or not at all, a beta included (the sign job left 0 signature(s) for <n> payload(s)). Re-run failed jobs on this run: it runs the jobs that failed and the jobs after them, this one included; `sign` makes these files, and one of them that did not fail is re-run from its own page instead. The release job succeeded, so it is not re-run, and nothing is tagged or bumped again.
  ```

- **A stable release** is not published. The step stops the job, naming every missing
  file and the jobs that make them (`archives`, `helper`, `sign`). The tag stays pushed
  with no release, which no server updates to. How to recover depends on whether the
  release job, which tagged, succeeded, and the message says which.

An `archives` job that failed before it uploaded the platform archives stops the artifacts
job earlier, at **Fetch the archives**, before the check, on a beta and a stable release alike; the error names the
`archives` artifact rather than each file. Recover it the same way: by the release
job's result, below.

Re-running the failed jobs of a beta published short builds what failed but cannot
attach it: the artifacts job finds the release published, skips creating it, and the
check names the gap again, from the release's own assets.

A draft is not a published release. With assets, `gh release create` makes a draft,
uploads to it and then publishes it; a run cancelled or killed part way leaves the
draft. Its re-run deletes the draft by its id (never the tag) and creates the release
whole, through the same check, and says so on the run page:

```
[release] v1.31.1 has a draft release, left by a create that stopped part way; deleting the draft (not the tag) to create the release whole
```

A stable release is marked **Latest**, the release `releases/latest` and every install
command resolve, only when its version is above every published stable release
(`scripts/release-latest.ts`, by semver precedence, never by date). The artifacts job
lists the published releases just before it creates this one, every page, drafts and
prereleases left out. A stopped stable release re-run after a newer one shipped is
published without the mark, and the run says so:

```
[release] v1.31.1 is not newer than v1.31.2, already published; publishing v1.31.1 without marking it Latest, so releases/latest stays at v1.31.2
```

A list that cannot be read publishes nothing, with an error on the run page: re-run the
`artifacts` job. A prerelease is never Latest and makes no such check. The Homebrew tap
step holds the same line for the stable formula: one already at a higher stable version is
left as it is, with a `[homebrew]` line saying so, and the release does not fail for it.

#### Recovering a stopped stable release

**The release job succeeded** (the usual case, a helper build or the signing that
failed):

```
[release] v1.31.1 is not published: it is missing StageUtilityOutput-arm64.zip, StageUtilityOutput-arm64.zip.sig, and a stable release cannot be added to once it is out. Re-run failed jobs on this run: it runs the jobs that failed and the jobs after them, this one included; `helper`, `sign` make these files, and one of them that did not fail is re-run from its own page instead. The release job succeeded, so it is not re-run, and nothing is tagged or bumped again.
```

Press **Re-run failed jobs** on that run (`gh run rerun <run-id> --failed`) within a
week. GitHub re-runs the failed jobs and the jobs that depend on them, so the helper
builds again (on the fallback if Apple silicon is still short), `sign` signs every payload,
and the artifacts job publishes every asset. The jobs that succeeded are not re-run and
keep their outputs, so the release job does not bump or tag again, and the archives are
taken from the first attempt's artifact; every release artifact is kept for 7 days. Do
not press **Re-run all jobs**: the release job runs again and stands down, publishing
nothing.

GitHub documents re-running *failed* jobs and does not say whether a *cancelled* job (a
helper job that never got a runner, say) counts as one. If the re-run leaves a cancelled
job as it was, re-run each cancelled one by hand from its own page on the run, in this
order, skipping any that succeeded: `archives`, `helper-gate`, `helper`, `helper-fallback`, `sign`,
then `artifacts`. Re-running a job from its page also re-runs the jobs after it, so starting
at the first cancelled one is usually enough.

**The release job failed after it tagged** (its status write, say):

```
[release] v1.31.1 is not published: it is missing StageUtilityOutput-arm64.zip, StageUtilityOutput-arm64.zip.sig, and a stable release cannot be added to once it is out. The release job ended failure after it tagged, so re-run `helper`, `sign` from their own pages on this run (each also re-runs the jobs after it, this one included), and nothing else: a re-run of the release job stands the run down and leaves v1.31.1 unpublished.
```

Do not press **Re-run failed jobs** or **Re-run all jobs** here. Either re-runs the
release job, which finds the version tagged and stands down, and every job after it is
skipped. Re-run the named jobs from their own pages instead: a job re-run that way
re-runs the jobs that depend on it, and the release job keeps its outputs from the
attempt that tagged.

When `helper-gate` did not succeed either, the message names it in place of `helper`.
The helper job builds only on the gate's answer, and a re-run of `helper` from its page
does not ask the gate again, so it would skip again; re-running the gate re-runs the
helper after it.

**When a re-run fails the same way again** (a build that keeps failing, a signing secret
that is gone), stop re-running. The two ways out below, under *If the release job was
re-run anyway*, apply as they stand: publish by hand what was built and signed, or leave
the tag unpublished and release the next version.

**If the release job was re-run anyway**, the run can no longer publish that tag: its
newest attempt says nothing was tagged, so every job after the release job skips, in a
re-run of any of them too. A new run cannot either: on `main` it measures from the
newest stable tag, which is this one, and finds nothing to release. Do not delete the
tag: `package.json` on `main` is already at its version, and every later run would fail
at `npm version`. Two ways out:

- **Publish it by hand** from the run's artifacts, when they are all there (the first
  attempt's archives, the built pages, both helper zips and the signatures; they are kept 7 days):

  ```bash
  gh run download <run-id> -n archives -D dist
  gh run download <run-id> -n web-build -D web-dist
  gh run download <run-id> -n output-helper-arm64 -D helper-dist/arm64
  gh run download <run-id> -n output-helper-x86_64 -D helper-dist/x86_64
  gh run download <run-id> -n release-signatures -D sig-dist
  git checkout v<version>
  node --no-warnings scripts/release-notes.ts <version> v<previous stable> > notes.md
  gh release list --exclude-drafts --exclude-pre-releases --limit 1000 --json tagName --jq '.[].tagName'
  gh release create v<version> --verify-tag --title v<version> --notes-file notes.md --latest=<true|false> \
    dist/*.tar.gz helper-dist/*/StageUtilityOutput-*.zip sig-dist/*.sig sig-dist/release-commit.txt \
    web-dist/web-build.tar.gz sig-dist/web-build.txt
  ```

  `--latest=true` only when `<version>` is above every stable release the list prints,
  by version, not by date; otherwise `--latest=false`, as the workflow decides it.

  Check each signature first (`openssl dgst -sha256 -verify
  scripts/kiosk/release-signing.pub.pem -signature sig-dist/<name>.sig <file>`, the
  launcher's file being `git show v<version>:scripts/kiosk/kiosk-windows.ps1`), that the
  manifest the `release-signatures` artifact carries beside its signature checks out the
  way a git install checks it (`node scripts/verify-release.ts check
  sig-dist/release-commit.txt sig-dist/release-commit.txt.sig
  scripts/kiosk/release-signing.pub.pem v<version> "$(git rev-parse 'v<version>^{commit}')"`),
  that the built pages do too (`node scripts/fetch-web-build.ts check
  sig-dist/web-build.txt sig-dist/web-build.txt.sig
  scripts/kiosk/release-signing.pub.pem v<version> "$(git rev-parse 'v<version>^{commit}')"
  web-dist/web-build.tar.gz`), and that the asset list is the one above, before you create it: a published release
  cannot be corrected. The check matters because `gh run download -n` takes the first artifact the
  run lists under that name, and attempts of a re-run upload under the same names, so a
  zip and its signature can come from different attempts.

  Then update the Homebrew tap, which the workflow would have done after the create.
  `dist/SHA256SUMS` came down with the archives:

  ```bash
  git clone https://github.com/Cornerstone-Production/homebrew-stage-utility.git tap
  node --no-warnings scripts/update-homebrew-formula.ts <version> --sums dist/SHA256SUMS --into tap/Formula
  git -C tap add -A && git -C tap commit -m "stage-utility <version>" && git -C tap push
  ```

  A tap whose formula is already at a higher stable version is left as it is, the script says
  so, and there is nothing to commit. Skip this and Homebrew installs stay on the version
  they have until the next release's run updates the tap.

- **Release the next version.** When a missing file was never built or signed, it
  cannot be published by hand (the signing key is a secret of the `release` environment
  only).
  Leave the tag unpublished, which no server updates to, and land the next releasable
  change on `main`: it releases as the next patch, measured from this tag, with every
  asset. Its notes are generated from this tag too, so add what the unpublished
  version carried to that release's notes by hand. A later re-run of the older run
  still publishes nothing, since its release job's newest attempt tagged nothing. A
  stopped run whose release job was never re-run can still publish while its artifacts
  last; re-run after a newer release shipped, it publishes the older version without
  marking it Latest, saying so on the run page, and leaves the Homebrew tap's formula at
  the newer version (`[homebrew] stage-utility.rb is at <newer>, newer than <older>;
  leaving it there …`), so `releases/latest` and every install stay on the newer
  release.

The app is compiled fresh for every release, since the version is stamped into it and
the helper's updater compares that. What is cached between release runs is the
compiled CEF wrapper and the cmake and ninja tools, per architecture and per runner
architecture, keyed on the selected Xcode,
`helper/macos/cef.json`, `build-tools.txt` and `CEFHost/`; CEF itself is downloaded and
its checksums checked every time. Only release runs on `beta` and `main` write that
cache.

Every release also carries a signature of each payload a machine
[updates itself from](../kiosk-devices.md#signed-updates):

```
kiosk-windows.ps1.sig              the Windows kiosk's launcher, as in scripts/kiosk
release-commit.txt                 the release manifest: `v<version> <commit>`
release-commit.txt.sig             what a git checkout checks before it moves to the tag
web-build.txt                      the built pages: `v<version> <commit> <sha256 of web-build.tar.gz>`
web-build.txt.sig                  what a git checkout checks before it takes them
StageUtilityOutput-arm64.zip.sig   when the helper was built
StageUtilityOutput-x86_64.zip.sig  when the helper was built
```

`release-commit.txt` names the tag and the full commit the release job tagged
(`scripts/release-manifest.sh write`). The sign job refuses to sign it when the tag is
no longer at that commit, and the artifacts job writes the line again from the same
commit and checks the signature against those bytes before it attaches the two. A git
checkout verifies it before every update ([A release must be
signed](updates-and-logs.md#a-release-must-be-signed)). The release gate runs
`scripts/release-signing-dry-run.sh` before anything is tagged: a manifest signed with
a key made for the run must verify with the check a git install runs
(`scripts/verify-release.ts check`), and a tampered one, another key, another tag and
another commit must each be refused. The built pages get the same, with an archive that is
not the one signed (`scripts/fetch-web-build.ts check`). The same job runs lint, type-check and the build,
then checks the display bundle for what an old panel browser cannot parse and holds the
ServiceCue Worker bundle to `wrangler deploy --dry-run` (no account, nothing sent); the test suite runs in four shards beside it, failing rather
than skipping the PowerShell update-script tests if the runner has no pwsh.

Each is RSA-3072, PKCS#1 v1.5 over SHA-256, made by
`scripts/sign-release-assets.sh` in a `sign` job of its own, with the private key in
the `RELEASE_SIGNING_KEY` secret of the `release` environment. That job installs and runs nothing from npm: it checks
out the tag, signs the launcher as the tagged blob (`git show v<version>:…`) and the
helper's zips from the helper job's artifact, writes and signs `web-build.txt` for the
archive the `archives` job packed, without unpacking it, and verifies each signature against the
committed public key. The artifacts job checks the set again before it attaches it: one
signature per payload, each verifying. No secret, or a secret that is not the committed
key's private half, stops the run before it tags. A release is published signed or
not at all, stable or beta: after a signing failure, or a partial or mismatched set, the
[completeness check](#a-release-is-checked-complete-before-it-is-published) stops the
artifacts job, naming each missing file, why the set was not attached and the jobs to
re-run. The create step refuses an unsigned release on its own too (``Release signing:
v1.32.0 is not published: <why>. A release is published signed or not at all; re-run
`sign` from its own page on this run, which re-runs this job after it.``). The tag stays
pushed with no release, which no server updates to, until a re-run of `sign` signs and
publishes it.

### The built pages

`web-build.tar.gz` holds the pages the archives were made from, for a git checkout to take
instead of building them ([The pages come
built](updates-and-logs.md#the-pages-come-built)): `renderer/`, the interface, and
`servicecue/`, the public ServiceCue page, and nothing else. The `archives` job packs it
(`scripts/pack-web-build.sh`) from the same build, after `scripts/build-artifacts.sh` has
checked that both folders are there and current. It is not in `SHA256SUMS`, which lists
the platform archives. What it packed is read back by the reader an update uses
(`scripts/fetch-web-build.ts read`), so an archive no update would take, for what is in it
or for its size, fails there. The packaged updater, the Homebrew tap, the Mac helper and the kiosks
choose their files by name and never read it.

Packing comes after the platform archives are uploaded. When it fails, the `archives` job
is red and the archives are on the run all the same, so `sign` and `artifacts` go on: a
beta is published without its pages, with the error annotation naming the three files, and
git installs build their own; a stable release is stopped by the completeness check.

`sign` runs after `archives`, writes `web-build.txt` (`scripts/release-manifest.sh
web-build`) and signs it; when no pages were packed there is no archive to name, and
it says so and signs the rest: `[release] the archives job left no web-build.tar.gz, so
v1.33.0 gets no web-build.txt; signing the rest`. The artifacts job writes the line again
from the commit it publishes and the archive it attaches, and checks the signature against
those bytes, before it attaches the three. `release-commit.txt` says nothing of the pages: a
git checkout compares it byte for byte, so its one line never changes.

### The first signed release

`FIRST_SIGNED` in `main/services/release-tags.ts` names the first release that
publishes a signed manifest. A git checkout verifies every release from it on, and
treats anything older as code nothing can verify ([A release must be
signed](updates-and-logs.md#a-release-must-be-signed)). It is a constant in the tree,
so before it tags, the release job checks it against the release being cut
(`scripts/release-first-signed.ts`) and stops the run when it is wrong:

- **Newer than this release.** The release being cut is signed, so `FIRST_SIGNED`
  must not name a later one: `First signed release: FIRST_SIGNED in
  main/services/release-tags.ts is v1.32.0, newer than v1.31.0, the signed release
  this run cuts. Set it to v1.31.0`.
- **Tagged with no manifest on GitHub.** A `FIRST_SIGNED` tag that exists must have a
  `release-commit.txt` signed by the release signing key in the tree, naming it at its
  commit, the check a git checkout runs. GitHub has none when the tag's run stopped
  before it was signed, which leaves the tag with no release (see [When signing is
  broken](#when-signing-is-broken)), or when the release
  was published without one, by an older workflow or by hand. Every later cut then stops with:

  ```
  First signed release: FIRST_SIGNED in main/services/release-tags.ts is v1.32.0-beta.1, which is tagged but has no signed manifest on GitHub (could not download release-commit.txt for v1.32.0-beta.1 (HTTP 404)), so this run cuts nothing. If v1.32.0-beta.1 was tagged and never published, its run having stopped before it was signed, re-run `sign` from its own page on that run within 7 days, which publishes v1.32.0-beta.1 signed, then rerun this one. If it was published without its manifest, or its run can no longer publish it, set FIRST_SIGNED to v1.32.0-beta.2, the release this run cuts
  ```

- **A manifest that does not verify.** After a rotation of the release signing key,
  `FIRST_SIGNED`'s manifest no longer verifies against the key in the tree, so every
  cut stops until `FIRST_SIGNED` names a release signed with the new key: `First signed
  release: FIRST_SIGNED in main/services/release-tags.ts is v1.32.0-beta.1, whose signed
  manifest does not verify against scripts/kiosk/release-signing.pub.pem in this tree
  (release-commit.txt.sig does not verify against the installed release signing key).
  Set FIRST_SIGNED to v1.33.0, the release this run cuts`. A manifest naming another
  commit, or signed by the key but not exactly its one line, stops the cut the same way.
- **GitHub could not be reached**, answered with something other than 404, or sent back
  a body that is no manifest (empty, an error page) or an empty signature. `... whose
  signed manifest could not be checked (<why>). Rerun this job`. Nothing is wrong with
  `FIRST_SIGNED`; set nothing.

`FIRST_SIGNED` is changed like any other code, through a pull request. The run that
stopped tagged nothing, so the next run after the change lands cuts the same version.

Every release the check lets through is `FIRST_SIGNED` or later, which is why the
artifacts job publishes it signed or not at all.

### When signing is broken

A release is published signed or not at all, stable and beta alike. When signing
cannot be done, nothing is published and no server is offered anything. Where the run
stops decides the way out.

**The secret is absent or is not the committed key's private half.** The `release` job
stops at **Check the release signing key** (`scripts/sign-release-assets.sh --check`),
before anything is tagged or pushed, with one of:

```
Release signing: the RELEASE_SIGNING_KEY secret is not set, so this release cannot be signed. Set it to the private half of scripts/kiosk/release-signing.pub.pem (docs/ops/distribution.md, The release signing key).
Release signing: RELEASE_SIGNING_KEY is not a PEM private key openssl can read.
Release signing: the signature of <probe> does not verify against scripts/kiosk/release-signing.pub.pem: RELEASE_SIGNING_KEY is not the private half of the committed public key.
```

Set the `RELEASE_SIGNING_KEY` secret of the `release` environment ([The release signing
key](#the-release-signing-key)), then press **Re-run failed jobs** on that run, or on
`beta` let the next hour's run take it (`gh workflow run release.yml --ref beta` runs it
now). Nothing was tagged, so nothing is cut twice.

**The `sign` job failed, or its set does not verify.** The tag is pushed and stays
with no release, which no server updates to. **Check the release is complete** stops
the `artifacts` job, naming the missing signatures, why the set was not attached
(`the sign job left 0 signature(s) for <n> payload(s)`, where n is the launcher, the manifest and `web-build.txt` when the pages were packed, plus one per helper zip when the Mac helper is built, or `sig-dist/<name>.sig is
missing or does not verify against scripts/kiosk/release-signing.pub.pem`) and the jobs
to re-run ([above](#a-release-is-checked-complete-before-it-is-published)). **Create the
release with its assets** refuses an unsigned release on its own as well. Fix what
stopped `sign` (a secret removed after the tag: set it again), then re-run `sign` from
its own page on that run, within 7 days, while the run's artifacts last. That re-runs
`artifacts` after it, which publishes the same tag with every asset; the `release` job
is not re-run, so nothing is tagged or bumped again. When the `release` job succeeded,
**Re-run failed jobs** does the same, as the message says. A stable release that cannot
be signed is recovered as [Recovering a stopped stable
release](#recovering-a-stopped-stable-release) describes. A beta that cannot be is left
unpublished: the next beta with anything new releases past it and carries its code, though
its notes start from the unpublished tag and do not list what that one added.

**The stopped release is `FIRST_SIGNED`.** Every later cut then stops at **Check
FIRST_SIGNED against this release** until the re-run of `sign` publishes it, or
`FIRST_SIGNED` names a later release ([The first signed
release](#the-first-signed-release)).

A published release whose signature a machine refuses is not this: that is a key the
machine does not hold, as after a rotation ([The release signing
key](#the-release-signing-key)).

### A tag that moved is not published

Because releases here are immutable, each published release is also locked to the
commit its tag is at when the release is created; GitHub refuses to move or delete
that tag afterwards. The tag is pushed minutes earlier, before the builds, so just
before `gh release create` the artifacts job reads the tag from GitHub (`git
ls-remote origin`, not its own checkout) and publishes only when it is still at the
commit the release job pushed it at. A tag that moved in between, is gone, or cannot
be read is refused on the run page, and so is a release job that handed over no
well-formed commit:

```
Release commit: v1.29.1-beta.5 is at <commit> on GitHub, but the release job tagged <commit>, so v1.29.1-beta.5 is not published: the release would lock the moved tag for good. Put the tag back at <commit> and rerun this job.
```

Nothing is published then: the tag stays pushed with no release, and a server only
updates to a published release. Put the tag back and re-run the `artifacts` job from
its own page on the run (not the failed jobs: when the release job failed too, that
re-runs it, and it stands down). This
catches a tag moved by mistake while the builds run. The create also passes
`--verify-tag`, so a tag deleted after the check stops it rather than letting `gh`
make a new tag at the default branch's head. It is not a control against
someone who can write to the repository, who can still move a tag in the seconds
between the check and the create; tag rulesets are the control for that.

## The release signing key

The private key exists only as the secret `RELEASE_SIGNING_KEY` of the `release`
environment, read only by the jobs that name `environment: release` (the release, sign
and artifacts jobs). The
public half is `scripts/kiosk/release-signing.pub.pem`, the one copy in the tree; the
server serves it to the installers and never has the private half.

A spare key's public half is `scripts/kiosk/release-signing-also.pub.pem`. A git install
accepts a release signed by either ([A release must be
signed](updates-and-logs.md#a-release-must-be-signed)), so if the main key is lost,
releases signed with the spare still reach every git install that runs a release carrying
it. The spare signs nothing today. Its private half is kept offline and is not a GitHub
secret: a spare stored beside the main key would leak with it. The spare's public half is
not served to a kiosk or used for the built pages. The fingerprint of either file:

```sh
openssl pkey -pubin -in scripts/kiosk/release-signing-also.pub.pem -outform DER | shasum -a 256
```

The release job checks the secret (`scripts/sign-release-assets.sh --check`) before it
tags, in a step that nothing from npm has run before, so a missing or wrong key stops a
release with nothing pushed, and the `sign` job's signing step signs with it. No other
step, job or workflow-level environment sees it.

To make a key pair (once, on a trusted machine), set the environment secret and remove
any repository secret of the same name:

```sh
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out release-signing.key.pem
openssl pkey -in release-signing.key.pem -pubout -out scripts/kiosk/release-signing.pub.pem
gh secret set RELEASE_SIGNING_KEY --env release --repo Cornerstone-Production/Stage-Utility < release-signing.key.pem
gh secret delete RELEASE_SIGNING_KEY --repo Cornerstone-Production/Stage-Utility
```

The delete matters even though the environment secret overrides a repository secret of
the same name in the jobs that name `environment: release`: the repository copy stays
readable by a workflow on any branch until it is deleted. With no repository copy there
is nothing to delete, and the last command can be skipped. To check,
`gh secret list --repo Cornerstone-Production/Stage-Utility` lists no
`RELEASE_SIGNING_KEY`, and `gh secret list --env release --repo
Cornerstone-Production/Stage-Utility` lists it.

Commit the public key, and keep an offline backup of the private key (a password
manager, or an encrypted copy from `openssl pkey -aes256`). GitHub never shows a
secret's value again, so that backup and the environment secret are the only copies. A
lost key is replaced, not recovered: that is a rotation, below. Rotate to the spare, and
the only git installs to move by hand are those without it.

A spare is made with the first two commands, the second writing to
`scripts/kiosk/release-signing-also.pub.pem`. Its private half goes to offline storage and
is never given to `gh secret set` while it is a spare.

**Rotating it** (a leaked key, or a lost one) to the spare makes no new main key. Copy
`release-signing-also.pub.pem` over `release-signing.pub.pem`, make a new spare in its
place, commit both files together, and give the old spare's private half to `gh secret set`
as above. With no spare to use, it is the same four commands, with the new public key committed in place of the
old. Releases from then on are signed with the new
key. A machine keeps the key it was installed with and refuses every release signed
with another, and running its installer again keeps that key too. So once their server
runs the first release with the new key, run the installer on every Mac with
`--replace-signing-key` (`curl -fsSL http://<server>/kiosk/install-macos.sh | sudo sh -s -- --replace-signing-key`)
and on every Windows kiosk with `$env:STAGE_REPLACE_SIGNING_KEY = '1'` set first. Until
then they stay on the version they have.

**Every git install is stranded by a rotation**, unless the tree it runs already has the
new key as its second one, as it does when the new key is the spare. A git checkout checks each release
against the keys in the tree it runs. The first release signed with the new key is the
one that carries the new public key, and the checkout still holds only the old one, so it
refuses that release and every one after it (`[update] release-commit.txt.sig does not
verify against the installed release signing key`). The release workflow stops too,
until `FIRST_SIGNED` names a release signed with the new key ([The first signed
release](#the-first-signed-release)). Updates in the app keep failing
until the box is moved by hand. Do it once per git install, in the checkout, as the
account the service runs as, with `<tag>` the first release signed with the new key
and `<branch>` the track the box follows:

```sh
git fetch --tags --force origin <branch>
git show <tag>:scripts/kiosk/release-signing.pub.pem | node -e "const c=require('crypto');console.log(c.createHash('sha256').update(c.createPublicKey(require('fs').readFileSync(0)).export({type:'spki',format:'der'})).digest('hex'))"
git checkout <tag> -- scripts/kiosk/release-signing.pub.pem
git -c user.name=stage-utility -c user.email=stage-utility@localhost commit -m "Trust the new release signing key" scripts/kiosk/release-signing.pub.pem
STAGE_UPDATE_CHECKOUT=1 STAGE_UPDATE_TAG=<tag> STAGE_UPDATE_BRANCH=<branch> scripts/update.sh
```

The key comes from the fetch, which is what the signature exists to distrust, so
before going on compare the fingerprint the second line prints with the new key's,
taken on the trusted machine that made it (`openssl pkey -pubin -in
scripts/kiosk/release-signing.pub.pem -outform DER | shasum -a 256`), and stop if they
differ: nothing in the checkout has changed yet. The next two lines take the key into
the tree and commit it, since the update script reads the key from `HEAD:` and an
uncommitted file changes nothing. `STAGE_UPDATE_CHECKOUT=1` is needed because that commit is the box's own:
a fast-forward would refuse it as diverged, and the checkout moves the branch onto
the release, which is checked against the new key like any other. On Windows run the
same lines in PowerShell, setting the three variables with `$env:` and running
`powershell -NoProfile -File scripts\update.ps1` last. A hand run installs and builds
but does not restart the server; restart it from Settings → Advanced → Updates. From
then on its updates verify against the new key.

The runtime ships inside the archive, so a server needs neither Node, nor npm, nor a
build toolchain — installed or to update. About 45 to 55 MB compressed and 150 MB on
disk, most of it the runtime.

The server is bundled into one file, `server.mjs`, with its pure-JavaScript
packages (`fflate`, `sax`, `write-excel-file`) inside it. One package
cannot be: `sharp`, which converts stage-plot backgrounds, loads a compiled image
library for the machine it runs on. The bundle leaves it as an import, and each
archive carries a `node_modules/` beside `server.mjs` holding `sharp`, its JavaScript
dependencies and that platform's build of the library (Linux builds are for glibc),
about 8 MB compressed. `scripts/stage-native-modules.ts` takes each package at the
exact version, address and hash `package-lock.json` pins, so a release cannot ship a
build the lockfile does not name. The rest of `dependencies` is interface code,
compiled into `build/` by Vite. Nothing is compiled per platform.

## The release app

`beta` and `main` are meant to take pushes and merges from the maintainer and one
GitHub App, and from nobody else. A repository ruleset on both branches enforces that
(step 5 below): it requires a pull request and restricts updates, and its bypass list
names only those two. The workflow's own `GITHUB_TOKEN` cannot be put on that list, so
the release job pushes the version-bump commit and the tag, in one atomic push so
neither lands without the other, with a token minted from the app, in the step right before the push, which works with or without the ruleset. The token is scoped to this repository and to contents, and is revoked when the
job ends. The job's own token is read-only for contents.

The app's private key is a secret of the `release` environment, not of the
repository, and only `beta` and `main` may deploy to that environment. A workflow
pushed to any other branch cannot read the key, and so cannot use it to push to
`beta` or `main`. The release, sign and artifacts jobs name the environment: they hold
the key, the update-signing key (`RELEASE_SIGNING_KEY`) and the Homebrew tap token
(`STAGE_TAP_TOKEN`), which can live in it too. An environment secret overrides a
repository secret of the same name. The branch limit is the whole of the environment's
protection: an environment the workflow creates on its first run has none, so create
it, limited, before the first release that uses it.

Unlike `GITHUB_TOKEN`, a push made with the app's token starts workflows. The bump
commit's `[skip ci]` keeps it from starting Release, CodeQL and the secret scan a
second time, and every workflow's push trigger is limited to branches, so the tag
starts none.

Setting it up, once:

1. Create a GitHub App owned by the organisation, with no webhook, and one
   repository permission: **Contents: read and write**.
2. Install it on this repository only.
3. Create the `release` environment (Settings → Environments), with deployment
   branches limited to `beta` and `main`.
4. Set the variable and the environment secret the release job reads:
   ```sh
   gh variable set RELEASE_APP_CLIENT_ID --repo Cornerstone-Production/Stage-Utility --body <client id>
   gh secret set RELEASE_APP_PRIVATE_KEY --env release --repo Cornerstone-Production/Stage-Utility < <app>.private-key.pem
   ```
5. Add the ruleset (recommended; the release works without it) on `refs/heads/beta` and `refs/heads/main`: require a pull request
   (0 approvals), restrict updates, and bypass for the maintainer's account and the app.

Without the variable or the secret, the release job fails at "Mint the release app
token", with nothing tagged or pushed. Without the app on the ruleset's bypass list,
it fails at the push, which reports that it was refused for a reason other than the
branch moving. Either way the fix is the setting, then **Run workflow** on Release.

To rotate the key, generate a new private key in the app's settings, set the secret
again, and delete the old key there.

## Installing

See [install-and-config.md](install-and-config.md). Installers download the archive
for the platform they are running on, verify it, and register it to start on its
own — a systemd unit on Linux, a launchd daemon on macOS, a scheduled task on
Windows.

The expected hash comes from the **releases API**, which publishes a SHA-256 digest
per asset. It has to come from outside the archive: a checksum shipped inside the
file it describes proves nothing, because whoever alters the file alters the
checksum with it. An installer that cannot obtain a digest refuses to install
rather than proceeding unverified.

The kiosk installers and the updaters they leave on a Mac or a Windows PC check one
more thing: the release's signature of the payload, against the key installed with
the updater. See [Signed updates](../kiosk-devices.md#signed-updates).

Installers are distributed as a script rather than a `.pkg` or `.msi` because an
unsigned installer bundle is worse than none: macOS Gatekeeper refuses to open an
unsigned `.pkg`, and Windows SmartScreen warns on an unsigned `.exe`. Signing both
costs roughly $300 a year, recurring. The quarantine attribute that triggers those
checks is applied by browsers to downloaded bundles, so a script fetched with `curl`
is never subject to them. Native installers remain possible later from the same
archives if that cost is ever justified.

## How a server updates itself

**Settings → Advanced → Updates.** The updater resolves the newest release on its
track, and how it gets there depends on how the server was installed:

| | git checkout | packaged install |
|---|---|---|
| discover | tags reachable from the tracked branch | GitHub releases |
| fetch | verify the tag's signed manifest, then `git merge --ff-only <the tag's commit>` | download the archive, verify SHA256 |
| install | [the release's built pages](updates-and-logs.md#the-pages-come-built), checked, and `npm ci --omit=dev`; or `npm ci` + `npm run build` when they cannot be taken; only if needed | extract, move the pointer |

Both compare versions with the same semver ordering. Ordering is not delegated to
`git tag --sort=-v:refname`, which ranks a prerelease *above* its own release unless
the repository sets `versionsort.suffix` — it lists `v1.10.0-beta.1` ahead of
`v1.10.0`, which would hand every server a prerelease the moment a stable release
shipped.

A server follows **tags, not the tip of its branch**. A tag is cut only after lint,
type-check, tests and the build have all passed, so a failed build cannot reach a
display. Work that has merged but not yet released is reported as such rather than
counted as an available update, so a track stalled on a red build reads as *waiting*
rather than *up to date*. A branch with no tags has nothing signed to install: its tip
is followed only by an update run by hand with `STAGE_UPDATE_ALLOW_UNSIGNED=1`. A git checkout moves to a tag only once the release's signed manifest
verifies against the key it already has, and never to an older version unless the
operator switched tracks ([A release must be
signed](updates-and-logs.md#a-release-must-be-signed)).

A packaged install discovers releases from the GitHub API — the paged list plus
`releases/latest`, because the list is newest-first regardless of prerelease flag
and a long run of betas can push the newest stable off the first page. The track
it follows is the Homebrew formula name where the install has one, otherwise
whatever was recorded in the data directory on the last update, otherwise
whether the version is a prerelease, so a beta box that takes a stable release
stays on beta.

A packaged install keeps each release in its own directory and moves a pointer:

```
/opt/stage-utility/
  releases/1.9.2/
  releases/1.9.3/
  current -> releases/1.9.3
```

The pointer moves only after a verified extraction, so an update cannot land
half-applied, and the previous release stays on disk to return to.
