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
(`helper/macos/build-app.sh`), it is built too, on two macOS runners side by side, one
per architecture, and the same release carries two more assets:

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
build script skips the job and releases as before. The two architectures build
independently: one that fails, is cancelled or never gets a runner releases without
its zip and signature rather than stopping the release, and the other's are attached
as usual (the archives are built beside them, but publishing waits for both, up to
their 60-minute timeout). Macs on the missing architecture whose server runs that
version cannot install the helper until the server updates.

The assets are made before the release is created, because releases in this
repository are immutable: a published release cannot be added to, so a missing asset
cannot be uploaded afterwards, by a rerun or by hand. The next release carries it. The
artifacts job's last step compares what the release has with what it should and names
each missing file, on the run page and in the log:

```
[release] v1.29.1-beta.5 published without: StageUtilityOutput-x86_64.zip, StageUtilityOutput-x86_64.zip.sig; a published release cannot be added to, so the next release carries them
```

Re-running the failed jobs of such a run builds what failed but cannot attach it: the
artifacts job finds the release published, skips creating it, and names the gap again.
It never bumps or tags a second time; the release job that did is not re-run.

The app is compiled fresh for every release, since the version is stamped into it and
the helper's updater compares that. What is cached between release runs is the
compiled CEF wrapper and the cmake and ninja tools, per architecture, keyed on
`helper/macos/cef.json`, `build-tools.txt` and `CEFHost/`; CEF itself is downloaded and
its checksums checked every time. Only release runs on `beta` and `main` write that
cache.

Every release also carries a signature of each payload a machine
[updates itself from](../kiosk-devices.md#signed-updates):

```
kiosk-windows.ps1.sig              the Windows kiosk's launcher, as in scripts/kiosk
release-commit.txt                 the release manifest: `v<version> <commit>`
release-commit.txt.sig             what a git checkout checks before it moves to the tag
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
another commit must each be refused.

Each is RSA-3072, PKCS#1 v1.5 over SHA-256, made by
`scripts/sign-release-assets.sh` in a `sign` job of its own, with the private key in
the `RELEASE_SIGNING_KEY` secret. That job installs and runs nothing from npm: it checks
out the tag, signs the launcher as the tagged blob (`git show v<version>:…`) and the
helper's zips from the helper job's artifact, and verifies each signature against the
committed public key. The artifacts job checks the set again before it attaches it: one
signature per payload, each verifying. No secret, or a secret that is not the committed
key's private half, stops the run before it tags. A release is published signed or
not at all: after a signing failure, or a partial or mismatched set, the artifacts job
publishes nothing and says why on the run page (`Release signing: v1.32.0 is not
published: <why>. A release is published signed or not at all; rerun the failed jobs to
sign it.`). The tag stays pushed with no release, which no server updates to, until a
rerun of the failed jobs signs and publishes it.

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
- **Already released without a signed manifest.** A `FIRST_SIGNED` tag that exists
  must have a `release-commit.txt` signed by the release signing key in the tree,
  naming it at its commit, the check a git checkout runs: `First signed release:
  FIRST_SIGNED in main/services/release-tags.ts is v1.31.0, whose signed manifest does
  not check out (could not download release-commit.txt for v1.31.0 (HTTP 404)). If it
  was released without one, set FIRST_SIGNED to v1.31.1, the release this run cuts; if
  GitHub could not be reached, rerun`. After a rotation of the release signing key,
  `FIRST_SIGNED`'s manifest no longer verifies against the key in the tree, so the
  next cut stops this way until `FIRST_SIGNED` names a release signed with the new
  key.

Every release the check lets through is `FIRST_SIGNED` or later, which is why the
artifacts job publishes it signed or not at all.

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
updates to a published release. Put the tag back and re-run the failed jobs. This
catches a tag moved by mistake while the builds run. It is not a control against
someone who can write to the repository, who can still move a tag in the seconds
between the check and the create; tag rulesets are the control for that.

## The release signing key

The private key exists only as the GitHub Actions secret `RELEASE_SIGNING_KEY`. The
public half is `scripts/kiosk/release-signing.pub.pem`, the one copy in the tree; the
server serves it to the installers and never has the private half.

The release job checks the secret (`scripts/sign-release-assets.sh --check`) before it
tags, in a step that nothing from npm has run before, so a missing or wrong key stops a
release with nothing pushed, and the `sign` job's signing step signs with it. No other
step, job or workflow-level environment sees it.

To make a key pair (once, on a trusted machine) and set the secret:

```sh
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out release-signing.key.pem
openssl pkey -in release-signing.key.pem -pubout -out scripts/kiosk/release-signing.pub.pem
gh secret set RELEASE_SIGNING_KEY --repo Cornerstone-Production/Stage-Utility < release-signing.key.pem
```

Commit the public key, then keep the private key offline (a password manager, or
`openssl pkey -aes256` for an encrypted copy) or destroy it: the secret is what CI uses,
and a lost key is replaced, not recovered.

**Rotating it** (a leaked key, or a lost one) is the same three commands, with the new
public key committed in place of the old. Releases from then on are signed with the new
key. A machine keeps the key it was installed with and refuses every release signed
with another, and running its installer again keeps that key too. So once their server
runs the first release with the new key, run the installer on every Mac with
`--replace-signing-key` (`curl -fsSL http://<server>/kiosk/install-macos.sh | sudo sh -s -- --replace-signing-key`)
and on every Windows kiosk with `$env:STAGE_REPLACE_SIGNING_KEY = '1'` set first. Until
then they stay on the version they have.

**Every git install is stranded by a rotation.** A git checkout checks each release
against the key in the tree it runs. The first release signed with the new key is the
one that carries the new public key, and the checkout still holds the old one, so it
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
packages (`fflate`, `read-excel-file`, `write-excel-file`) inside it. One package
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
| install | `npm ci` + `npm run build`, only if needed | extract, move the pointer |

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
