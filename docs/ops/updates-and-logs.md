# In-app updates & the /log page

## How updating works

The server runs under a service manager (systemd `Restart=always` / launchd
`KeepAlive` / a Windows service). An in-app update (Settings → Advanced → Updates)
spawns a **detached** `scripts/update.sh` (`update.ps1` on Windows) that does:

```
fetch  →  fast-forward to the target release  →  take the release's built pages  →  npm ci --omit=dev  →  swap the pages in
                                                 └ or build them here: npm ci --include=dev  →  npm run build
```

Each step runs only [when it is needed](#when-the-reinstall-and-rebuild-are-skipped).

The target is a **release tag**, not the tip of the branch — see
[distribution.md](distribution.md). The merge is `--ff-only`, so a checkout that has
somehow diverged fails loudly instead of having its history rewritten underneath it.
A tag the server picked that is not on origin after the fetch fails the run (`[update]
release tag v1.28.0 is not on origin after the fetch - refusing to update to the branch
tip instead`) with nothing changed; a run given no tag at all refuses to follow the tip
unless a person runs it by hand with the override (see [A release must be
signed](#a-release-must-be-signed)). The fetch takes tags with `--force`, so a stale local copy of a tag gives way
to GitHub's. Before the fetch, the server reads the commit GitHub names for the tag (its
`git/ref/tags` entry, peeled through an annotated tag) and the script refuses a
fetched tag at any other commit (`[update] release tag v1.28.0 is at <commit> after
the fetch, but GitHub names <commit> for it - refusing`), again with nothing changed.
That catches a checkout whose `origin` is not the GitHub repository, or serves a
different commit for the tag. A tag moved on GitHub itself moves both answers, so
this check does not catch that; what stops it is upstream: GitHub locks each
published release to its commit, and the release workflow refuses to publish a tag
that moved before its release was created
([Releases and distribution](distribution.md#a-tag-that-moved-is-not-published)).
When GitHub's API cannot be read that cheap check is skipped and `[updater]` says
`could not read the commit GitHub names for v1.28.0; the fetched tag is not checked
against it this time`. The signed manifest below is the check that decides.

### A release must be signed

Every release publishes `release-commit.txt`, one line naming its tag and the commit
it is at (`v1.32.0 <commit>`), and that line's signature by the release signing key
([Releases and distribution](distribution.md#what-a-release-contains)). After the
fetch and before it moves anything, the update script runs
`scripts/verify-release.ts` from the tree the box runs now (the fetch has not touched
it). That downloads both from the release and verifies the signature with Node's
crypto, which every git install already has, against the key in that tree (`git show HEAD:scripts/kiosk/release-signing.pub.pem`), never one that came
with the fetch, and requires the line to name exactly the tag it is about to check
out, at the commit the script resolved the fetched tag to. The script resolves it once,
right after the fetch, checks that one commit, and moves to it by its sha, never by the
tag's name: a tag moved while the signature downloads (by a `git fetch --tags --force`
running beside the update, such as the server's own update check) changes nothing the
update installs. A tag missing after the fetch, or a branch that names no commit, refuses
with nothing changed (`[update] origin/beta does not name a commit after the fetch -
refusing`).

```
[update] release-commit.txt is signed by the installed release signing key (main, SHA-256 3f9a0c11d2e4) and names v1.32.0 at 0123456789ab
```

`main` is the key in `release-signing.pub.pem`, and the 12 characters after `SHA-256`
start the fingerprint `openssl pkey -pubin -in scripts/kiosk/release-signing.pub.pem
-outform DER | shasum -a 256` prints.

A tree may trust a second key, in `scripts/kiosk/release-signing-also.pub.pem`, read from
`HEAD:` like the first. The one shipped there is a spare that signs nothing today ([The
release signing key](distribution.md#the-release-signing-key)). A signature by either passes, and the line says `also` when the
second one made it. When `release-commit.txt.sig` arrived whole and is by neither, the
script downloads `release-commit.txt.next.sig`, a second signature of the same line that
a release may publish, and tries it the same way. A release without one is refused for
the first signature.

A second key file git cannot read, or that is not exactly one RSA public key (a private
key, or two keys, is not), is not used. It stops nothing the main key signed, and the
line, passed or refused, says so before its ending: `; the second release signing key
(scripts/kiosk/release-signing-also.pub.pem) is not one RSA public key, so it was not
used` (or `could not be read`).

Anything else refuses the update with nothing changed, the checkout left where it
was, and one line saying why, ending `- refusing v1.32.0; nothing was changed`:

| Why | The line begins |
|---|---|
| The signature is by no key the installed tree trusts, or the manifest changed after signing. After a rotation of the release signing key to one the tree does not trust, every release fails this way until the box takes the new key by hand ([Rotating it](distribution.md#the-release-signing-key)) | `[update] release-commit.txt.sig does not verify against the installed release signing key`, or `release-commit.txt.next.sig does not …` when the release has that file and it does not fit either |
| The manifest names another tag or commit, or is signed but not exactly its one line | `[update] the signed manifest names '<line>', not v1.32.0 at <commit>` |
| What came back is not a manifest and its signature does not verify (an empty body, a proxy's error page), or the signature is empty: the network in the way, checked again on the next update | `[update] release-commit.txt for v1.32.0 came back empty or unreadable (N bytes, starts '<first 40 bytes>')` (just `(0 bytes)` when the body is empty, and `...` after the 40 bytes of a longer one), or `release-commit.txt.sig for v1.32.0 came back empty or unreadable (0 bytes)` |
| The release has no manifest or no signature (one published before signing began, or by hand) | `[update] could not download release-commit.txt for v1.32.0 (HTTP 404)` |
| GitHub cannot be reached, or does not answer in 30 seconds | `[update] could not download release-commit.txt for v1.32.0 (ENOTFOUND)`, or `(no answer within 30 s)`. The same for either signature file |
| GitHub's redirect points anywhere but its release asset host | `[update] GitHub sent the download of … to <url>, which is not its release asset host` |
| A file over 4096 bytes | `[update] release-commit.txt.sig for v1.32.0 is larger than 4096 bytes` |
| The installed tree has no release signing key to check with | `[update] the installed tree has no release signing key (scripts/kiosk/release-signing.pub.pem) to check v1.32.0 against` |
| The tag the server pinned is not a release tag, or the commit the script resolved is not a full sha | `[update] <tag> is not a release tag`, or `[update] '<commit>' is not a full commit sha, so there is nothing to check v1.32.0 against` |
| The check itself failed to run (a crash, a Node too old to run it) | `[update] the signature check (scripts/verify-release.ts) exited N without deciding` |

There is no way past a check that could not be made: an outage leaves the box on the
version it has, and the next update tries again. The download follows GitHub's one
redirect by hand, once, only to `objects.githubusercontent.com` or
`release-assets.githubusercontent.com` over HTTPS, with a 30-second limit per file
covering both requests and the body, and a 4096-byte cap on what arrives. Windows runs
the same script.

The script also refuses to move a box backwards, before it downloads anything
(`scripts/update-gate.ts`, with the server's own version ordering, reading the
installed version from `HEAD:package.json`):

- **An older release.** `[update] v1.31.2 is older than the installed v1.32.0 -
  refusing a downgrade; nothing was changed`.
- **A release from before signing began** (older than `FIRST_SIGNED` in
  `main/services/release-tags.ts`, the first release that publishes a manifest): `[update] v1.30.0 is older
  than v1.32.0-beta.1, the first release with a signed manifest - refusing a
  rollback to code that cannot be verified`.
- **A track switch to a lower version.** Moving from beta to stable can lower the
  version (`1.32.0-beta.4` to `1.31.2`). The **Switch track** button's own run, and
  no other, may install the newest release on the chosen track as the server worked
  it out, and its manifest is still checked: `[update] the track switch to main
  steps down from v1.32.0-beta.4 to v1.31.2, the newest release on main: allowed for
  this switch only`. A scheduled update, **Update now**, a retry and the first update
  after a restart never may. A switch to a track whose newest release is from before
  signing began is refused on a git install before anything runs, and the reason is
  what **Switch track** shows: `Cannot switch to main: no signed release on this track
  yet: …`, with the same on an `[updater]` line. It works again once that track
  publishes a signed release.
- **A check that does not decide.** Only a decision the check says goes ahead: a pass
  (then the signature decides) or an unverified go-ahead naming why. Every other exit,
  or either of those silent, refuses: `[update] the release check
  (scripts/update-gate.ts) exited N without deciding - refusing`. Its reason must be
  a line that starts with `[update] `; the words anywhere else in what it printed do
  not count. An unverified go-ahead on a run without `STAGE_UPDATE_ALLOW_UNSIGNED=1`,
  for a pinned release or a branch tip, refuses too, whatever the check said:
  `[update] the release check
  (scripts/update-gate.ts) let v1.32.0 through unverified without
  STAGE_UPDATE_ALLOW_UNSIGNED=1 - refusing`.
- **Nothing to judge by.** `[update] the installed version could not be read from
  HEAD:package.json, so a downgrade cannot be told from an update - refusing v1.32.0`.
- **No release to check.** A branch tip is signed by nothing, so a run given no
  release tag refuses it, whatever the box runs and whatever the fetched tags say:
  `[update] no release tag was given - refusing to follow the tip of main unverified
  (to follow it on purpose, run the update by hand with STAGE_UPDATE_ALLOW_UNSIGNED=1)`.
  The server gives none when its track has no release tags (a fork, or a branch that
  has never released), and when it could not work out the newest release, which
  `[updater]` says: `could not resolve the newest release on main, so none is
  pinned — …`. To follow the tip of a track that has no releases on
  purpose, run the update by hand with `STAGE_UPDATE_ALLOW_UNSIGNED=1` and no
  `STAGE_UPDATE_TAG` (the server never passes the override on, so only a hand run
  can). It still refuses a track that has releases (`[update] no release tag was given,
  but main has releases (newest v1.31.2) - refusing to follow its tip unverified`) or
  whose tags cannot be listed (`[update] no release tag was given and the release tags
  on main could not be listed - refusing to follow its tip unverified`), and otherwise
  says what it did: `[update] following the tip of origin/main UNVERIFIED, because
  STAGE_UPDATE_ALLOW_UNSIGNED=1 is set`.

**Newer than the latest release.** A checkout with commits on top of the newest
release on its track, and still that release's version, has nothing to install. It is
not behind and not failing: Settings → Advanced → Updates says `This install is newer
than v1.32.0, the latest release. It will update at the next one.`, and `[updater]`
says `this install is newer than v1.32.0, the latest release on main; it will update at
the next one` once per release. An update run on it anyway (a hand run, or **Switch
track** to the track it is on) ends with `[update] this install is newer than v1.32.0,
the latest release; it will update at the next one - nothing was changed`, nothing
installed and no restart, and `[updater] the update finished with nothing to install;
the server keeps running`.

**Rolling back on purpose.** To install an older release, or one from before
signing, run the update script by hand in the checkout, as the account the service
runs as, with the override set:

```sh
STAGE_UPDATE_ALLOW_UNSIGNED=1 STAGE_UPDATE_CHECKOUT=1 STAGE_UPDATE_TAG=v1.31.0 STAGE_UPDATE_BRANCH=main scripts/update.sh
```

`STAGE_UPDATE_CHECKOUT=1` points the branch at the tag's commit; without it the script
fast-forwards, which cannot go back. The move goes to the commit the script checked,
by sha, so it cannot land anywhere else; a fast-forward to a commit the checkout is
already past succeeds and moves nothing, so after the move the script also checks
that the checkout is at that commit, and otherwise fails the run: `[update] the
checkout is not at v1.31.0 (<commit>) after the move`. On Windows, set the same four with `$env:` and run
`powershell -NoProfile -File scripts\update.ps1`. A hand run installs and builds but does not restart the server;
restart it from Settings → Advanced → Updates.

It says what it let through: `[update] v1.31.0 is older than the installed v1.32.0:
allowed because STAGE_UPDATE_ALLOW_UNSIGNED=1 is set`, and for a release from before
signing, `… installing it unverified over v1.32.0 because
STAGE_UPDATE_ALLOW_UNSIGNED=1 is set`. A release from signing on is still checked
against its manifest. The server never passes the override on, even when its own
environment has it, so it cannot ride a scheduled update. A release from before
`FIRST_SIGNED` can only be installed this way; an older install updates to the first
signed release with its own update script, unchecked, as it always has.

The release workflow pushes a tag first and publishes its GitHub release (the notes
and the signed helper and kiosk assets) last, so a tag can exist for a while without
one, and a release run that cannot sign publishes nothing. A checkout offers a tag
only once the releases list (its first page, and the latest stable release) names it
as published, and the tagged commits show as waiting to be released until then; a
track the list names no release for offers nothing. The list's one page holds the 30
newest releases, which on a side track can all be another track's, so the newest tag
on the track, when it is newer than what runs and the page does not name it, is looked
up by its tag (`releases/tags/<tag>`): one request per check, for that tag alone,
under the same timeout and with no redirect followed. A release found there is
offered. With none, Settings → Advanced → Updates says `Nothing to install yet` and
`v1.28.0 is tagged but GitHub lists no published release for it yet; nothing to
install.`, never `Up to date`, and the `[updater]` log says `v1.28.0 is tagged but its
release is not published yet; waiting for it` once per tag.

**When a check cannot be completed** (the fetch of the tags or their listing fails, GitHub's releases
list or the lookup of one release by its tag cannot be read, or the check fails
otherwise), Settings → Advanced → Updates says `Can't check for updates` and `Updates
can't be checked right now:` with why, then `The last complete check was <time>.` (`No
check has completed since the server started.` when none has):

| What happened | The panel says |
|---|---|
| GitHub: no answer within 15 seconds, or no connection | `GitHub did not answer.` |
| GitHub: an error status | `GitHub answered with an error (503).`, the status code alone |
| GitHub: a rate limit (a 403 saying the hourly quota is used up, a 403 with `Retry-After`, GitHub's secondary rate limit, or a 429) | `GitHub is limiting requests from this network; it will be tried again.` |
| GitHub: an answer that is not what was asked for (does not parse, is over 4 MB, redirects) | `GitHub's answer could not be read.` |
| The `git fetch` of the track's tags | `the release tags could not be fetched.` |
| Listing the track's tags in the checkout | `the release tags could not be read.` |
| Anything else the check threw | `the update check failed.` |

Whether updates could be checked is decided once per check, after every read in it,
so a list that reads while the lookup of one release keeps failing is one state, not
two. Nothing new is offered, and the schedule applies nothing, not even a release
confirmed before: it reads that one fact (`checkIncomplete`) and nothing else. What was
confirmed stays offered, and **Update now** installs it, its signed manifest checked
as always. What was confirmed is kept in memory, so after a restart during an outage
nothing is offered until a check completes, except the release a failed update left
the checkout on, which **Try again** still offers ([After an update
fails](#after-an-update-fails)). `[updater]` says `cannot check for updates: <what> — <why>`
when checks stop completing, `<what>` being one of `GitHub's releases could not be
read; nothing new is offered until they can`, `the release tags could not be fetched;
nothing new is offered until they can`, `the release tags could not be read; nothing
new is offered until they can` and `the update check failed; nothing new is offered
until one completes`, and `updates can be checked
again; checking for updates as usual` when one does, once each, whatever the number of
checks between. A packaged install reads the same list and follows the same rule: it
keeps the release it last confirmed on offer, and its schedule waits.

**Switch track** is the operator's choice and is not held: while the list cannot be
read it pins the newest tag on the chosen track, as it always has, says `could not read
the published releases; choosing among all tags` once per outage, and still checks
that release's signed manifest before anything moves.

Every GitHub API read refuses a redirect and stops reading an
answer over 4 MB; either fails that read with why (`GitHub answered <url> with a
redirect, which is refused`, `GitHub's answer for <url> is over 4 MB; not read`) on the
`[updater]` line of whatever asked.

The server stays alive through pull/install/build, polling two files the script
writes (`update-progress.json`, `update-result.json`) and broadcasting sub-phase
progress on the `update:status` SSE channel. On success the script writes the
result file, sleeps briefly, then **kills the server** — the service manager
relaunches it on the new build. A pid alone does not name the server for the length
of an update, since a server that exits meanwhile frees its number for any other
process: each script reads the server's start time and command line (on Windows its
start time and name) as it starts, and signals the pid only while it still names
that process (`[update] not signalling pid N, which is no longer the server this
update started beside …` otherwise, which also lands in `update.log`). One whose
identity could not be read at the start is not signalled either (`[update] restart
held: the server's process (pid N) could not be identified …`). Either way the
restart is left pending, for the operator to take from Settings. When the
restart-pending marker cannot be written, the line says so (`… the restart-pending
marker at <path> could not be written, so the app offers the restart in Settings only
after a few minutes`, or `[update] could not write the restart-pending marker at <path>
…` for a restart held or deferred). On failure it
writes the result and leaves the
server running on the old build. A result stamped in the second the update started
counts as this update's.

A server still running **3 minutes** after its update's build succeeded
(`RESTART_BOUND_MS`, longer than the slowest restart any install makes) was not
restarted: the script ended early, or held the restart and could not write its marker.
The page leaves "Restarting server…" and shows **Update installed — restart to use it**,
with **Restart now** under the [update lock](#the-update-lock) as always, and the
schedule neither installs the release again nor restarts the server. `[updater]` says
`the restart into the new version did not happen within 3 minutes; this server keeps
running the old one, and the new build waits for a restart from Settings (the update
script has exited; it last said: <its last line>)`, or `see update.log` where the script
said nothing the server could read.

An update started while another waits for its restart takes that restart over: one
restart runs the newest build, and an update that fails leaves the earlier one waiting.

A one-line install (`install.sh`, `install.ps1`) updates by downloading the
current installer from the track's branch to a temporary file and running it. A
download that fails or comes back empty ends the update at once: the result carries
the reason with curl's (or PowerShell's) own error, `[updater]` says `could not
download the installer from <url>: <error>`, and the page shows it as why the last
update failed.

Just before it restarts the server, the script asks it whether it may
(`GET /api/update/may-restart`, on the machine's loopback address), however long the
update took. While a service is under way, a recorder is open, or the service state
is not yet known (the [update lock](#the-update-lock)), the restart is **held**: the
new build stays installed and the restart is left pending, as **Install** mode does,
for the operator to take from Settings once the service is over. The server logs
`[updater] an update script asked to restart the server while a service is under
way (…); held`, and the script `[update] restart held: …`. Only a server that
refuses the connection is down, and is restarted, since there is nothing to
interrupt (`[update] the server refused the may-restart question …`). A server that
accepts the connection but does not answer within 10 seconds, or any other failure to
ask, holds the restart the same way while the server's process is still running
(`[update] restart held: the server did not answer whether it may restart (<why>) but
its process (pid N) is still running …`); only once that process has exited does the
restart go ahead. Only a successful answer whose `mayRestart` is `true` restarts, the field read as
JSON is, whatever its spacing. Any other answer, an error status or a redirect
included, holds the restart whether or not the server's process is still running. The four
scripts that restart a server this way all ask, and read the answer the same way: `update.sh`, `update.ps1`, and the
one-line installers `install.sh` and `install.ps1`. A Homebrew update cannot: `brew
upgrade` stops the service itself before it finishes.

To restart it, the script asks the server to stop (`POST /api/update/exit-for-update`,
on the loopback address, with a token made for this update), so the server leaves
the way a stop does ([Stopping and restarting](reliability.md#stopping-and-restarting))
and writes what it holds. The server says `[updater] the update script asked the
server to stop for its restart; leaving through the way out`, or, for a request it
refuses, `[updater] refused a request to stop the server for an update: <why>`, where
why is `it did not come from this machine`, `no update is running`, `its token is
missing, not this update's, or already used`, or `a restart is held (…)`.

The script asks, waits, and only then forces, and says which on `[update]` lines in
`update.log` and on `/log`:

- `asked the server (pid N) to stop for the restart; waiting up to 22 s for it to exit`,
  then `the server (pid N) exited within S s of being asked to stop`, or `the server
  (pid N) was still running 22 s after it was asked to stop; forced it to stop, and
  anything it had not written is lost` (`forced it to stop (SIGKILL), …` from the
  shell scripts). The 22 s is the server's own (`EXIT_WAIT_SEC`), handed to the script
  as `STAGE_UPDATE_EXIT_WAIT_SEC`.
- A server that could not be asked is stopped at once, without the wait: `<why>;
  signalled it to stop (SIGTERM) instead` on Linux and macOS, where a signal runs the
  same way out, and `<why>; forced it to stop at once, and anything it had not written
  is lost` on Windows, where nothing does. Why is `the server is too old to be asked to
  stop (HTTP 404)`, `this server gave the update no way to ask it to stop` (an older
  server, or a script run by hand), `the server did not answer the request to stop (…)`,
  `the server says it is not running this update (HTTP 409)`, `the server refused the
  request to stop (HTTP N)` or `the server answered the request to stop without agreeing
  (HTTP N)`.
- A server that holds the restart is not stopped, and the restart is left pending:
  `restart held: the server would not stop for the update while a restart is held (HTTP
  409); the new build is installed and waits for a restart from Settings`.
- The pid is checked again just before a forced stop. One that names another process by
  then is left alone: `the server (pid N) was asked to stop, and 22 s later that pid is
  not the server this update started beside; not forcing it`.
- On Windows, once the old server has gone, the script waits up to 75 seconds
  (`COMEBACK_WAIT_SEC`, handed over as `STAGE_UPDATE_COMEBACK_WAIT_SEC`) for a new one to
  answer `/api/version` on the loopback address with another pid, and starts the
  scheduled task only if none does, so it never starts a second instance: `the server
  came back by itself (pid N) within S s of the old one stopping`, `the server did not
  come back within 75 s; started the scheduled task StageUtility`, or `the server did
  not come back within 75 s, and the scheduled task StageUtility could not be started:
  <reason>. Start it with: Start-ScheduledTask -TaskName StageUtility`, which also ends
  the script with exit status 1.

On Linux the success line may be missing: systemd stops the service's whole control
group once the server exits, the update script with it, so the asking line is the last
one written.

An update that writes nothing at all (no step, no log line, no result) for 10 minutes
is marked **stalled**: the page leaves "updating", the result says the update stopped
responding, and `[updater]` says `update STALLED at step <step> … still watching it`.
Nothing is stopped at the mark, because a healthy step can be that quiet (`npm ci`
prints nothing until it is done). The script is still watched: if it writes again,
`the update marked stalled is writing again; following it` and the page follows it
once more. Until it has exited, a new update or track switch is refused (`refused a new
update: the earlier update script (pid N) has not exited yet`). The refusal survives a
restart of the server: the script's pid is kept in `update-script.json` in the data
dir, and at boot a script still running is held (`an update script from before this
server started (pid N) is still running; new updates are refused until it exits`),
while a record whose script is gone, or that dates from before the machine last
booted, is cleared (`cleared the record of an earlier update script`). A script held
this way is watched as the server's own is, and the hard ceiling below counts its
silence from its last write, not from the restart.

At **60 minutes** of silence, the hard ceiling, the server stops the script and
everything it started (`the update has written nothing for 60 minutes, the hard
ceiling; stopping it`): `SIGTERM` to the script's process group, so git can remove its
lock files, and `SIGKILL` 5 seconds later to whatever is left (`taskkill /T /F` on
Windows).

A stop that does not take (`could not stop the update script (pid N, <how>): <why>`)
leaves the script running, so new updates stay refused. The update's result in
Settings → Advanced → Updates and the refusal both say so, with the pid. End that
process by hand, as the account the service runs as or an administrator: `kill -9
-N` (its process group) on Linux and macOS, `taskkill /PID N /T /F` or Task Manager
on Windows. The server notices it has gone, and updates start again.

A script stopped while it installs, swaps the pages in or builds can leave the checkout on the new release
with `node_modules` or `build/` incomplete. The server keeps running the old code from
memory, so nothing breaks until it restarts. Before restarting it, finish the update
by hand in the checkout, as the account the service runs as: `npm ci --include=dev &&
npm run build`, then restart from Settings → Advanced → Updates.

### The pages come built

Every release carries the pages it was built with: `web-build.tar.gz` (`build/renderer/`
and `build/servicecue/`), `web-build.txt`, one line naming the release, its commit and
that archive's SHA-256, and the line's signature
([Releases and distribution](distribution.md#what-a-release-contains)). When an update to
a release needs new pages, the script takes those instead of building them, and installs
only what the server runs (`npm ci --omit=dev`). Building is most of an update's time on a
small machine.

`scripts/fetch-web-build.ts` downloads the three files, at most 60 seconds in all and
32 MB for the archive, from the same two GitHub hosts and by the same rules as the
[signed manifest](#a-release-must-be-signed). It checks the signature, then that the line
is the one for this release and commit, then that the archive is the one the line names.
The key is that of the tree the box ran before the update, never the one that came with
the release. The archive is read whole before anything is written: only plain files and
folders under `renderer/` and `servicecue/`, no more than 128 MB unpacked, and with the
two documents and the ServiceCue page's `deploy.json` in it. It is unpacked into
`build/.web-build/`, which the server never serves, beside the pages in use.

The install comes next, and the new pages go in last, each folder with a rename: both
folders or neither. So an install that fails leaves the old pages under the server that is
still running them, and the pages that were waiting are removed. A rename that fails is
tried again for five seconds, since a scanner on Windows can hold a new file for a moment.

```
[update] checked the pages v1.33.0 was built with (59 files): web-build.txt is signed by the installed release signing key and names web-build.tar.gz
[update] npm ci --omit=dev --no-audit --no-fund
[update] using the pages v1.33.0 was built with
```

Nothing here fails an update. When the pages cannot be taken, one line says why, ending
`- building the pages here`, and the box installs the build tools and builds the release's
own source, which was verified before the move:

| Why | The line begins |
|---|---|
| The signature is not by the key of the tree the box ran before | `[update] web-build.txt.sig does not verify against the installed release signing key` |
| The signed line is for another release or commit | `[update] the signed web-build.txt names '<line>', not v1.33.0 at <commit>` |
| The archive is not the one the line names | `[update] web-build.tar.gz for v1.33.0 is not the archive its signed web-build.txt names (SHA-256 …, not …)` |
| One of the three is not on the release, or GitHub cannot be reached | `[update] could not download web-build.txt for v1.33.0 (HTTP 404)`, or another file or error |
| The downloads took longer than 60 seconds | `[update] could not download web-build.tar.gz for v1.33.0 in time (the built pages have 60 s in all)` |
| A file is over its limit | `[update] web-build.tar.gz for v1.33.0 is larger than 33554432 bytes`, or `… unpacks to more than 128 MB` |
| What came back is no such file, or an empty one | `[update] web-build.txt for v1.33.0 came back empty or unreadable (N bytes, starts '<first 40 bytes>')` |
| The archive is damaged, holds something it may not (a link, a path outside the two folders, a name twice), or has a page missing | `[update] web-build.tar.gz for v1.33.0 is …`, `… holds '<name>', which …` or `… has no renderer/app.html` |
| The pages could not be written | `[update] could not unpack the pages (ENOSPC)` |
| The pages could not be swapped in | `[update] could not put build/renderer in place (EPERM)`; when an old folder could not be put back either, the line says it is kept in `build/.web-build/old` |
| The tree the box ran before has no release signing key, or its commit is not known | `[update] the installed tree has no release signing key …`, or `the commit installed before the update is not known …` |
| The check itself failed to run | `[update] the check of the built pages (scripts/fetch-web-build.ts take) exited N without deciding`, or `… place) …` |

Pages that were checked and could not be swapped in are refused after the install, so the
log can show two: one without the build tools, then one with them for the build. An old folder
kept in `build/.web-build/old` is put back by the next update before anything else, and
`build/.web-build` is removed once an update has succeeded, whichever way it got its pages.

A release from before pages were carried says `[update] v1.31.0 is from before releases
carried their built pages - building them here`. A branch tip has no release, so it always
builds, and so does a first install.

An install that takes its pages keeps no build tools, or old ones. Before a build whose
dependencies did not change, `scripts/build-tools.ts` compares `node_modules` with
`package-lock.json` and has them installed first when they are not there: `[update]
node_modules does not have vite@8.0.0 and 210 more, which a build needs - installing the
build tools first`.

An update is run by the script already on the box, so the first update to take built pages
is the one after the update to the first release that carries them.

### After an update fails

The update script moves the checkout to the release before it installs and builds, so
a run that fails at `npm ci` or the build leaves the checkout on the new release under
a server still running the old one. On a git checkout, Settings → Advanced → Updates
reports what the server runs, the version it started with, rather than what the
checkout now names: `Running v1.31.0`, the release that failed still offered, and
`The update to v1.32.0 failed (<time>); still running v1.31.0.` with the last line of
the run's output. The notice stays until an update succeeds or the operator dismisses
it, and survives a restart: the release is recorded in `update-notices.json` in the
data dir as the update starts, and the verdict is in `update-result.json`. A server
restarted onto the half-installed release runs that release's code from source while
the pages may still be the last finished build's (`build/.built-rev`, which the update
script writes only once the install and the pages have both succeeded, does not name the commit
it runs). The panel then says `v1.32.0 did not finish installing` and `The server
restarted on v1.32.0 but its build did not finish, so these pages are still
v1.31.0's. Try again to finish the update.`, which Dismiss does not hide, and offers
**Try again**. A Try again that fails again, after a restart or not, keeps naming the
release the first attempt started from, until one succeeds. A `build/.built-rev` that
cannot be read (permissions, a directory in its place) cannot tell whether the build
finished: the check stands, and when the server runs a release whose update failed the
panel says `The server restarted on v1.32.0 but its build record could not be read, so
these pages may still be v1.31.0's. Try again to rebuild.` `[updater]` says `could not
read the record of the last finished build (build/.built-rev): <why>; no half-finished
update is reported` once.

**Try again**, which **Update now** becomes for the release that failed, runs that
release again (`[updater] trying v1.32.0 again by hand; it failed at <time>`). It is
checked as the first attempt was: the tag is fetched and its signed manifest verified
before anything is installed, and the install and build run in full, since a failed
run leaves no `build/.built-rev` ([When the reinstall and rebuild are
skipped](#when-the-reinstall-and-rebuild-are-skipped)). A second failure is reported
the same way and the release stays offered.

Whether a release is held does not depend on the run's result file: it is derived from
the record of the attempt, written before anything starts. An attempt with no result
of its own, no update script running and no finished install of its release (the
server or the machine stopped before the script reported: a power cut, a kill, a
stall mark that could not be written) is an update that did not finish: the panel
says `The update to v1.32.0 did not finish (started <time>); still running v1.31.0.`,
the schedule does not apply it, and **Try again** is offered. A release that did
install and lost only its result (running it, built in full) is not shown as failed.
Before a run starts, the last result is moved aside to `update-result.json.prev`, not
deleted, so any result there afterwards is that run's; a launch that fails before its
script starts puts it back. A result that cannot be moved aside stops the run before
anything starts (`Could not move the last update's result aside, so this update was not
started: <why>`). One that cannot be put back is said on `[updater] the last update's
result could not be put back: <why>`, and a record of the attempt that cannot be put
back either is added to the reply (`<why the launch failed> The record of the last
update could not be put back either: <why>`); the release stays held either way. A
script that started and then could not be followed is still running against its
record, so nothing is put back: `The update started but could not be followed: <why>`.
A run that names no release (a track switch whose tags could not be read) leaves the
record of the last attempt alone, so the failure before it keeps its name and its
hold.

Which release an update installs is recorded in `update-notices.json` before it
starts. While that file cannot be read, or written (a read-only or full data folder),
**Update now** and **Try again** are refused, and the schedule applies nothing: a run
that went ahead unrecorded is one whose failure nothing would hold once the file reads
again. The refusal's reply, the Updates card (in every mode) and `[updater]` all give
the same sentence, naming the file and the OS error:

- `Updates cannot start: update-notices.json in the data folder cannot be read (EACCES: permission denied). Fix that, then restart the server, and updates start again.`
- `Updates cannot start: update-notices.json in the data folder cannot be written (EACCES: permission denied). They start again once it can be.`

The error is the OS's code and short text (`EACCES: permission denied`, `ENOSPC: no
space left on device`, `EROFS: read-only file system`), never a path. `[updater]` says
it once per change, however often it is pressed, and `update-notices.json can be read
and written again; updates start as usual` once it can. A file that could not be read
needs a restart once fixed: the server refuses every save to it until then, so nothing
is written over it from what it served in its place. Whether the folder takes a write
is checked at every update check and every press; a write that fails for a reason that
check cannot see (a full disk) is tried again at the next press.

The automatic update does not apply a release whose update failed, so a build that
fails every time is not rebuilt at every scheduled hour. The first scheduled hour that
would have applied it says `[updater] not retrying v1.32.0 automatically, it failed at
<time>; Try again in Settings`, once per failure. A newer release is a different
version and follows the schedule as usual. Dismissing the notice changes neither. A
release whose update was refused before the move (a signature refused, a tag that is not
on origin) is held the same way, until someone tries it again or a newer one is out.

**A run that could not read or download is not a failure of the release**, on every
install kind. It changed nothing, its result says so (`"untried": true`), the panel
still shows that the last update failed and why, and the schedule tries the release
again at its next scheduled time: a checkout whose `git fetch` failed, a one-line
install whose release list, release, archive or published checksum could not be read
or downloaded (`install.sh`, `install.ps1`, or the download of the installer itself),
and a Homebrew run that could not refresh the tap (`brew update failed`) or found
nothing newer in it (`brew has no newer build yet`). A checksum that was read and does
not match, and a failed install, build, move or swap, are real failures and are held.
`[updater]` says why the release is tried again, once per such result: `the last update
to v1.32.0 failed before it tried anything (<the result's last line>); not held: the
schedule tries it again`.

Homebrew and one-line installs are held the same way. The server records the release
it asks for in `update-notices.json` before the run, and the script's result
(`update-result.json`, moved aside first) is that run's: `install.sh`, `install.ps1`,
the download of the installer and the Homebrew update all write it, and none names
the release. The panel shows the failure with the script's last line, Dismiss hides it,
**Try again** runs that release again, and the schedule does not apply it. A run whose
script ended without a result, and whose release is not the one the server now runs
(a power cut, a kill), did not finish, and is held the same way. A run that could not
read or download is not held (above). A failed result that names no release and is older than the
release the install runs (written before its version file was, which is the case after
`brew upgrade`, `stage-upgrade` or the installer run outside the app) is a run the
install has moved past, and holds nothing; one newer than that still waits, as below. A Homebrew upgrade installs the tap's version whatever was
asked: a run that reports success while the server comes back on an older release than
the one asked holds nothing, and the release asked for is applied on the schedule once
the tap has it.

#### When automatic updates wait

On every install kind the schedule applies a release only when it can read that the
release has not failed or been left unfinished here. Whatever it cannot read holds it:
nothing is applied, **Update now** and **Try again** still work, and under the
schedule the Updates card says why in one sentence. `[updater]` says the same sentence
once per change, as `auto-update waits: <sentence>` (a release that failed has its own
line, above).

| What it cannot read | The sentence | What clears it |
|---|---|---|
| The release on offer was tried here and did not install | `Automatic updates will not apply v1.32.0 again: it did not install here. Try again installs it; a newer release is applied as usual.` | Try again succeeding, or a newer release |
| The release installed here and waits for its restart | `Automatic updates wait: v1.32.0 is installed and waits for a restart.` | The restart |
| The last check could not be completed | `Automatic updates wait until a check completes.` | A check that completes |
| `update-notices.json` was found corrupt and set aside | `Automatic updates wait: the record of past updates was found corrupt and set aside. The next update you start here resumes them.` | The next update started here that names a release; a restart does not |
| `update-notices.json` is missing, and a copy of it set aside as corrupt (`update-notices.json.corrupt-*`) is beside it | `Automatic updates wait: update-notices.json is missing and only a copy set aside as corrupt is left beside it, so past updates here are not known. The next update you start here resumes them.` | The next update started here that names a release |
| `update-notices.json` cannot be read, or written | `Updates cannot start: update-notices.json in the data folder cannot be read (<error>). …` (above) | Fixing it (and, for a read, restarting); Update now and Try again are refused until then |
| A failed result names no release (its record was deleted) | `Automatic updates wait: the last update's result names no release. The next update you start here resumes them.` | The next update started here |
| On a checkout, whether the last build finished (`git rev-parse HEAD`, or `build/.built-rev` unreadable) | `Automatic updates wait: whether the last build finished cannot be read. They resume once it can; an update you start here writes that record again when its install and build finish.` | A check that can read it |

The schedule decides on the status its hourly check read, then announces the release,
looks at the checkout and checks that the data folder takes the update record before it
starts. A scheduled run asks the hold again after the last of those steps, just before
it records the run and starts it, and is not applied if anything now holds it or the
release on offer changed: `[updater] The scheduled update to v1.32.0 was not applied:
<sentence>`.
A record of past updates that is missing while a copy of it set aside as corrupt lies
beside it is no fresh install (the copy was set aside and its "lost" mark could not be
written, a full disk say): the schedule waits until an update started here records a
release, and `[updater]` says so once. The mark is written into the record at the first
write that lands, so a record written again meanwhile (the announcement of a release,
What's new) keeps it, through a restart too. A record on disk beside an old corrupt copy
is not held. A "lost" mark that cannot be written (a full disk) is said as the record
that cannot be written (`Updates cannot start: update-notices.json in the data folder
cannot be written (ENOSPC: no space left on device). They start again once it can
be.`): the schedule waits, the check still completes and offers the release, and
**Update now** writes the record once the disk takes it. An install folder with no
`.git` is never asked git whether it is a checkout, so a packaged install updates
whatever its git does.

A packaged install knows a release finished installing when the release it runs is the
one its folder names (`VERSION`, or `package.json`'s version): each release is unpacked
into a folder of its own (a new keg, or a release folder the install then points at), so
the folder the server started from holds the whole release. A `VERSION` that cannot be
read holds nothing: updates are offered and applied as usual, and `[updater]` says so
once: `could not read which release this install folder holds (VERSION): <why>; updates
go ahead as if it holds the release running`.

A restart onto a release whose build did not finish runs its code, but has not
installed it: the release stays held until a build of it finishes. A HEAD that git
cannot name is said once, `[updater] could not read which commit the checkout is on
(git rev-parse HEAD): <why>; whether its build finished is not known`. The build record
is read before anything on the network, so a server started offline still knows
whether the release it runs finished building, and an installed release is never shown
as failed for want of a check, and knows the track it follows, so **Update now** and
**Try again** still start and the update says why it could not reach the remote. A
checkout git cannot answer for at all (`git rev-parse --show-toplevel` failing for any
reason but "not a git repository") is not read as a packaged install: the check is not
completed, and an update is refused with `Could not tell whether this install is a git
checkout (git rev-parse --show-toplevel): <why>`. An install with no record and no
result at all has nothing that failed here, and the schedule applies as usual; a record
and a result both deleted by hand read the same way, as a fresh install.

### Automatic updates

Settings → Advanced → Updates can install a new release on its own: **Install**
applies it and leaves the restart to the operator, **Install + restart** does
both. (A Homebrew install has no **Install**: an update there restarts the server
when it installs, [as brew requires](homebrew.md#upgrading-from-the-terminal).)
Either runs only at the chosen hour (and day, if one is set) in the app's
time zone, never while a service is under way, as [the update lock](#the-update-lock)
decides it, and never inside a service window: the time around a rehearsal or
service worked out from the plans it last read ([Winding down between services](reliability.md#winding-down-between-services)),
the same window the Mac helpers' updates and the public page's deploy wait out. That
covers the countdown before a service and the gap between two, when Planning Center
reports nothing live. A scheduled hour that falls in a window, or that a service
is still under way at, leaves the update owed: it applies at the first hourly check
with neither, rather than waiting a week for a schedule that may fall in a window
every time (*Sunday 03:00* with a Thursday rehearsal) or losing the slot a service
ran over. A release whose update failed is never applied on its own ([After an update
fails](#after-an-update-fails)), and nothing is applied while a check cannot be completed
([A release must be signed](#a-release-must-be-signed)). The log says when it becomes owed, again if what holds it changes, and
when it applies late, and the Updates card says, under the schedule, when
the first scheduled time in the coming seven days (civil days in the app time zone) falls inside a window and when that window closes. An owed
update is dropped when updates go manual, when the day or hour changes (the new
schedule decides), when nothing is behind any more, and by a restart, after which the next scheduled hour decides again. With Planning Center set up, a service state
that is not known holds the update as a service under way would: before the first
read after the server starts (its credentials not yet loaded included), and while
any of its reads fail (a plan's times, or the live state of the plan followed). That
hold lasts 30 minutes from the start or from the last time the state was known,
whichever is later; a read that succeeds while another still fails does not restart
it; past it, an unknown state is taken as nothing live, and the
update applies. The first update or restart to find the hold run out says so, once
for each stretch of not knowing: `[updater] service state unknown for 30 min (…);
updates and restarts go ahead`. The same 30 minutes hold the Mac helpers' updates
and the public ServiceCue page's deploy. A service Planning Center last read as live, or a recorder still open,
holds whatever the time. A plan, or a service
type's plan list, that could not be read keeps the window its last good read gave,
while that window is still to come: a failed read an hour before a service does not
open the way to a restart. A plan never read adds no window.

### The machines that show screens follow

A Mac running the output helper, and a Windows kiosk, carry software of their own
that the server's update does not replace: the helper app, and the kiosk's launcher.
Each runs an updater that asks the server every five minutes and installs what the
server runs, never during a service on a Mac (whose helper restarts for about three
seconds), so updating the server is the whole job:
[Keeping the helper on the server's version](../kiosk-devices.md#keeping-the-helper-on-the-servers-version).
A machine installed before 1.27.0 needs its installer run once more to get the
updater. Settings → Advanced → Updates → *Update Mac output helpers and Windows kiosks
with this server* turns it off.

### The update lock

While Planning Center reports the service running, or any recorder is open (SPL,
attendance, service history), a service is under way and `GET /api/update/lock`
reports `active` with the reasons. Running is what the recorders themselves go by:
in one of the plan's items, and not parked on one past its **SERVICE END** header.
The countdown Planning Center shows before a service is not one: every plan with a
service time reports it, days ahead. A recorder still open after Planning Center
leaves its last item keeps the lock until its record closes, on the next live
reading. While Planning Center cannot be reached, its last reading, and any record
left open, count only until 12 hours after that service's start: a failing read is
not evidence the service stopped, nor that one is still going hours later. A record
left open with no reading at all, because the plan was unfollowed or Planning
Center's credentials were cleared mid-service, does not count on that reading's
account: nothing would ever close it. Any open record whose reading no longer counts
(more than 12 hours past the start, or no reading at all) still holds the lock
while its recorder ticked within the last 10
minutes, the gap that separates one service from the next, with the reason "A
recording was active within the last 10 minutes"; one nothing has ticked for 10
minutes holds nothing, so an orphaned record never holds updates for good. Ticks are
counted from the server's start, so after a restart a record that is open and not
yet ticked is not held this way. The 30 minutes below hold it while the service
state is not known, and the first reading after that brings the ordinary rule: an
open record counts while there is a reading to close it by. A switch to another plan is not that: until the plan switched to is read,
the update lock keeps whether the plan left was running (in an item, and not past
its **SERVICE END** header) and its anchor time (the service's start, or the live
item's start when the plan has none), and nothing else of that reading. Within the
same 12 hours of that time it still names "A PCO service is live" and still counts
its open records; with neither time it counts until it is cleared. With Planning Center set up, the lock is also `active` while the service
state is not known (just after the server starts, and while its reads fail), with
the reason "A PCO service, if one is live (Planning Center's service times or live state have not been read since the server started, or a read of them is failing)": a restart then cannot tell whether
it would interrupt a service. That lasts at most 30 minutes from the start or the
last time the state was known, whichever is later; past it, a restart or update goes ahead and
says so on `[updater]`, as above. The same check holds the [automatic update](#automatic-updates), the
[Mac helpers' updates](../kiosk-devices.md#keeping-the-helper-on-the-servers-version)
and the [public ServiceCue page's](servicecue-on-the-web.md#keeping-it-up-to-date)
update, whose **Update the page now** has the same override. Every
control that would restart the server — **Update now**, **Restart**, the update
**track switch**, the **Restart now** on a deferred update, and restoring a config
backup (**Upload & restore** or a saved snapshot's **Recall**) — is guarded, and
Advanced prints the reasons above the update controls.

Guarded is not disabled. A live service can go wrong and the operator may need to
restart in the middle of one, so each control still opens a confirm dialog whose
only way forward is an explicit override. `POST /api/update/apply`,
`/api/update/track`, `/api/update/restart`, `/api/config/import` and
`/api/config/snapshots/:id/recall` enforce that on the server too,
refusing with `409 locked` and the reasons unless the body carries
`override: true`. A refusal and an override are each logged on
`[updater]`, once, with the reasons; an override's line also names the recorders with a record open. The
dialog sends the override only once it has been confirmed; a lock that began after
the page read it is refused by the server, and the dialog asks then. A restore asks
only then: its own confirm comes first, and a service under way is a second
question.

A lock that could not be read counts as held for the two restart controls:
Advanced says it couldn't read the lock, both take the guarded look, and pressing
one asks first. **Update now** and the track switch keep the server's `409` as
their check. The failed read is logged on the `[updater]` tag.

What the lock changes is how the controls read: an amber lock in place of the
action's own icon, a label saying that pressing it now is an override, and — for
the two that are normally the accent primary — a drop to the secondary weight.
The guarded look follows being **pressable**, so a control its own rules have
already disabled (mid-update, nothing to install, the track already selected)
keeps its plain label: it cannot reach the override, so it does not offer one.

### When the reinstall and rebuild are skipped

The pages, `npm ci` and the build are only fetched or run when they are actually needed; a
backend-only update just restarts, because the backend runs via tsx. When the
[pages came built](#the-pages-come-built), a lockfile change that touches build tools alone
installs nothing either: `[update] only build tools changed, and the pages came built —
skipping npm ci`.

What is needed is judged against the commit the last install and build finished on,
recorded in `build/.built-rev`. An update that installs or builds removes the record
first and writes it again only once the install has succeeded and the pages are in place,
taken or built, so a failed `npm ci` or build
leaves none, and the next attempt reinstalls and rebuilds whatever commit it lands on,
rather than finding nothing changed and restarting onto a tree that never built. A checkout
with no record (one last updated by an older release, or whose `build/` was removed)
reinstalls and rebuilds once: `[update] no record of a finished install and build
(build/.built-rev) - reinstalling and rebuilding`. So does one whose record names a
commit it does not have, or whose diff against it fails (`[update] git diff <from> <to>
failed - reinstalling and rebuilding`). A record that cannot be written says `[update]
could not record <commit> as installed and built`, and the next update does the work.

That decision compares the **content** of `package.json` and `package-lock.json` at
each revision, with the root version removed (`scripts/manifest-changed.ts`), rather
than matching filenames. Every release carries the workflow's own version bump, which
rewrites both manifests without changing a single dependency:

```
chore(release): v1.9.2-beta.2 [skip ci]
  package.json      | 2 +-
  package-lock.json | 4 ++--
```

A filename rule fires on that every time, so the skip never happened. Anything
unreadable or unparseable is treated as changed, so an unknown state does the work
rather than skipping it.

Which files count is one list, `scripts/build-inputs.ts`, used by both update scripts:
the interface (`renderer/`, `main/`, `public/`, the HTML documents, the Vite, Tailwind,
PostCSS and TypeScript config, but not `tsconfig.tooling.json`, which only type-checks
the tooling) and the public ServiceCue page's Worker source and config.

A checkout with no `build/servicecue/deploy.json` reinstalls and rebuilds on the next
update whatever changed, unless `build/servicecue.failed` says the last build failed to
make it on the commit that build finished on: then only a change to a build input rebuilds
([the marker](servicecue-on-the-web.md#the-copy-every-build-prepares)).

These helpers are TypeScript that the update scripts run with the `node` on `PATH`, which
must be Node 24 or later to strip the types. A helper that cannot run counts as an
unreadable answer, and the run log says so: `[update] manifest-changed.ts exited N -
reinstalling and rebuilding`, or `[update] build-inputs.ts exited N - rebuilding`.

### Coming in the next release

With an update waiting, the panel lists the pending commits under **Coming in
vX.Y.Z** (**Coming in the next update** on a track with no release tags),
filtered to what an operator could actually
notice (`changelog.ts`). Types that change nothing an operator could notice — `chore`,
`ci`, `build`, `docs`, `test`, `refactor`, and the legacy `style` — are dropped unless marked breaking (`!`), along
with merge commits and the release workflow's own `chore(release): vX.Y.Z [skip ci]`
bump. A `feat`, `add`, `fix`, `perf` or `polish` scoped to the project's own tooling (`ci`, `dx`, `release`, `test`) is dropped too, unless breaking. A `revert` is kept whole: the word is the meaning. Without that filter the
commonest thing on offer was an update whose only listed change was the version
number being written down.

A subject that does not parse as a conventional commit is kept rather than dropped:
an unrecognised line is more likely to be a real change than something to hide. When
nothing survives the filter the panel is hidden entirely, rather than showing a
heading over an empty list.

### Why the banner can stay quiet while `behind` is not zero

Two counts are tracked. `behind` is the literal git distance to upstream;
`behindUserFacing` is how much of it an operator would notice, filtered the same way
the changelog is. The banner reads the second.

They differ constantly, because the release workflow pushes its own
`chore(release): vX.Y.Z [skip ci]` commit *after* the merge that triggered it — so
every release leaves exactly one of those trailing behind a machine that has already
updated. Announcing that as "1 update available" is how a banner gets ignored. The
version line says a bump is pending, and **Update now** still applies it.

### Progress reconciliation across the restart

Because a successful update restarts the server, the settings page's SSE socket
drops and reconnects. `update:status` **hydrates on every SSE (re)connect**
(`event-stream.ts`), so the reconnecting page immediately sees the finished
state — it can't get stuck on the last-seen step. Two independent signals then
reload the page onto the new assets (guarded so only one fires):

- `server:hello` carrying a new code version, and
- `update:status` returning to a non-`updating` phase with no error and a
  result that did not fail. A failed run clears the wait instead, and the panel
  shows the failure.

A page that started no update, or whose run was marked stalled and finished after
all, is not reloaded under the operator. When the server's version differs from
the one the page was served by, it shows `This page is from an earlier version of
the server. Reload to use the version now running.` with a **Reload** button, once,
until it is reloaded. Displays reload themselves.

## The /log page

`/log` shows the server's recent console output — an in-memory ring buffer
(`log-buffer.ts`, last 10,000 lines). It's LAN-open by default; set
`STAGE_UTILITY_LOG_TOKEN` to require `?token=…`.

Every `console.log`, `info`, `warn` and `error` call is one line, on `/log`, in `server.log` and on the server's
own stdout alike. A control character in what was logged (a newline, a carriage
return, a terminal escape) is written as a visible escape such as `\n` or
`\x1b`, so a device name or a plan title cannot forge a line, and a stack trace
reads as one line with `\n` between its frames. Arguments are joined with a
space and an object is written as JSON; a `%s` is never substituted. One message is held to 8 KiB: a longer one is cut and ends `… [cut: N characters in all]`.

`/logs` is an alias: it redirects to `/log`, carrying the query string across, so
a token typed against either spelling works. `/log` is the canonical URL and is
what the app itself links to. Both are reserved, so neither can be taken as a
display slug.

`/logs` was a legal display slug before it became this alias. A display already
holding it is renamed at the next start — see
[Friendly URLs](../display-urls.md#friendly-urls) — and the change is logged
under `[slug-migration]`.

The token gate covers `/log`, `/logs` and `/api/log` alike. A 401 on any of them
means the token is missing or wrong, not that the server is down. An unauthorised
`/logs` answers 401 rather than redirecting, so a client that does not follow
redirects cannot read the refusal as an open page.

### What the page shows

A health strip across the top, then the lines.

The strip is state, not text scraped from the log: the running version, uptime,
the time zone every timestamp is drawn in, how many warnings and errors the
buffer holds, and one chip per **configured** integration with its connection
state and message, worst first. Integrations nobody has set up are left out.
This matters because a connection that has been retrying for days is mostly
silent by design (see [Connection outages](#connection-outages)), so the log alone
cannot tell you a box is unreachable right now.

One further chip, when Planning Center has answered at least once: **PCO quota**,
the requests used against the limit PCO reported on its last response
(`PCO quota 48/100 per 20s`). It turns amber and reads "holding back" once Stage
is deliberately slowing itself down. See
[Rate limits](../integrations/planning-center.md#rate-limits).

The lines carry a date heading whenever the date changes, a source dropdown built
from the `[tag]` each line opens with, a level filter, a text filter, and copy and
download buttons. Only the newest 2,000 matching lines are drawn; filtering still
runs over all of them, and the count says so.

Timestamps are drawn in the **app time zone** (Settings → Advanced → General), which the
header names. Not the server's UTC and not the viewer's browser zone: a log is
read against a service that happened at a wall-clock time in the building.

### Connection outages

The integrations that hold a connection or poll for one (OBS, ProPresenter,
ProVideoPlayer, REAPER, RossTalk, Smaart and Ross TSL on the LAN; Resi, Scores
and YouTube over the internet) log an outage on one rule:

- The first failure of an outage is a warning: `[reaper] Can't reach
  192.168.1.50:8080 — … — backing off quietly`.
- The same failure again is not logged. A different failure inside the same
  outage (refused, then timing out) is.
- An attempt that fails before it reaches the device, such as an address the
  connection library refuses, takes the same path:
  `[smaart] the connection attempt failed before it started (…) — backing off quietly`.
- An outage that goes on is reminded every 15 minutes, with
  `— still failing after N attempts (M min)` on the end of the line.
- A recovery is logged once no failure has followed it for two minutes:
  `[reaper] reachable again after N failed attempts (M min)`. Integrations that
  poll slower wait longer: four minutes for Resi, ten for YouTube, an hour for
  Scores. A box that answers and fails in turn inside that window stays one
  outage, so a flapping device writes one line rather than one per flap.
- Starting an integration again, which saving its settings does, starts a fresh
  outage, so the first failure after a save is logged again. ProPresenter is
  started again only when its host or port changes.
- Background work an integration starts without waiting for it (ProdCom's
  silence check, refused-upgrade probe and channel refresh) says a failure once
  per distinct reason, with the same 15-minute reminder:
  `[prodcom] channel refresh failed: <reason>`.

### Log tags

A tag is the `[name]` every line opens with — what the source dropdown filters
on. Server code writes its own tag straight into `console.log`/`warn`/`error`.
Browser code carries one too: a failed read or action calls `logToServer(tag,
message)` (or the `useFailedReads` hook that wraps it), and the line reaches
`/log` exactly like a server line, `[tag] message`. A tag whose only work is a
subsystem's own bookkeeping — nothing an operator would search for — is marked
as such rather than given a doc link it doesn't need.

Most failures the app toasts for a caught error (a save refused, a toggle that
did not take, a copy that did not copy) also writes a line, through one helper
(`reportFailure` for a toast and a line, `logFailure` beside a toast with its own
wording), so the toast that was gone in four seconds is still on `/log`. The line
names the action and the reason, with an id where there is one, and never a token or secret. The Advanced and Service history pages, mic slots and the integration dialogs do not all write one yet.

A `BUG:` line is the app reporting a mistake in its own code, not in your setup:
the request still went to the right place, and the line names only origins, never
a path or a credential. If you see one, report it.

| Tag | What writes it |
|---|---|
| `[action]` | A control's or Companion press refused by the action registry, and why: [Actions](../automation.md#actions) |
| `[app-paths]` | Recovering (or failing to recover) config from a legacy data-directory name across an upgrade, and each file the data directory already held that was kept rather than copied over (`kept … already in …`). `secrets.bin` and `encryption.key` are copied as a pair or not at all (`did not copy …`), since each only works with its own partner. The copy is staged and moved into place with `settings.json` last, so one that fails part-way puts nothing in the data directory and says `the next start tries again`, which it does even though that start, running on an empty data directory, wrote its own `settings.json`, `slots.json` and `encryption.key`. Each file the legacy directory also holds that the data directory did not hold before the first try is kept as `<name>.unused-…` (`was made after a migration that did not finish`) so the legacy one can come in |
| `[app-root]` | An ignored or unusable `STAGE_UTILITY_ROOT` override: [Environment](install-and-config.md#environment) |
| `[archive]` | A data-archive read, write or import failure: [Data archive](../data-archive.md). An archive refused at inspect or import (`refused an archive: …`): too many files or files its directory does not list, too large or too tightly packed once unpacked, or something in it that would corrupt a store, naming the file, service and field. A scratch folder an earlier import left behind (a power cut mid-import) removed by the next one (`removed archive-import-…`), or one that could not be removed and is tried again by the next import; an archive that could not be unpacked into that folder (`could not unpack the archive to its scratch folder: …`, a full or unwritable disk), answered 503. A record stored as it came although a field is not what the store keeps, on import (`import: … is written as it is, though …`) and on download (`export: …`, with the file-count and byte caps an import of it would hit), and attendance samples a merge left out because they were not readings; on a merge, items taken from an archive recorded under another primary metric that never read this record's (`never read <metric>, this record's primary metric`), and item time corrections it did not apply (`import into <service>: N item time correction(s) were not applied (<corrections>): the run was gone after the merge, the correction did not fit the run it would land on, or this machine has its own correction for it.`), or, for a service it did not merge (one new here, a replaced one) or once it closed a record (`import into <service>: N item time correction(s) were not applied (<corrections>): the correction does not fit the record as it was imported.`), this machine's own it removed (`import into <service>: N of this machine's own item time correction(s) no longer fit the imported record and were removed (<corrections>); re-enter them in Edit times if they still apply.`), and a check it could not finish (`import into <service>: could not check its item time corrections against its closed window: <why>`). On these lines (the import's two, and History's merge and rebuild lines in the `[history]` row) `<corrections>` names each as `"<item title>" <itemId>#<n>: start <time>, end <time>`: the title cut at 60 characters, `<n>` the item's position in the record the correction was made on, before the merge or import (for a merge's source correction, a record the merge then deletes), and the times it set, on the app time zone's clock with the date in front when it is not the service's own day. The title and the times tell a reprise from the first run of the same item. The first five are named in full, then `; and N more`; every one is in the reply. A raw CSV passed over because it could not be read or stopped taking rows, once per file, with recording going on in the next file: [When a recorded file cannot be read](reliability.md#when-a-recorded-file-cannot-be-read); a write to a raw CSV that has been out for 30 seconds, once for that write (`<folder>: a write to spl.csv has not answered for 30 s. …`), and how long it took when it answers (`<folder>: the write to spl.csv answered after N s.`), with every other service recorded and closed meanwhile: the same section; the incomplete last line an interrupted write left in a raw CSV, cut off before the next row is appended (`dropped N byte(s) of a line an interrupted write left incomplete`): [What it keeps](../data-archive.md#what-it-keeps); rows held by a History merge or an import: the next row; an import that converted this box's attendance to raw counts to join a recording with no start count: [Attendance and history](../features/attendance-and-history.md); browser-side, the Data archive panel failing to read or import an archive (a reply that is not JSON, or no answer in five minutes, reads as such rather than as a parse error) |
| `[archive]` (merges) | What a History merge did with the raw files ([Editing a recording in History](../data-archive.md#editing-a-recording-in-history)): each file's old and new name (`merge <a> -> <t>: moved spl.csv to spl.101.csv, …`); the source's folder kept because it holds a file the merge does not know (`left its folder in place, as it holds …`); a merge refused because the target has every row of a file already, with the files (`was refused: every row of …`: [what to do](../data-archive.md#rows-already-in-both)). For one that [stopped part-way](../data-archive.md#a-merge-that-stopped-part-way): on start, that it has to be finished and why its last try stopped (`a merge of <a> into <t> stopped part-way. Press Merge again in History to finish it.`); one that nobody can finish, as one side has no record any more (`cannot be finished …`), or that it could not tell (`stays part-way: …`); and each time `history-merges.json` could not be saved: a merge that moved nothing and is still locked (`its mark could not be taken off, so press Merge again`), one that is done (`done, but its mark could not be saved as finished`), or a reason not kept. A `[data-store]` line says so when the file could not be read. For an import of an archive from before a merge ([Files set aside](../data-archive.md#files-set-aside)): each merged-in file it takes out of a service (`import: setting <file> aside as …`) or leaves (`import: left <file> where it is …`), each file of a deleted recording it takes out, which may be the only copy of some readings (`import: setting <file> aside as …/only-copy.<name>, left here by a service with no record: …`), and a service it could not finish, with why (`<service> is not finished, so its records are as they were; import the archive again: …`). For a numbered file an import has no need of, as another holds its rows, which one (`import: did not write <file>: every row of it is in <service> here already.`). On start, for rows [kept at the last shutdown](../data-archive.md#what-it-keeps) whose recording has been merged away since, where they are written (`<a> was merged into <t>, so its rows left from the last shutdown go there.`), or that this could not be read and they wait for the next start (`<a>: whether it was merged away could not be read …`) |
| `[archive]` (holds) | Rows recorded while a History merge or an archive import held their service's folder, and what became of them ([What it keeps](../data-archive.md#what-it-keeps)): written when it let go (`writing N row(s) recorded while a merge or import held it`, with how long the oldest waited and, after a merge, the folder they went into); a hold still open, every 30 seconds, with how many rows are waiting (`has been held by a merge or import for N s; … None is dropped`); a merge or import stopped at its deadline, 8 seconds for a merge from the front of the History edits' queue and 60 for each service of an import (`are written now. The merge was stopped: …`), or a merge whose own checks took past its deadline (`could not start in time, so it was not started`), and anything a stopped one failed with after (`a merge or import that was stopped then failed`); a service that came live on one a stuck merge held past its deadline, recording again (`a recording started on …`); a Baptisms lane read that stopped waiting for its service's rows (`a read waited 2000 ms for rows still being written`); and on a stop or restart, the rows a merge or import that will not finish after 3 seconds still held being written (`on the way out: N folder(s) still held …`), what landed (`on the way out: wrote N row(s) recorded while a merge or import held K folder(s), in S s.`), rows that could not be written beside a file being replaced, and rows not confirmed written when the way out stopped waiting, with the real seconds waited, why, and each folder (`on the way out: wrote N of M row(s) recorded while a merge or import held K folder(s); the other M-N were not confirmed written after S s<why>: <folder> (n).`, with `, and N other row(s) queued,` after `the other M-N` when rows recorded outside a hold were not confirmed either; `on the way out: N row(s) queued were not confirmed written after S s<why>: …` when nothing was held). `<why>` is ` with no progress` (no row landed for 5 seconds), `, the longest the way out waits for them` (12 seconds), `: the disk refused them, as the lines above say` (each refusal has its own line above), `: a merge or import that began on the way out holds them`, `: recorded as the way out finished`, or for a mix of these `: N refused by the disk, as the lines above say, N still being written with no progress, N held by a merge or import that began on the way out` (`… when the way out stopped waiting` or `… as the way out finished` in place of `with no progress`); those rows kept for the next start (`keeping the N row(s) not confirmed written in archive-exit-rows.jsonl`) or, when even that failed, lost (`could not be written either, so those rows are lost`); a step of the way out that threw (`on the way out: writing the rows failed: …`, `on the way out: keeping the rows not written failed: …`), after which what was not on disk is still kept and a stop exits 1; a reader told that held rows were written whose own code threw (`<folder>: telling a reader that rows a hold kept back were written failed: …`), which stops neither the writes, nor the merge or import (its reply names the service, and the History page or Data archive panel says a page may be out of date), nor the way out, and on the way out makes a stop exit 1; and on the next start, what was written from that file (`recovered N row(s) left from the last shutdown`, with how many were already on disk), rows it could not write yet, which alone stay in the file (`… is kept and tried again on the next start`), a service's files it could not sync, so that its rows stay too (`could not be synced to disk`), rows for a service folder that was there when they were kept and is gone now, not written (`<folder>: N row(s) left from the last shutdown were not written: the folder was there when they were kept and is gone now (merged away or deleted since).`), and lines it could not read or rows for a gone folder, those lines alone then set aside (`archive-exit-rows.jsonl: N line(s) could not be read and were not written; they are kept in archive-exit-rows.unreadable-<time>.jsonl.`, or `N row(s) for a folder that is gone were not written; they are kept in archive-exit-rows.no-folder-<time>.jsonl.`, both joined by `; ` when both happened), and a file that could not be rewritten, set aside or removed after its rows were written (`… the next start reads it again and writes none twice that is still in its own folder`) |
| `[atomic-write]` | A directory that could not be flushed after a write (a filesystem that does not flush directories, or one the service cannot read), once per error code: the write landed, but a power cut soon after it could undo it: [When a save fails after its file landed](reliability.md#when-a-save-fails-after-its-file-landed) |
| `[attachment-cache]` | Plan attachments cached from Planning Center: prunes, and fetch/redirect/size refusals; a file that will not download is one line per outage naming the file, its attachment id and why, a reminder if it keeps failing, and one when it downloads again: [Plan files](../integrations/planning-center.md#plan-files) |
| `[attendance-history]` | The attendance records, one file per service: the one-time split of the old single file, and a record, the folder or the old file that could not be read (left as it is), with a save for that service held beside it: [When a recorded file cannot be read](reliability.md#when-a-recorded-file-cannot-be-read) |
| `[attendance-recorder]` | The attendance-trend recorder's debounced save failing to persist, and a closed record that could not be saved, held and retried until it is: [When a recorded service cannot be saved](reliability.md#when-a-recorded-service-cannot-be-saved). Also the arrival counts taken after a service stopped, moved to the next service's record when it opens, and moved back when the service resumes (a next-service record the split made and that then holds nothing is removed, on a `[service-recorder]` line), counts left where they are because the record they would leave holds attendance joined without aligning, and arrival counts a resumed next-service record held from before the stop, which stay in it: [Back-to-back services on one plan](../features/attendance-and-history.md#back-to-back-services-on-one-plan). Also a History edit made during a service's post-service taper, refused or failed ones too: the recorder takes the record back and keeps sampling it to the taper's end (`the taper carries on after a History edit, with N min left`), or says why it did not (`the taper was not picked back up after a History edit: it is over`, or `: the recorder holds another record`, or `no attendance record to pick the taper back up after a History edit, so it is not sampled any more`, or `could not read the record back after a History edit, so its taper is not sampled any more` with the cause, on which the edit's reply carries a `taperNotResumed` note that the change was saved); a History delete or merge ends the taper (`a History delete ended the taper with N min left`): [Ramp and taper](../features/attendance-and-history.md#ramp-and-taper) |
| `[automation]` | An `automation-rules.json` entry that is not a rule with a text id (a hand edit), named with its place and left out of the rules, kept in the file by every save ([An entry a store cannot use](reliability.md#an-entry-a-store-cannot-use)); rules added, changed, removed, saved with issues, failing to fire, or run by hand from a Run button (who ran it, and what came of it); a Companion signal removed because no rule sets it any more, or that could not be; a rule removed or switched off whose save failed, so it stays out of service until a restart unless it is saved once the disk takes a write, and that later save landing or failing ([When a target or rule will not save](reliability.md#when-a-target-or-rule-will-not-save)); a rule whose Button a layout save took away (`belongs to a button that is gone`, the rule kept); the once-per-service record: entries that are not a rule and a service skipped at start (`once-per-service record: N unreadable entries skipped`), a rule's run that could not be saved to it, or a removed rule's entry that could not be dropped ([A rule](../automation.md#a-rule)); settings that could not be saved, a disarm or simulate-on applied now and written with the next settings save that lands; on the browser, the registry, the rules, the Activity log or the access tokens failing to load, once per failure (`could not load the automation rules: <why>`): [Automation](../automation.md#the-page); browser-side, a cue that could not be listed or deleted |
| `[automation-log]` | The Activity log itself failing to persist an entry to disk |
| `[boards]` | Slot boards created, renamed, given a column width (one over 48 inches from a screen's or widget's old layout held to 48), duplicated, copied into, or deleted (with the screens and widgets that now show something else), a screen pointed at another board, a save across boards, and one refused with nothing written, naming the board: [Slots](../reference/data-model.md#slots) |
| `[backup]` | The scheduled automatic backup writing, or failing, or unable to remove older copies after writing, or waiting for the next check because a config restore is landing; when a failed one is tried again (`is tried again at …`); one waiting for a service or its window, still waiting a day late, or running late because it has waited long enough (`the scheduled backup due at … waits: …`, `… is a day late and still waits: …`, `… late, so it runs now: …`), each said once: [Automatic backups](reliability.md#automatic-backups) |
| `[baptism]` | Session-store eviction at the cap, sessions stored more than once under one id, auto-start/arm decisions, raw-event failures; on the browser, a Baptisms card read or delete failing: [Baptisms](../features/servicecue-and-baptisms.md#logging); browser-side, a baptism trigger or timer action that failed, a rebuild that failed, and a report that did not copy |
| `[baptism-lane]` | The Session chart's server-side span data dropping a span with an unreadable boundary timestamp: [The Session chart](../features/servicecue-and-baptisms.md#the-session-chart) |
| `[baptism-replay]` | A data-archive rebuild skipping baptism rows it could not place, and why (including rows whose event this version does not write, such as a torn line): [Baptisms are merged, never replaced](../data-archive.md#baptisms-are-merged-never-replaced) |
| `[baptism-timer]` | The live timer's own persistence: debounced save failures, a save that failed or did not finish within 1.5 s at shutdown (`saving its state failed on the way out`, `… did not finish within 1.5 s`), a dismissed save-failure notice |
| `[bar-config]` | The context bar's one-time migration splitting service type out of a plan item, on the one start that needed it; a `bar-config.json` holding fields the bar does not read (a newer build's, or an item set that is not a list), kept in the file by every save until that set is saved again: [The context bar](../features/context-bar.md) |
| `[branding]` | A logo or avatar image failing to externalize to `branding-images/`; the custom tab and home-screen icon being set or removed, a custom icon whose stored file cannot be read, so the built-in one is served (once per file), and, from the browser, the Branding page failing to draw an icon or to open an image in the crop editor, and the tab failing to draw itself from the icon's art (or to recolor the logo), so the built-in icon or the plain logo shows: [Branding](../features/operator-app.md#branding); and a branding write the server refused |
| `[broadcaster]` | A subscriber's own callback throwing while handling a broadcast — internal plumbing, not an operator signal |
| `[cache-maintenance]` | The daily disk-cache prune (photos, attachments, layout images, stage plot files, the Mac output helper's cached zips, the Resi history's old days): one prune throwing, named, with the others still run; a photo or attachment cache or a Resi history that could not be listed or had files it could not delete, once per cache per run with the first error, so a cache that keeps growing says why. A file already gone is not a failure: [Under load](reliability.md#under-load) |
| `[calendar]` | The pushed month-grid view folding a refresh, or a view that could not be refreshed (once per outage with a reminder every 15 minutes, then `refreshes again after N failed attempts`): [Calendar](../integrations/planning-center.md#calendar); browser-side, a calendar picker unable to read its sources or save what a calendar shows |
| `[checklist]` | A plan in `checklist-ticks.json` whose ticks are not a list, read as none ticked and left out by the next save; a pre-service checklist tick failing to save: [Plan notes as a checklist](../integrations/planning-center.md#plan-notes-as-a-checklist); browser-side, a plan's checklist ticks failing to save or clear, and the note-category read failing |
| `[clock]` | Browser-side: the on-screen clock correcting itself by a second or more: this browser's own clock out at page load, a step forward to follow the server, or a hold back when the server reads earlier. The brackets give the reading that arrived as it moved (`pushed`, or its round trip; how old it is `here`, by this browser's own clock; how long after the last one), how the page gets its events (`poll`, `shared stream`, `own stream`) and whether it was `visible` or `hidden`, and the browser follows, cut where the line reaches 300 characters. A pushed reading that is old, after a long gap, is usually a late frame reaching a page that was held, not a clock that is out; a browser whose own clock is out, which the line at page load says, shows every reading as old (or as minus so many seconds) |
| `[companion]` | A Companion button press or export fetch, and its result; a variable named in a key's text that Companion would not answer for (drawn as written), once per outage with a reminder if it keeps failing, and the line when it reads again: [Companion](../integrations/companion.md); browser-side, a Companion cue action that failed (refresh, import, mint or revoke a token), and a copy to the clipboard that did not copy |
| `[config-snapshot]` | Building or restoring a config snapshot: a backup carrying entries a store keeps aside (`this backup carries entries nothing reads …`), and a restore taking each as it is ([An entry a store cannot use](reliability.md#an-entry-a-store-cannot-use)); a backup refused because a config file cannot be read or does not parse (the file named, never its text), a restore that failed because a config file on disk could not be read, to see where its stored credentials were entered for or before it was replaced (the file and the error; nothing changed), a live config file that does not parse, so the stored credentials the restore names in it are cleared (the file and where it broke, never its text), a restore that failed while writing (nothing changed, or rolled back with every file it had replaced put back, naming each that could not be by what it holds: the backup's version, put back but not confirmed by the disk, changed by another save meanwhile and left so, or not readable), the stored credentials a restore that did not land put back (`put back the stored credentials of …`), or kept as saved during the restore (`kept the stored credentials of …`), a saved snapshot left out of the snapshot list because it cannot be read, does not parse or has no creation date (once while it stays so; the file is kept), a restore accepted (the files and images it wrote) or refused (each file or image and the rule it broke; nothing written), a field a restore went around rather than refusing the backup (the ServiceCue layouts, landing page settings and roles: the field, the value it held, and whether it was dropped or kept for the reader to skip; a slot or a views.json entry no reader can use, kept; a slot board's name cut to one line of 80 characters, or its column width held to 48 inches; an OSC, RossTalk or wireless target's name cut to one line of 80 characters, or a host or address that is not one line of at most 253 characters dropped, the list named; a stage message text with a control character, a history milestone label that is not one line or an id this app does not mint, an automation rule name past one line of 120 characters, or a caption channel color that is not a hex color, each read as one that is (or dropped) rather than refusing the backup; a screen binding left out for an over-long device id or for repeating an earlier binding's device id or screen), files, images and `settings.json` keys a restore skipped because this build does not keep them, a timer setting in `settings.json` (the wireless meter rate, Planning Center's refresh interval) restored clamped into its range or left out at its default because it was not a number, with the field and the value it held, config files on disk a save would refuse (checked at start-up and left on disk; the store's own line says how it is used, and the same check's per-field lines come on the store's own tag, `[slots] stored …`, not as a restore), unreadable settings, id floors that could not carry forward (not a whole number from 0 to 1,000,000,000), a view left out because its id is numbered past that, stores that could not be quieted, a restore refused because another was landing or had landed and the server was restarting, because a backup was being written, or because a server that had just started was still reading Planning Center, a backup listing one store under both its old and its current file name, each stored view a restore of a backup would clean or leave out, by name and id with the field and the outcome, on one line per backup (`backup carries views.json as it is; …`), each stored credential a restore cleared because it would have gone to a new address (or its owner was removed), said once the restore lands, or once it is rolled back when the file that moved it could not be put back, a Spectera connection the backup carries no certificate for, which keeps the one this server remembers, and, once the restore lands, when a config was saved on another server, whether this server kept its own id or took the config's (`kept this server's id …` / `took the config's server id …`), screen bindings a backup carried that were not restored, and why (no `settings.json`, no server id in it, or this server kept its own id), and each screen binding released because the restore kept this server's id but brought the config's screens (`released <device> from screen <id> …`), how many stage plots venues a restore brought back unpublished and links it queued for removal (`… come back unpublished and … queued for removal …`), a live `stageplots.json` that did not parse so its links could not be carried, and a backup whose images and originals pass what a downloaded backup can restore (`this backup carries … MB …`): [Backups](reliability.md#backups), [Restoring a config snapshot](reliability.md#restoring-a-config-snapshot) |
| `[cues]` | Command-to-Companion-button pairing and state-source inference, and built-in commands: [Commands](../automation.md#commands) |
| `[data-store]` | A file that could be neither moved nor copied aside, with why (`… and could not be moved aside (<why>); starting fresh. Copy <file> somewhere safe before the next save replaces it.`), and a save before any read refused for it (`<file> was not saved: it could not be read as this store keeps it, nor moved aside, and saving would replace it`); any JSON-backed store finding its file corrupt, or holding valid JSON of a kind the store does not keep (`messages.json holds null, not an object`), moving it aside whole as `<file>.corrupt-<time>` (named on the line), or copying it there when it will not move (`… Could not be moved aside (<why>), so copied to …`), and starting fresh, and rewriting a save that landed while it did; a store file that is there but cannot be read (the errno is named), so it runs on its defaults and saves to it are refused until a restart, the file left as it is, and the same file reading again; a listener to a store's saves that threw, with the save itself having landed: [When a store file cannot be read](reliability.md#when-a-store-file-cannot-be-read) |
| `[device-manager]` | Wireless provider connections starting, stopping, or failing to disconnect, and late updates ignored from a driver that was replaced or stopped: [Wireless](../integrations/wireless.md) |
| `[displays]` | A display's reported screen size failing to record: [Size](../kiosk-devices.md#size); browser-side, a screen that could not draw a state frame (`display "<id>" view "<name>" (<kind>) failed to draw; …`, with the error), once per run of failures: the screen shows its error screen and tries again on each new frame, so it draws again without a reload once a frame can be drawn |
| `[drawer-drag]` | Browser-side: a side drawer that could not take pointer capture for a drag, so the drag drops if the pointer leaves the drawer |
| `[encryption]` | The encryption key generated on a fresh install; at startup, a key that cannot be used beside a `secrets.bin` (the key file missing, not 32 bytes or unreadable, or a `$STAGE_UTILITY_KEY` that is not 32 bytes), naming the file or variable and what to do (`… Saved secrets are unavailable: …`): the server runs on with saved secrets unset; the same for a key that does not decrypt `secrets.bin` and for a `secrets.bin` that cannot be opened (`EACCES`, `EIO`); a damaged `secrets.bin` set aside as `secrets.bin.unreadable-<time>` by the next credential save, or that save refused when it could not be; with no `secrets.bin`, such a key file moved aside as `encryption.key.invalid-<time>` and a new key generated; and a key file whose permissions could not be tightened: [When the encryption key cannot be used](reliability.md#when-the-encryption-key-cannot-be-used) |
| `[events]` | Which browser a client is: `stream started, browser: …` or `poll client started, browser: …` carries its User-Agent (cut to 120 characters, control characters escaped, `unknown` when it sent none), once per transport and browser every ten minutes rather than per connection, so a panel's browser engine shows on `/log` without a reconnecting kiosk filling it; how many SSE streams and poll-transport clients are attached, when the count changes (at most one line every 10 seconds, and always the count it settled on); a stream or poll client refused because 256 streams or 64 poll clients are already held (`event streams: refused one, …` or `poll clients: refused one, …`, the first at once and then every five minutes while it goes on, and `recovered` after); channel reports no stream or poll client claimed, dropped and counted when a later report arrives (the first line at once, then at most one a minute): [Polling transport](../display-urls.md#polling-transport), [Channels](../reference/api.md#channels) |
| `[helper-update]` | Mac output helpers and Windows kiosks following this server's version: each machine's decision when it changes (waiting and why, going ahead, up to date), what it reports it did (updated, failed and why, waiting for a login, the helper quit at the Mac, Local Network refused after an update), Update now pressed, a machine that stopped checking; when the server cannot give an installer the release signing key (`cannot give an installer the release signing key`, with why), which leaves no updater installable; and, once per signature, when the server's own `kiosk-windows.ps1` is not the launcher the release signed (`is not the launcher the release signed`), or could not be checked against it; the machine list filling (`256 machines are checking for updates; the longest-quiet ones are no longer listed`, once per filling); and a Windows kiosk answered without a launcher (`could not read kiosk-windows.ps1 to answer a Windows kiosk`). A refused signature (`signature missing`, `signature invalid`, `signature not checked`) reaches this log as the failure a machine reports: [Keeping the helper on the server's version](../kiosk-devices.md#keeping-the-helper-on-the-servers-version) |
| `[host-names]` | Browser-side: a host-name setting (Settings → Advanced) that the server refused |
| `[history]` | A change refused because a merge of that recording is part-way (`a delete of <service> was refused: …`); a merge that stopped among the raw files, with the kinds all moved and those with a file still to move (`merge of <source> into <target> stopped part-way through the raw samples: moved […], not all moved […]: …`); a History change, an archive export or an import that waited 5 seconds or more for its turn (`a merge waited 12 s behind an archive export`), or was refused while it waited, and why (`a merge was refused after waiting 31 s: …`): [Export and import](../data-archive.md#export-and-import); a time correction refused, a rebuild's outcome; a record an archive import brought in still open, closed at its last witness (`import: closed the open … record of …`), or the close failing, left for the next start; item time corrections a window edit left with no run and dropped, and those a merge did not apply (`merge of <source> into <target>: N item time correction(s) were not applied (<corrections>): the run was gone after the merge, the correction did not fit the run it would land on, or the target has its own correction for it.`), and the target's own a merge removed (`merge of <source> into <target>: N of this service's own item time correction(s) no longer fit the merged record and were removed (<corrections>); re-enter them in Edit times if they still apply.`), one that names no run in it included; the corrections a rebuild from raw left out (`<service>: a rebuild from raw removed N item time correction(s) whose run is gone or that no longer fit the rebuilt record (<corrections>); re-enter them in Edit times if they still apply.`); and, until a merge can ask, the items whose counted setting on the source a merge did not keep (`merge of <source> into <target>: the merged record does not keep the source's counted setting for <items>; set it again in Edit times if it should apply.`); a Recalculate, window edit, rebuild or merge that re-derived a record's attendance figures but left its samples as stored, and why; the Trends sound metric being set or cleared, or a saved one that is not a metric name and is ignored; a milestone with no valid date, skipped (a row with no label reads `a milestone entry with no label`), and a milestone change that could not be saved and was not kept; on the browser, History or Home cards failing to load, the Trends sound metric failing to save, and a remembered History choice that could not be saved: [Attendance and service history](../features/attendance-and-history.md) |
| `[history-edit]` | Merging one recorded service into another, including a merge that converted attendance to raw counts to join a recording with no start count, source items that never read the target's primary sound metric (`never read <metric>, the target's primary metric`), and a merge that stopped because one record could not be written: [The service page](../features/attendance-and-history.md#the-service-page) |
| `[home]` | Home's Needs attention snoozes: one set (which item, and until when: the next service, at most 7 days, or 12 hours with Planning Center not configured), one cleared by hand, snoozes cleared because they lapsed or a service started (with a count), a saved snooze file with rows that are not snoozes (a bad key, severity or expiry: skipped, named, and left on disk until the next save) or that is not a list at all (started empty), and a snooze that could not be saved (`NOT recorded`), retried until it is and then said to be on disk; on the browser, the ServiceCue roles and note-categories read behind the note-categories row failing, so the row stays out until the next plan change or visit, and the snooze list failing to re-read after a snooze that did save: [Needs attention](../features/operator-app.md#needs-attention); a stored Home layout that repeats a card id (each later copy is given a new id, stored at the next edit, and no card is dropped); a layout that could not be read back after a refused save, or a widget change that could not be applied |
| `[icons]` | Browser-side: an icon or its color that could not be saved, with the item it was for (`could not change the icon (<key>): <why>`) |
| `[integration-manager]` | A Test that passed on a switched-off integration, whose card was left plain rather than marked connected ([Test](../integrations/README.md#test)); an integration whose start at boot threw (`osc did not start: …`), its row in error while the rest start, until it is applied again and starts, or for OSC, RossTalk, wireless and video until a restart ([When an integration does not start](reliability.md#when-an-integration-does-not-start)); config-key validation; credentials migrating (or failing to migrate) out of `settings.json`; a stored credential cleared because a save changed the address it is sent to, naming the old and new address and never the value: [When a credential could not be moved out of settings.json](reliability.md#when-a-credential-could-not-be-moved-out-of-settingsjson), [Credentials](../integrations/README.md#credentials) |
| `[kiosk]` | `/enroll` answering a screen with a holding page that retries, because the screen list is unreadable (once until it reads again): [When a store file cannot be read](reliability.md#when-a-store-file-cannot-be-read); a bound device whose screen does not exist getting the holding screen (`is set up for screen … which does not exist`, once per device until it reaches a screen): [Bindings](../kiosk-devices.md#bindings-and-more-than-one-server) |
| `[kiosk-responder]` | The UDP discovery responder starting, a socket/reply error (and one on a socket already stopped, ignored), a probe whose handling failed (with the sender's address), or the device bindings unreadable, so no probe is answered until they read again; and a device that names this server but is not set up here (released, or claimed on an install since wiped) being told so, once until it is set up here again. Another server answering with this server's id (`another server at <address> … answers as this server`), once per address, and `<address> no longer answers as this server` when it stops; a duplicate-id check that could not be sent (including on a platform that refuses broadcast), once until one is: [Discovery](../kiosk-devices.md#discovery), [Bindings, and more than one server](../kiosk-devices.md#bindings-and-more-than-one-server), [Two servers with one id](../kiosk-devices.md#two-servers-with-one-id) |
| `[kiosk-presence]` | A device that is not a Mac helper output heard for the first time, or again after it aged out (its id, OS and host), whether or not anyone is on Screens; and the list reaching its 256-device limit, once per time it fills; the device secrets screens showed `/enroll` reaching the same limit, so the oldest are dropped (`device secrets are already held`), once until there is room again. A helper output logs under `[output-helper] output seen` instead: [Discovery](../kiosk-devices.md#discovery) |
| `[last-roster]` | How many saved names the slots show after a restart and when they were saved, a `last-roster.json` that is not as the server writes it (the names wait for Planning Center), and a save that failed (once per outage, then its recovery). Counts and times, never a name: [Planning Center](../integrations/planning-center.md) |
| `[last-update]` | The tail of `update.log` replayed at start-up, so the run that ended in this restart is readable: [Diagnosing a failed (or slow) update](#diagnosing-a-failed-or-slow-update) |
| `[layout]` | Browser-side: a Timer whose saved source this version does not know, read as the service instead, once per source per page: [Widgets](../reference/widgets.md) |
| `[layout-defaults]` | The once-only passes over views recorded as done without running when `settings.json` was lost beside views that exist (`settings.json was lost beside views.json's views, so the once-only passes (card grounds, the 8% card border, screen roles from views) are recorded as done without running: they would rewrite what was chosen since`), or that record failing; the one-time card cleanups on load, with a count: a translucent or older card ground folded to the current card, and an 8% card border raised to 10%: [Layout editor](../reference/layout-editor.md) |
| `[layout-editor]` | Browser-side: the layout editor's own reads (targets, commands, services, files, saved groups, the ServiceCue layouts an Embedded view's layout line reads) failing, and a saved group failing to save or delete |
| `[layout-images]` | Orphaned uploaded layout images pruned, an orphan the prune could not remove (named, with the reason), or the prune skipped because a layout store could not be read: [Under load](reliability.md#under-load) |
| `[layout-library]` | A saved layout or saved group being saved (by name), or updated or deleted (by id): bookkeeping, not an operator signal; an entry in `layout-templates.json` or `layout-groups.json` that is not an object, named and kept in the file by every save; and at start-up, an entry in `layout-templates.json` or `layout-groups.json` a restore would leave out or rename (one no reader can use, or a name that is not one line), left on disk as it is until that library is next saved |
| `[live]` | Browser-side: a live control that failed, such as Reset pacing |
| `[live-poller]` | The live read failing (a line with `the followed plan has not been read since the start, so screens connected before this keep the live state they had until a read succeeds` is one just after a restart: [Stopping and restarting](reliability.md#stopping-and-restarting)), the live-service tick failing for one integration, the work a successful read feeds throwing (once per run, then its recovery), a recorder, the baptism timer or auto-advance rejecting on a tick (once per outage, with its cause and no stack, then its recovery), the poller starting, a Planning Center read dropped because the poller restarted or stopped while it was in flight, and a live reading that landed after the operator switched plans (`a live reading for plan <id> landed after the followed plan changed: not shown, recorded or used for auto rollover`, each time; the next tick reads the plan followed now): [Winding down between services](reliability.md#winding-down-between-services) |
| `[log-buffer]` | A console line whose arguments could not be rendered (a throwing `stack` or `toString`): the line says how many arguments it had instead of being dropped |
| `[log-persist]` | `server.log` not taking a write (a full or read-only disk): the cause, once per outage, and a recovery line once writes hold again. The lines are kept in memory, up to 10,000, and written at the next flush that succeeds: [Logs across restarts](#logs-across-restarts) |
| `[messages]` | Stage messages: a `messaging.json` text that held a control character or text-direction override, read as the same text with each a space (once per read, naming each), and each one sent (to which groups, whether an alert, by whom, and the text cut to 120 characters), a send refused and why, an alert cleared and by whom, a clear refused and why (no message has the id, or a sender it cannot name; clearing an alert that is already over is a no-op and is not logged), a reply (to which message, from whom, the text) and a reply refused and why, the walk that decides which views a screen draws stopping at its 256-view cap, a group deleted and from how many screens (and, at start-up and on every save, a group id a screen holds that the config does not have, and from how many it was taken), `saved the groups but could not take deleted groups off the screens` when that step failed after the config saved, `taking unknown groups off the screens was skipped at start-up` when `messaging.json` did not read whole and a screen holds a group (the screens are left alone), a save of the groups and quick messages refused because another window changed them first, the nightly clear and how many messages it removed, `the date moved back` when the time zone moved west and today's messages were kept, the 200-a-day cap dropping the oldest (once a day), the thread failing to save, `checking the day's thread at start-up failed` and `taking unknown groups off the screens at start-up failed` (the server boots regardless), an entry of `messaging.json` no reader can use (`messaging.json's groups: skipped 1 entry(s) no reader can use, and kept them in the file as they are: entry 2 (id "…", "…"): …`, one line per list, each entry named by its place, id and name and the rule it broke, and written back by every save: [An entry a store cannot use](reliability.md#an-entry-a-store-cannot-use)), a field of it that is not a list (`left out … that break a rule`), a quick reply it lists more than once (`kept once the quick replies listed more than once`; read once and saved once), a quick message or reply kept aside past the cap that a save now holds as typed again (`…, kept aside past the cap, is a text this save holds, so it is written once`), an entry kept aside that a save makes readable, such as a second group with the id of one the save deleted (`…, kept aside until this save, reads now; it is in the config from the next read of the file`), or the file not being an object, `messages.json` holding messages, replies or fields that could not be read (a count only; the next write drops them, as the nightly clear would), and, from the browser, Settings → Messages failing to read or save the groups and quick messages, or being told they changed since the page loaded, and a console failing to send a reply. The browser-side lines are a message that would not send (`could not send that message`), a clear that failed (`could not clear that alert`), a reply that was refused or did not reach the server (`could not send that reply`), a read of the messages that failed (`could not read the stage messages`), and an alert banner that failed to draw and is hidden until the next update (`the alert banner failed to draw`). An alert running out is routine and is not logged: [Stage messages](../features/stage-messages.md) |
| `[notes]` | Browser-side: a note typed into a Notes widget that could not be saved |
| `[obs]` | Connection state, a status read OBS refused or never answered, and recording/streaming/virtual-camera transitions: [OBS](../integrations/obs.md) |
| `[osc]` | Target init, hostname resolution, and send-socket errors; an `osc-targets.json` entry with no id or config, named with its place and left out of the targets, kept in the file by every save ([An entry a store cannot use](reliability.md#an-entry-a-store-cannot-use)); a packet from a sender that would not decode and was dropped, said once per sender address; the feedback map reaching its 4096-value limit, said once; a target whose keepalive could not be sent going down and coming back, one line each per outage; targets an earlier release left switched off, which it still sent to, read as switched on (naming them, and whether they came from `osc-targets.json`, said at each start until a target is next saved, or a view import), or, on an update from 1.29.1-beta.4, kept off and saved with their mark, that save failing and running again at the next start, or waiting for a start that can read `osc-targets.json` ([OSC](../integrations/osc.md#how-it-works)); and a target removed or switched off whose save failed, so it stays out of service until a restart unless it is saved once the disk takes a write, and that later save landing or failing ([When a target or rule will not save](reliability.md#when-a-target-or-rule-will-not-save)): [OSC](../integrations/osc.md); browser-side, an OSC target that could not be saved, added or removed, and an OSC button that did not send |
| `[output-helper]` | A Mac's output heard for the first time (its id, kind and name), claimed (which screen it now shows, and any device it displaced) or released; a bound output showing `/enroll` a token other than the one pinned (`showed a token other than the one pinned for screen …`, once until it matches again, is released or is set up: its token was replaced on the Mac, and it is set up again by releasing it and setting it up, see [Mac output helper](../kiosk-devices.md#mac-output-helper)); a DeckLink output **struggling** (three reports running with frames dropped or 5% or more repeated) and **recovered**; an output that **stopped reporting health**; an output **switched on or off** from Screens, or **on its Mac** (the helper's own switch); and a switch Screens set that the Mac still has not answered after two health posts (`is set off in Screens and still says on`, or that its helper does not report it, which is a helper older than the switch). Ordinary reports are not logged. For the helper's download: the zip's SHA-256 read from the release's API record; a zip fetched from the release and verified against it (one served from the cache is not logged); a cached zip hashed again and dropped for fetching again when it no longer matches; older cached releases removed, and a leftover partial download or old release that could not be; a transfer refused or failed, with why (no such release, the release lists no such asset or no digest for it, a malformed digest, GitHub's API rate limit (with when it resets), bad checksum, over the size limit, stalled, no release reachable); and the one notice when `STAGE_UTILITY_TEST_RELEASE_BASE` points the fetch at a test server. The same for a [release signature](../kiosk-devices.md#signed-updates) (`<payload>.sig`): fetched from the release and verified against its digest, or refused with why (the release has no signature, a mismatched digest, over 16 KiB). Serving `install-macos.sh` or `install-windows.ps1` logs `could not prepare <installer>` with why when the server cannot put its own address into the script, and the request gets a 500: [Mac output helper](../kiosk-devices.md#mac-output-helper), [Installing the Mac output helper](../kiosk-devices.md#installing-the-mac-output-helper) |
| `[patch]` | A patch save refused for a value the editor never writes; each such value in `patch.json` left out when it is read (once); an .xlsx import refused for a limit (`.xlsx import refused:` with the limit) or failing to parse (`.xlsx import failed:` with why). Browser-side: the patch sheet or its weekly variant failing to load |
| `[pco]` | Planning Center rate-limit headroom, Planning Center not answering (`Planning Center unreachable: <url> timed out after 15 s` or `failed: …`, and a `200` that is `not JSON`, once per outage whichever read found it, then `Planning Center reads again`; a POST that got no answer, `POST <url> timed out after 15 s`, once each time), Planning Center refusing reads with a `429` or a `5xx` (`503 from <url>: …; said once until it reads again`, once per outage of that kind of read whichever service type, plan or person it was for, then `<url> reads again`, or `reads like <path> have not failed for 90 min` when that plan or person is asked for no more), refused unsafe URLs, each read that failed after its retries, named (`[pco] plan items read failed: …`, and the same for the calendar, checklist, plans and the rest — a service order or SPL rundown then reads "Couldn't load the plan"), a live read that failed (`live state unknown until Planning Center answers again`, once per run of failures; Mac helper and ServiceCue page updates wait until `live state known again`), a live reading dropped because the followed plan changed while it was read (`dropped a live reading for plan <id>: the followed plan changed while it was read; reading the followed plan now`, each time, and `…; the live state is unknown until the next read` when the plan changed under that second read too: that tick makes no auto rollover decision), a read that only dresses a rundown failing while the rundown still answers (`note categories` or `service times for service type <id> could not be read (…); rundowns still answer, …`, and `the time zone` or `service types could not be read …` once for the organization, once per outage; the rundown answers with what was last read, or says what it answers without), plan times failing under the live reading (`plan times unavailable to the live reading; the service time is unknown until they read`, once per outage), a change to the live item's length while it runs (`live item "<title>" length 5:00 -> 3:00 (Item.length 5:00, Live offset 0:00 -> −2:00); pacing −2:00`, once per change of the length or either value it is made of, with how far the edit moves Service pacing, with `; no length left, the timer reads as over` when the offset takes it to 0:00 or below), and (under `STAGE_UTILITY_DEBUG`) every request: [Planning Center](../integrations/planning-center.md) |
| `[pco-calendar]` | Calendar instances with no start time, left undrawn: [Calendar](../integrations/planning-center.md#calendar) |
| `[pco-tags]` | Planning Center prep tags (`Capsule: …`, `IEMs: Own`): `read N tagged people from M tags` when the result changes, `read failed: …` once per outage while the last good tags stay, a person with more than one capsule tag, an `IEMs:` value other than `Own` that is ignored (once per value), and `page limit reached after N row(s)` when a tag group, a group's tags or a tag's people ran past the page bound and the rest was not read: [Planning Center](../integrations/planning-center.md#prep-tags) |
| `[photo-cache]` | Person photos cached from Planning Center: prunes, fetch/redirect/size refusals, a smaller copy PCO would not give, with what was served instead, and the cache reaching its size or file cap as a photo was written (once, with a reminder while it lasts, and once when it is back under): [Planning Center](../integrations/planning-center.md#photos) |
| `[plan-checklist]` | Browser-side: the plan's notes behind the pre-service checklist failing to read |
| `[plan-export]` | A view bundle built for export to another install, and its counts: [Moving a view between installs](../moving-a-view.md) |
| `[plan-file]` | Browser-side: a Plan file widget that failed to load, or to re-check, with the page it is on, the file name and the reason, on the first failure and whenever the reason changes rather than on every retry, and one line when that file draws again: [Plan file](../reference/widgets.md#pco--service) |
| `[plans]` | Auto mode's scan failing to read some service types' plans (`could not read the upcoming plans of 3 of 20 service types: <name> (<id>), …: …`, once per outage and reason, then `auto mode reads every service type's plans again`; the scans in between are not announced, nor is any other line repeated while a failed start, or a scan that left no plan followed, is retried), the upcoming-plans list failing (`upcoming list unavailable: …`, once per outage, naming the thirty seconds the answer is held), or changing in size (an unchanged refresh is not said), and the plan switcher's mode: [Switching plans in the editor](../slots.md#switching-plans-in-the-editor). Auto mode holding the followed plan while its service type cannot be read (`holding the followed plan …`, once per outage), following another type's plan that is live meanwhile, a followed plan that is over not being kept (`the followed plan … is over`), the type being read again, a type left out of a partial list (once per outage, and when it reads again), the last 30 days of a type's plans failing to read, so the plan lists offer only its upcoming plans (`the last 30 days of plans could not be read …`, once per outage, and when it reads again), the followed plan failing to resolve for a rundown's label (once per outage), and the list or the plan reading again: [Which plan the screens follow](../integrations/planning-center.md#which-plan-the-screens-follow) |
| `[preview]` | Browser-side, the Screens page's previews: a preview that did not go live, naming the card and why (`<name>: the preview did not go live (the page did not load)`, or `(no answer in 10 s)`), one line per card, so a server that is down while Screens loads writes one for each card on screen; and, once per page load, why the page is not kept while you are away (`not keeping the Screens previews while away: <reason>`, such as `poll transport`, `worker abandoned: …` or `a preview is off the shared event stream`): [Screens previews](../features/operator-app.md#previews) |
| `[prodcom]` | Connection state, transcript source (websocket vs. SSE fallback), and idle/heartbeat timeouts: [ProdCom](../integrations/prodcom.md) |
| `[propresenter]` | Macro triggers and their failures, a status stream the machine refuses (reported as an outage), a status frame that failed to publish, and a saved poll interval ignored because polling was removed: [ProPresenter](../integrations/propresenter.md); browser-side, ProPresenter instances that could not be saved |
| `[proxy]` | A media proxy request that failed and answered 500 or 502: a Planning Center plan attachment, a person photo, or a ProPresenter slide thumbnail, with the cause |
| `[qr]` | Browser-side: a QR code that could not be drawn (never the address it was for) |
| `[publish]` | [ServiceCue publishing to the web](../features/servicecue-and-baptisms.md#on-the-web): switched on (to which host) or off; the first request the page accepted; the page reached again, with how long it was out; a request failing and the page not accepting what is sent, once per outage with the wait before the next try; `no answer to` a document, frame, image or list of what to keep that the page may have taken all the same, so it is sent again rather than taken as held or missing, once per outage for each; `publishing is held` when only a change of address or token can help (the token refused, a rule on the account blocking this server, an address that is not the page, another protocol version, a saved token or address that cannot be used); publishing starting again after the page was deployed from this server; a read for a document failing, so the page keeps its last copy (or, for a service type's own rundown not yet read since this server started, is not told to keep it); a document, image or frame the page refused, skipped until it changes or the page is deployed from this server (one refused in the two minutes after that deploy is tried again, said once), and how many of them a deploy sends again; Planning Center's rate-limit headroom holding the refresh, and releasing it; a service type that opens on a plan the plan switcher does not offer, whose rundown is kept off the page, once until it is offered; a ticked service type that is no longer in Planning Center, once, after which it is not read until Planning Center lists it; the page no longer holding what it was sent; what the page removed because it is no longer wanted; and the page being asked to drop its copy, or not answering. Never the token |
| `[pvp]` | Polling state, playlist-tree fetch failures, and a display whose clip countdown has stopped getting updates. Also `BUG: a request URL for <origin> was sent to <origin> instead`, written when a request URL had to be moved back onto the configured ProVideoPlayer host (see [Code scanning](../reference/code-scanning.md#credentialed-requests)): [ProVideoPlayer](../integrations/provideoplayer.md) |
| `[reaper]` | Polling state, and transport command results: [Reaper](../integrations/reaper.md) |
| `[reconcile]` | Orphaned open recordings (attendance, SPL, service timeline) closed at boot, and a rundown whose last item is closed with no length because no in-service people count came after it. Once, on the first start of a version with the repair (and for the records an archive import or a Rebuild from raw brings in): each record a boot-time close left with an item running or the item on air with no length, named as `repaired` (what was filled, and that the file as it was is kept as `*.before-repair`), `left as it is` (nothing measured it, more than one item with the gap, or an item with no length that was not on air at the end), or `could not repair` (at boot, tried again next boot), then a count of each at boot. `not repaired while an attendance record cannot be read` means no end could be measured, so nothing was written; `runs again next boot` means a history record could not be read; `failed, and runs again next boot` means the repair itself threw (the orphan close still runs): [What gets recorded](../features/attendance-and-history.md#what-gets-recorded) |
| `[reconnect]` | The switch into or out of service-window-aware backoff, and a window or run of overlapping windows longer than four days cut back to its last four, naming the early part dropped (once each): [Winding down between services](reliability.md#winding-down-between-services) |
| `[relaunch]` | The server exiting on purpose and expecting its service manager to bring it back: the Restart button, a config import, a snapshot recall, a crash. On macOS (Homebrew and one-line installs) launchd can park the automatic respawn, so each of those exits starts a helper that waits for the process to be gone and then runs `launchctl kickstart -p`, and one line names the job being kicked (`com.stageutility.server`, or `com.cornerstone.stage-utility` on an install made before that name; `homebrew.mxcl.<formula>` on Homebrew): `kickstarting launchd job <job> once this process (pid N) has exited; one still running after 22 s is ended with -k`. The helper writes one more line to `server.log` just before it kicks, which `/log` shows after the next start that reads the file (a server launchd has already respawned read it before the line was there): `the server (pid N) exited within S s; kickstarting job <job> 2 s later` (the pause is the crash backoff below). A process still running 22 s on has hung, since the way out is bounded well inside that, and rows it would have kept for the next start may not have been ([Stopping and restarting](reliability.md#stopping-and-restarting)). It is ended only when it is the job: launchd started this process as `<job>` and `launchctl print` names this pid as the job's (`the server (pid N) was still running 22 s after it began to exit; kickstarting job <job> with -k, which ends it`). Otherwise it is left running, and the job is kicked only if it is not running: `the server (pid N) was still running 22 s after it began to exit, and it is not launchd's job <job>; not ending it, and kickstarting job <job> only if it is not running` (a server started by hand, or under another job), or `…, and launchd's job <job> is not that process; …`. `the kick cannot write to server.log (…); it still runs, and says nothing after this process exits` means the data dir could not be resolved: the kick happens, without its line. `cannot kick this server back up through launchd: …` means the job could not be identified: either none of the known jobs is loaded, or `launchctl` could not be run (the reason says which). Nothing was kicked, so launchd may leave the server stopped until `sudo launchctl kickstart system/<label>` is run by hand; the restart, import and recall replies carry the same reason. `the relaunch could not be arranged (…); exiting anyway` means the kick itself could not be started: the server still exits, and the replies carry that reason too. `exiting without the way out: shutdown.ts never registered it, …` means the exit skipped the way out ([Stopping and restarting](reliability.md#stopping-and-restarting)), so rows the archive still held were not written; it should never appear. Also the warning when nothing will start the server again. A crash within 60 s of starting extends a streak kept in `crash-streak.json` in the data dir, and each kick after it waits longer, 2, 4, 8, 16, 32 then 60 s (`crashed N times in a row within 60 s of starting; kickstarting again in 8 s instead of 2 s`; the wait is counted from the exit), so a server that crashes at every boot is not restarted every 2 s forever; a crash after longer uptime, or more than 5 minutes after the last one, is kicked 2 s after its exit, and a streak that cannot be kept is said once (`could not keep the crash count`). launchd's own `KeepAlive` respawn, when it is not parked, keeps its own pace. An update whose script asks the server to stop (a checkout or a one-line install) leaves through this path too, so on macOS the same lines appear; a script that could not ask signals the server instead, and launchd relaunches it. A Homebrew update does not use this path: it restarts the service itself |
| `[remote-server]` | The HTTP/SSE server listening, a port conflict and its retries, kiosk discovery failing to start, the server id being made when discovery first starts, a request that failed (`handler error`, with its path and the full cause), a reply whose text named a file on the server (shortened for the caller, logged whole), a cross-origin write refused, a file of the app's build it could not read (`could not read the app's <file> (<code>)`, once per file; the request is answered `500`), and (under `STAGE_UTILITY_DEBUG`) every request |
| `[resi]` | Encoder status polling and its outages ([Connection outages](#connection-outages)), broadcast-list availability for encoder names, device readings that fail, an encoder's input, audio channels or reports lost and back, the history starting, stopping, failing to save, waiting on a write that has not answered for 30 seconds and dropping old days, a preview on the Resi page that will not play or gives fewer channels than the stream has, and under `RESI_DEBUG` one encoder record per connection: [Resi](../integrations/resi.md) |
| `[rosstalk]` | A `rosstalk-targets.json` entry with no id or config, named with its place and left out of the targets, kept in the file by every save ([An entry a store cannot use](reliability.md#an-entry-a-store-cannot-use)); connection state to a Carbonite or Ultrix device, and an unreachable one once per outage ([Connection outages](#connection-outages)), and a target removed or switched off, or simulate turned on, whose save failed, and a removal or switch-off saved later or still not saved ([When a target or rule will not save](reliability.md#when-a-target-or-rule-will-not-save)): [RossTalk](../integrations/rosstalk.md); browser-side, a RossTalk button that did not send |
| `[routes]` | An HTTP handler attempting a second reply after one was already sent — internal plumbing, not an operator signal |
| `[saved-colors]` | A `saved-colors.json` entry that is not text, named with its place and left out of the palette, kept in the file by every save ([An entry a store cannot use](reliability.md#an-entry-a-store-cannot-use)) |
| `[scores]` | A followed team this build cannot poll (no team id, or a league it does not know), named with its place and kept in the file by every save ([An entry a store cannot use](reliability.md#an-entry-a-store-cannot-use)); followed teams, and ESPN reachability: [Scores](../integrations/scores.md); browser-side, followed teams that could not be read or saved |
| `[screens]` | Server-side. A one-time pass on the first start after an upgrade that takes the role an older build stored on each screen out of the data: one line for each screen it had to do something for (kept read-only behind a wall copy of a console, or kept live by making its view a console or giving it a control-surface copy, either of which is kept out of the sidebar and given the `contain` fit its layout had), `reused the copy left by an interrupted upgrade: "<name>"` for a copy a start that died part-way had already saved, then `role from view: N screens checked, M changed`, and nothing when no screen carries a stored role: [The view decides what a screen is](../reference/data-model.md#surfaces-displays-and-consoles). And one line whenever a write changes whether a screen's buttons work, from routing a screen to another view, from changing what a view is for, or from deleting a view a control surface was showing: `"Lobby TV" is now a control surface (shows "Booth controls")`, or `… is now read-only (shows …)` (`shows nothing` after a delete). Browser-side, the Screens page failing to start, renew or stop its scan for displays on the network: [Kiosk devices](../kiosk-devices.md); browser-side, a release, output switch, machine update or screen-setting change that failed, and a copy of a screen's URL that did not copy |
| `[safespace]` | `BUG: a request URL for <origin> was sent to <origin> instead`, written when a SafeSpace request had to be moved back onto SafeSpace's own host. Never carries a path, which is the credential: [Code scanning](../reference/code-scanning.md#safespace) |
| `[secrets]` | `secrets.bin` unreadable, or a credential save failing: [When a credential will not save](reliability.md#when-a-credential-will-not-save) |
| `[security]` | The host-name check: refusal on or off at start-up and when switched, and `host-names.json` unreadable (refusal then off until it reads); an accepted or dismissed name in it that is not one, named and kept in the file by every save ([An entry a store cannot use](reliability.md#an-entry-a-store-cannot-use)); saved seen names that are not valid (no `lastSeen`, a date that does not parse, a count that is not a number), skipped and named at start-up; a name not on the list the first time it is answered (the request and the address it came from); a name's first refusal, then one line an hour with how many more, and a `Host` that is not a name refused the same way; the seen list reaching its 50-name cap and the name it forgot (these three share five lines a minute, and the rest are counted on one line); refusal turned on with how many names were kept and how many left out, and each name added to or taken off the list by that confirmation; event streams closed because their name is now refused; a name added, accepted, removed or dismissed by the operator; the seen list failing to save (it is retried each minute): [SECURITY.md](../../SECURITY.md) |
| `[sennheiser:<id>]` | A Sennheiser SSC connection's failures, once per outage: no address set, a socket error, a receiver that stops answering, a frame it could not read, and a retry queued for later pulled forward because the wireless panel opened (`a retry queued for later is now due in <n>s: the wireless panel is open`, the same line from a Shure or Spectera connection under its own tag). The raw protocol trace only under `SENNHEISER_DEBUG`: [Wireless](../integrations/wireless.md) |
| `[sensource]` | Poll cadence for occupancy and SafeSpace, and an idle consumer waking the poller. Also `BUG: a request URL for <origin> was sent to <origin> instead`, written when a token or API request had to be moved back onto SenSource's own host: [SenSource](../integrations/sensource.md); browser-side, a scope or SafeSpace change that could not be saved |
| `[server]` | Process-level boot and shutdown: the data directory in use, the way out ([Stopping and restarting](reliability.md#stopping-and-restarting)): how long it took and any step that did not finish (`shutdown complete in N s; not finished: …`), the services' stop running past its bound or failing (`stopping the services did not finish within N s; exiting without it`), rows not confirmed written or a step of the archive's way out that failed, said with the exit code (`exiting N: N recorded row(s) were not confirmed written; kept for the next start`, `exiting N: a step of the archive's way out failed, as the [archive] lines above say`, or both joined by `; `): 1 on a stop, the code it asked for on a restart (0) or a crash (1), and 1 when a stop arrives during a restart's way out; a way out that failed outright (`the way out failed: …; exiting N`), a `STAGE_UTILITY_PORT` that is not a port (digits only, 1-65535) and the default used instead, unhandled rejections, uncaught exceptions, a boot-time reconcile that failed, and the server running from a directory while another also holds a configuration; browser-side, a server id that could not be regenerated |
| `[settings]` | Browser-side: a Settings write refused or failed: a rename, a layout save, a view or display change, a color or caption setting, an update check or start, a refresh, or a list that could not be read (`could not read the saved layouts`, `the service types`, `the plans`), with the action and the reason |
| `[service-recorder]` | The shared logic all three service recordings share: whether a live-service boundary was held or split, and why, an item already on air before a record opened not taken as its opening item, and the arrival counts a ramp record split again during the lull keeps when the stopped service comes back: [Back-to-back services on one plan](../features/attendance-and-history.md#back-to-back-services-on-one-plan) |
| `[service-timeline]` | The recorded rundown timing: items going live again, a live-start time from Planning Center that cannot be read (said once per record), and pacing reset by an operator: [What gets recorded](../features/attendance-and-history.md#what-gets-recorded). The timing records' own files, as for `[attendance-history]`: [When a recorded file cannot be read](reliability.md#when-a-recorded-file-cannot-be-read) |
| `[service-timeline-recorder]` | The service-timeline recorder's debounced save failing to persist, and a closed record that could not be saved, held and retried until it is: [When a recorded service cannot be saved](reliability.md#when-a-recorded-service-cannot-be-saved) |
| `[servicecue]` | A saved ServiceCue file moved in from its old name on upgrade (`scriptview-*.json` to `servicecue-*.json`), or both names found and the new one kept with the old left untouched; a move that failed; browser-side, ServiceCue's settings, types, note categories, rundown or plan list failing to load, a `?plan=` the service type does not have, or a display's text size the server would not keep, and the layouts, service types and settings the Public link card reads and the layouts a view's Layout picker reads failing; server-side, a layout save refused for its name, a view import's layouts cut to fit the layout limits or left out, and what Make a role for each did for each service type (the roles made, or why none were, Planning Center not connected included; a read that failed is a `[pco]` line); making a new publishing token, each step, each failure and whether the page took it; a Copy that failed |
| `[servicecue-bundle]` | The build preparing the public ServiceCue page for upload (`build/servicecue/`): its failing, which leaves the update itself to go on and this server with nothing to upload: [The copy every build prepares](servicecue-on-the-web.md#the-copy-every-build-prepares) |
| `[servicecue-deploy]` | Keeping the public ServiceCue page itself up to date ([Keeping it up to date](servicecue-on-the-web.md#keeping-it-up-to-date)): each decision once (deploying and why, the page current, left alone as newer or another build, waiting for a service under way, naming it, the service window or the service times), each Update the page now that went ahead of a service under way by override (`Update the page now goes ahead while a service is under way (…): overridden, as asked`), the files uploaded and already held, the build deployed, a deploy that left the page on the old build, every failure with Cloudflare's code and words and when it is tried again, an update with no answer (or a 5xx) that Cloudflare was then found to hold, or whose outcome could not be read, a token set or cleared, and the Cloudflare credentials removed with a change of page address. Never the token |
| `[servicecue-layouts]` | A one-time migration of saved layouts: columns from category names to roles, and each layout given its URL slug: [Category roles](../features/servicecue-and-baptisms.md#category-roles). Also a stored layout no reader can take (a field of the wrong type, such as columns that are not a list), named by its id, once until it changes: it is left off every list and the public page, and kept in `servicecue-layouts.json` untouched by every save. To repair it, stop the server, correct or remove that entry in the file, and start it again; until then its name, address and id stay taken |
| `[shure:<id>]` | A Shure wireless or charger connection's init and per-channel state, a connection with no address set, socket errors and timeouts once per outage, and a receive buffer dropped for overflowing: [Wireless](../integrations/wireless.md) |
| `[sidebar]` | The sidebar's arrangement: a save refused, with the reason; ids it names that this server no longer has (a page a release removed, a console deleted), left out and said once until the next save; and a `sidebar-config.json` that breaks the rules at start-up, copied aside once as `sidebar-config.json.invalid` (a later start that finds that copy already there makes no other, and says so) and drawn from what in it can be read: [Customizing the sidebar](../features/operator-app.md#customizing-the-sidebar) |
| `[slots]` | Plan-to-service-type checks and override pruning: [Switching plans in the editor](../slots.md#switching-plans-in-the-editor); a saved slot no screen can read (a hand-edited or restored file: `board <id> default:<type>: slot 3 cannot be read and is skipped (link.personId must be text); it stays saved as it is`), said once per slot, the slot left out of every screen and the editor while the file keeps it, and kept by every save of that layout (after the slots the save sends); a saved layout holding such slots, once with how many a recall from the Mic slots page leaves out; a board whose rows could not be read for the plan followed: after a save, revert or Set as default it shows the layout that left it with, else it keeps rows already read for that plan, and only rows of another plan give way to an empty board; the change itself stands, and its reply names the board (`a board could not be read back after a save, so it shows the layout the save left it with: "<board>" (<id>) <type>:<plan> <error>`, `… could not be read again for the plan followed, so it keeps the rows it had: …`, or `… could not be read for the plan followed, so it shows nothing until it is read again: …`); a saved-layout entry that is not a layout at all (a hand-edited presets file), said once a boot and left out of the bank (`presets.json entry 2 is null, not a saved layout, and is left out; it stays saved as it is`); at start-up, each such slot the stored-file check finds (`[slots] stored slot 2 of the default slots for <board>/<type> (…) was …; a restore would take it as: kept as it is, for the reader to skip. Left on disk as it is until that is next saved`); an entry in `slots.json` that is not a board's layouts, said once, and kept; a Set as default skipped because that plan's slot list is not a list, both left as they are; browser-side, a board that could not be created |
| `[slots-store]` | `slots.json` migrations: the move onto named boards with its counts, each pair of identical boards merged, each unused board kept, each pointer at a board that does not exist set to none, a merge an interrupted start recorded and the next one finished or kept, a write that could not be saved (which file, and that the next start finishes it), and an entry in `slots.json` that is not a board's layouts at all, kept as stored and read by nothing: [Slots](../reference/data-model.md#slots) |
| `[slug-migration]` | A display renamed off a URL now reserved by `/log` or `/logs`: [Friendly URLs](../display-urls.md#friendly-urls) |
| `[smaart]` | Connection state to a Smaart measurement server: [Smaart](../integrations/smaart.md) |
| `[spectera]` | A Sennheiser Spectera connection's failures, once per outage: no address set or no API password set (nothing is sent until one is), a refused API password, an unexpected status, a stream error, a refused subscription, a base station that went silent; and an SSE buffer-overflow resync. Its certificate: remembered on the first connection, re-issued with the same key, a different one presented and refused before the password was sent (once per certificate), trusted by the operator, a trust refused because another is presented or because the base station could not be reached, a certificate read at an old address that arrived after the address changed and was not remembered, forgotten when the address or provider changed, one that could not be saved, and one that could not be read from `wireless-connections.json` (nothing is sent to that base station until a certificate is trusted) ([Spectera's certificate](../integrations/wireless.md#specteras-certificate)). The raw protocol trace only under `SPECTERA_DEBUG`: [Wireless](../integrations/wireless.md) |
| `[spl-history]` | The SPL records' own files, as for `[attendance-history]`: [When a recorded file cannot be read](reliability.md#when-a-recorded-file-cannot-be-read); a rebuild from raw skipping sample rows whose timestamp could not be read (`rebuild of <service>: skipped N sample row(s) with an unreadable timestamp`), or keeping the stored record because the raw rows hold fewer readings than it (`fewer than the N its record holds, so the record is kept as stored`): [Rebuild from raw](../data-archive.md#rebuild-from-raw) |
| `[spl-recorder]` | The SPL recording resumed or rebuilt from the archive, or resumed from its stored record because the archive could not be read, a merge or import was rewriting its folder or a merge of it is part-way, and a service's archive manifest that could not be written when its record closed ([Data archive](../data-archive.md#what-it-keeps)): [Sound levels](../features/attendance-and-history.md#sound-levels). A closed record that could not be saved, held and retried until it is: [When a recorded service cannot be saved](reliability.md#when-a-recorded-service-cannot-be-saved) |
| `[spl-series]` | A raw SPL sample series failing to read: [Sound levels](../features/attendance-and-history.md#sound-levels) |
| `[stage]` | Browser-side: the stage state failing to load or to re-read, and a load that failed while a newer broadcast was kept |
| `[stage-controller]` | A stored id floor in `settings.json` that is not a whole number from 0 to 1,000,000,000 (`the stored view id floor in settings.json … is not a whole number …`), ignored and replaced by the next one written. A screen being made (`createScreen`) and a view changing what it is for (`setViewRole view=… → console, screens: …`, with the screens showing it, which change with it; and `… not made: the screens changed since the operator was asked` when the screens they were shown are no longer the ones it would change), and, when a multi-step screen write fails, a warning naming the step that failed, what was put back, and anything that could not be: [Screens](../features/operator-app.md#screens). An automatic update held because its scheduled time fell inside a planned service window (`auto-update waits: its scheduled time fell inside a planned service window, open until …`) or a service was under way (`auto-update waits: a service is under way (…)`), and applying once neither holds it (`auto-update applying late: …`): [Automatic updates](#automatic-updates). A `views.json` holding entries that are not views, or a `settings.json` screen with no id (a hand edit or a restore), named with its place, left out of every screen and kept in the file by every save ([An entry a store cannot use](reliability.md#an-entry-a-store-cannot-use)). At startup, the migrations of views and screens skipped because `views.json` or `settings.json` could not be read, or was set aside as corrupt (`views.json was set aside as corrupt; start-up migrations of views and screens skipped, and neither file is written by them. To bring back what it held, restore a backup, or the copy its [data-store] line names`), and screens found with no views beside them (`settings.json holds 2 screen(s) but views.json holds no views; nothing is written at start-up. To bring the views back, restore a backup, or a views.json.corrupt- copy if one is beside it`, or `settings.json holds only screens it cannot read but views.json holds no views; …` when every screen is kept aside): [When a store file cannot be read](reliability.md#when-a-store-file-cannot-be-read). The operator giving this server a new id while another server answered with it (`newServerId: <old> → <new>`): [Two servers with one id](../kiosk-devices.md#two-servers-with-one-id). An auto-mode rollover that could not move, and when it is tried again (`auto rollover — still on plan … trying again in N s`), and one waiting, once per plan, on a service Planning Center still reports live past its planned end (`auto rollover waits: …`). An auto-mode scan set aside because something newer was applied while it read Planning Center, so the plan on screen is that newer choice and not the scan's (`plan scan from plan <id> dropped: superseded by a newer scan`, `… by a plan picked by hand`, `… by a service type chosen by hand` or `… by a plan mode change (now plan <id>)`), or because Auto was turned off meanwhile (`… dropped: auto mode was turned off while Planning Center was read`); and a plan pick, Next plan or service-type pick set aside because a later pick was applied first, so the later one is on screen (`setPlan <id> dropped: superseded by a plan picked by hand (now plan <id>)`). A service type picked in Auto whose plans could not be read, followed with no plan and the failure handed back (`setServiceType: the type's plans could not be read, so it is followed with no plan until they can be: <id> <error>`). A pick bringing back the service type a scan moved off while the pick read Planning Center (`setPlan <id> puts back its service type <id>: a scan moved to <id> while it read Planning Center`, or `selectNextPlan puts back …`). A plan, or no plan, followed that `settings.json` could not record, so a restart follows the whole pair the file holds (`followed, but settings.json could not record it, so a restart follows what it holds: plan <id> of type <id> <error>`, or `… no plan of type <id> <error>`). A roster read for a plan the screens no longer follow, discarded (`discarding a roster read for a plan that is no longer selected (<type>:<plan>)`), and when that read failed, with why (`discarding a failed roster read … <type>:<plan> <error>`), so an outage during a plan switch still shows: [Which plan the screens follow](../integrations/planning-center.md#which-plan-the-screens-follow). A start that could not read Planning Center, tried again every minute (`the first Planning Center refresh failed; trying again every minute until one succeeds: …`, then `Planning Center refreshed, <n> min after the retries began`), and the same for a scan that left Auto with no plan and no answer (`no plan is followed, as the scan for one did not finish; trying again every minute until one does`). The integrations' reconnect windows computed with plans it could not read (`reconnect windows recomputed with <n> plan read(s) failing …`, once per outage, then `reconnect windows can be read again`): [Planning Center](../integrations/planning-center.md) |
| `[stageplots]` | [Stage plots](../features/stageplots.md): every upload refused and why (a bad name or page, the background limit, over the size cap, not a PNG, JPEG or PDF, five PDFs already waiting), a PDF kept, a background accepted with its size before and after and the size of the source kept, a conversion or re-conversion that failed or whose source is missing, a background still over 1 MB at the lowest quality, a clean-up re-conversion, a venue or background deleted, files no background names any more removed or left behind, the tidy skipped (a quarantined `stageplots.json.corrupt-*`, or the plots unreadable), sharp failing to load, a save that failed, every plan override set or handed back to the default, every override refused and why, every plot item save refused and why (a body that is not a JSON object or is too large, an unknown plot, an item that breaks a rule, a version that is not a whole number, `changed elsewhere`), a new plot order refused and why, how many items moved up onto a plot when a background change is saved, a deleted default plot and the plot that took over, the plan overrides cleared with a deleted plot, and plan overrides in `stageplots.json` that were not a list and were read as none, and `pendingRemovals` in `stageplots.json` that were not a list (every save is refused until the file is fixed), backgrounds whose sizes were larger than an upload can make, fitted on a restore or load (once, naming them), every venue address change (and the old address that still opens it), old addresses dropped, every address refused and why, a venue whose address the app has since taken for a page of its own (it answers at its id until a new one is set), every editor draft refused and why, drafts left out because their plot is not in `stageplots.json` (kept in the file), a draft that could not be written, each venue listed on or taken off the public page's landing page, each new landing list a page took, and a landing list the page would not take (once, with why, and again once it does; never a secret). Publishing a venue to the public page: each publish, republish, Publish now, regenerate and unpublish, every failure and why, every refusal, each old link queued for removal, removed, failing (once) or waiting for its page (once), each venue moved to a new page, the page address saved as a config restore began (published venues do not follow it), and a link that could not be saved and could not be taken back either; never the secret. A publish that cannot read the patch sheet (once, and again when it can), and each plot sent with linked connection points that went out unlinked, naming each and why. Browser-side, a page that could not read the stage plots, the editor's drafts or the patch sheet for its linked points, the editor's draft of a plot that could not be kept (once, until it is kept again, and then that it is), one that could not be deleted, or one that could not be sent as the page closed, and a print whose background did not load. A Planning Center outage is logged once by the server, on `[plans]`; `/stageplots` then shows each venue's default plot |
| `[status-channel]` | Browser-side: an integration status failing its first read, naming the channel, so a widget that never filled in has a reason |
| `[store-registry]` | Start-up refusing to run: two stores over one file name that disagree about being `config` or `runtime`. A programming error, never an operator one: [Contributing](../contributing.md) |
| `[stream-starts]` | The first-seen live timestamp for a streaming platform failing to persist or clear |
| `[surface-migration]` | A one-time pass that makes a view holding a button a console, and so the screens showing it control surfaces, on an install that predates surfaces: [Upgrading an existing install](../reference/data-model.md#upgrading-an-existing-install) |
| `[timers]` | A repeating timer asked to run outside the range its owner allows, with the cadence asked for and the one it runs at instead: a Planning Center refresh interval (1 minute to 1 day), an OSC subscribe interval (1 to 60 s), a wireless connection's poll or heartbeat (100 ms to 1 minute). And an error when a one-shot timer is asked to wait NaN or Infinity ms, which it never fires: `a timeout was asked to wait NaN ms; it will never fire (<file>.ts:<line>)`, naming the code that asked. A cadence or wait past about 24.8 days would otherwise run every millisecond |
| `[tsl]` | Connection state to a Ross multiviewer over TSL UMD, and an unreachable one once per outage ([Connection outages](#connection-outages)): [Ross MultiViewer](../integrations/ross-tsl.md); browser-side, TSL feeds that could not be saved |
| `[ui]` | Browser-side: a page or screen crashing while it drew, with the error and the names of the components it was in, never their props or state. Not sent from the public ServiceCue page, which has no log |
| `[update-log]` | `update.log` not taking a write: the cause, once per outage, and a recovery line. The line is on `/log` already and is not kept for a retry, so the last update's activity may be missing after the restart: [Diagnosing a failed (or slow) update](#diagnosing-a-failed-or-slow-update) |
| `[updater]` | The update flow described above, including a failed update naming its release (`update to v<version> FAILED — server left running on the current version`), an operator's Try again (`trying v<version> again by hand; it failed at <time>`), an update record that cannot be read or written (`Updates cannot start: update-notices.json in the data folder cannot be read (<error>). …`, once per change, and `update-notices.json can be read and written again; updates start as usual`) and the schedule declining to retry it (`not retrying v<version> automatically, it failed at <time>; Try again in Settings`, once per failure: [After an update fails](#after-an-update-fails)), a run that could not read or download, which the schedule tries again (`the last update to v<version> failed before it tried anything (<the result's last line>); not held: the schedule tries it again`, once per result), anything else holding the schedule (`auto-update waits: <sentence>`, once per change: [When automatic updates wait](#when-automatic-updates-wait); a record lost with only its corrupt copy left is said by the updater itself, once, as `Automatic updates wait: update-notices.json is missing and only a copy set aside as corrupt is left beside it, …`), a scheduled run that its second look refused (`The scheduled update to v<version> was not applied: <sentence>`), the update and build records unreadable at start (`could not read this install's update and build records at start: <why>`), a HEAD git cannot name (`could not read which commit the checkout is on (git rev-parse HEAD): <why>; whether its build finished is not known`), a packaged install's `VERSION` unreadable, which holds nothing (`could not read which release this install folder holds (VERSION): <why>; updates go ahead as if it holds the release running`), a last result that could not be put back after a launch failed (`the last update's result could not be put back: <why>`), a one-line install's installer download that failed or came back empty (`could not download the installer from <url>: <error>`), a stalled update marked, then stopped at the 60-minute hard ceiling, a stop that did not take (`could not stop the update script …`), and a new one refused until it exits; on a Homebrew install, the tap's formula version unreadable (`could not read the Homebrew tap's formula version (<why>)`: no release is held back as still building), once per stretch of failures with a reminder if it goes on, and `reads the Homebrew tap's formula version again`; an update, track switch, restart or config restore refused while a service is under way (`<action> refused while a service is under way (<reasons>): the update lock holds it; answered 409 with the reasons`), and one let through by override, in one line naming the reasons and any recorders with a record open (`… let through while a service is under way (…): the update lock was overridden, as asked; record open: SPL`); an update, restart, restore, update script's restart or scheduled auto-update that the lock lets through while a recorder still holds a record open, once for that action, naming the recorders (`<action> let through with a record still open (SPL, attendance, service history): the update lock does not hold it: …`), where "let through" is only the lock's answer, so a request the route then refuses for its own input, such as a bad config bundle, still has the line; a tag held back until its release is published, checks that cannot be completed (`cannot check for updates: <what> — <why>`) and that complete again (`updates can be checked again; checking for updates as usual`), once per change, and a track switch choosing among all tags while it cannot be read; an after-update notice that named a different version from the one running (an update that did not finish, or one a later update replaced), dropped so the dialog is not shown (`a notice for v<x> was discarded because the server is running v<y>`; a notice with no version is never discarded); a checkout newer than the latest release (`this install is newer than v<version>, the latest release on <track>; it will update at the next one`, once per release) and a run that finished with nothing to install ([A release must be signed](#a-release-must-be-signed)), with the "just updated" notice of such a run that could not be taken back (`could not take back the update notice of a run that installed nothing: <why>`); the newest release on a track that could not be worked out, which a git checkout's update script then refuses (`could not resolve the newest release on <track>, so none is pinned — <why>`); What's new failing to read the running release's notes (`could not load the release notes for v<version>: <why>`), or reading them and failing to keep them (`fetched the release notes for v<version> but could not keep them: <why>`); a file `.gitattributes` pins (`-text`) checked out again because, with every CRLF made LF, it was byte for byte the committed file, before the dirty-tree check, and each such file it could not check (`could not check <file> for line ends .gitattributes pins`, with why); and (browser side) the update lock failing to read, and What's new's request for the notes failing (`could not read the release notes for What's new: <why>`); browser-side, the release notice that could not be read or dismissed |
| `[video-export]` | Exporting video feeds: the count, and whether passwords or relay ports were included: [Moving feeds between servers](../integrations/video-feeds.md#moving-feeds-between-servers) |
| `[video-import]` | Importing video feeds: how many were added, replaced, kept, already the same or skipped (with the reason), and whether passwords or relay ports were applied; a failed import whose undo of the passwords cleared for moved feeds failed too: [Moving feeds between servers](../integrations/video-feeds.md#moving-feeds-between-servers) |
| `[video]` | A `video-feeds.json` feed with no id or source, or an embed, external or Resi feed the page cannot build, named with its place and left out of the feeds, kept in the file by every save ([An entry a store cannot use](reliability.md#an-entry-a-store-cannot-use)); relay starts (once per process), exits and restarts, downloads and checksums, port conflicts, a relay left over from the last run, the relay not answering, reconcile and proxy failures, feeds going live, delayed or offline, a pull feed's device not answering the relay's dial or the page's camera check, B-frames detected, a push feed's password rotating, a pull feed's stored password cleared because its address moved to another camera or off an encrypted scheme, or because a new feed landed on the slot of an earlier one, a feed add or edit whose save failed and whose undo failed too (the feed left stored without its password), the MediaMTX archive that cannot be looked for and can be again, a screen struggling with a feed or playing it smoothly again, and a screen lagging on a feed (holding the delay in its own browser) or no longer; browser-side, a Video widget's feed failing on a screen (once per failing streak: the first failure, a reminder at most every 5 minutes, the recovery), a Resi stream feed that could not get its address, a feed falling back to HLS on a screen and back to WebRTC, a feed refused by a screen's own HLS switch and allowed again, a screen's playback stats failing to read and reading again, a browser refusing a Listen tap's sound or its level meter (once per cause), and a widget crashing: [Video feeds](../integrations/video-feeds.md#logging) |
| `[view-export]` | A view or plan export that left images out because the file would pass what an import reads, and which: [Moving a view between installs](../moving-a-view.md) |
| `[view-import]` | Importing a view: plan retyping, patch variants, preset counts, an OSC target's subscribe interval imported clamped to 1 to 60 s or unset because it was not a number, a ServiceCue layout imported under another name because its own was taken, a slot board's name cut to one line of 80 characters or its column width held to 48 inches (named in the import's report), an OSC or RossTalk target's name cut to one line of 80 characters or a host or address of more than 253 characters dropped, a write that failed after the views had landed (the notes of an object, the ServiceCue layouts, the OSC or RossTalk targets: which, and why; named in the report too), and the running server failing to re-read the views afterwards: [Moving a view between installs](../moving-a-view.md) |
| `[wireless]` | A `wireless-connections.json` entry with no id or config, named with its place and left out of the connections, kept in the file by every save ([An entry a store cannot use](reliability.md#an-entry-a-store-cannot-use)); connection setup, a Test connection that failed and why, credential migration, a stored password cleared (by the operator, or because the connection's address or provider changed), a non-string credential ignored, meter-rate changes, a saved meter rate outside 100 to 60 000 ms run at the nearer end at start-up, and a connection save that failed after its credentials were written, with those credentials not put back ([When a target or rule will not save](reliability.md#when-a-target-or-rule-will-not-save)): [Wireless](../integrations/wireless.md); browser-side, a wireless connection edit (rename, provider, config, enable, remove, polling interval) that failed |
| `[youtube]` | Live-status polling and its outages, a spent quota among them ([Connection outages](#connection-outages)), and the device-code connect flow: code issued, approved, approved but failing its first check, or refused: [YouTube](../integrations/youtube.md) |

### Why a value on the page can read `\n`

One record per line is what makes the page readable, and plenty of what gets
logged comes from outside the app: a plan title typed into Planning Center, a
config key posted to `/api/integrations/:id/config`, a device's reply, an error
message from an integration. A newline inside any of those would otherwise start
a second line that looks exactly like a record the server wrote — most misleading
at the moment the log matters most.

So every outside value is escaped on its way into a log line. A control character
is shown rather than obeyed: a newline reads `\n`, a tab `\t`, anything else
`\x1b`. So is a text-direction mark or override (`\u202e`), which would make a
line read as something it does not hold, and half of an emoji's surrogate pair.
Long values are cut at 200 characters with an ellipsis, a stack trace
or a failure's cause (what an error says went wrong, which opens with paths) at 2,000, and a raw ProdCom frame under `PRODCOM_DEBUG=1` at 10,000; a cut never splits
an emoji. Seeing `\n` in the middle of a plan title on this page means the title
really contains one — not that the page is broken.

### Timestamps that run backwards

The buffer is not chronological, and cannot be. On boot the previous run's
`server.log` tail is replayed with its original timestamps, and then `update.log`
is replayed after it — with timestamps that predate lines already above it. The
page marks the step down with

```
↑ earlier than the line above — replayed from before a restart
```

and draws a date heading at every date change, so a jump back across midnight is
visible rather than looking like a clock fault. Filter by full date, never by
time of day.

Nothing is re-sorted. The replayed blocks are meaningful as blocks, and
interleaving them by timestamp would scatter one update's output through
unrelated lines.

### Diagnosing a failed (or slow) update

The in-memory buffer is wiped on restart, and updates always restart — so update
activity is also written to a **persistent, size-capped** `update.log` in the
data dir (`~/.stage-utility/`), and its tail is replayed into `/log` at startup,
tagged `[last-update]`. After an update you can open `/log` and see the whole
run: apply start (from→to SHA, commits behind), each phase (pull / install /
build / restarting), success or FAILED, and the git/npm output. Each replayed line
keeps the time it was written; a line of the update script's output, which carries
none, shows at the time of the line before it.

Inside it, the update script's own narration is prefixed `[update]`, and a
Homebrew run writes `[brew] run starting <time>` before the output of `brew` and
`launchctl`. A Homebrew run boots the service out and waits up to 22 seconds for
it to finish its way out before it restarts it; one still loaded then is said,
and the restart goes ahead: `[brew] homebrew.mxcl.<formula> was still loaded 22 s
after bootout; going on`. Only the `[update]` lines are copied into `/log` while the update
runs; the rest stays in the file.

`update.log` is **hard-capped at 128 KB** — once over it, trimmed to the last 96 KB (three quarters) on an
append or at startup, at a line boundary, so a rewrite is rare, and each run only appends a
bounded ~8 KB tail. It holds roughly the last dozen runs and can never grow
without bound.


## Logs across restarts

`/log` holds the last 10,000 lines, mirrored to `server.log` in the data directory
and replayed on boot with their original timestamps — so the run-up to a restart,
a crash or an update is still there afterwards. The file is capped at 4 MB: once over it, it is cut back to the last 3 MB at a line boundary, so a rewrite is rare. When a write fails, the lines are held in memory and written with the next flush that succeeds; `[log-persist]` says so once, on the console and in `/log`.

## What an update reports

The update narrates itself into `/log` as it runs: the commit range, the subject of
every commit arriving, how many files changed, whether the release's built pages were
taken or [why not](#the-pages-come-built), and whether the reinstall and rebuild are needed
or being skipped. While the pages download, Settings → Advanced → Updates reads
`Downloading the built app…`; `Building the app` is for a build on this machine.

```
57dd812 -> 8904fed (35 commits)
what changed:
  perf(sse): split volatile slot telemetry onto its own channel
  refactor: retire the DisplayInfo shim from state
86 file(s) changed since the last build
dependencies unchanged — skipping npm ci
```

npm and vite's own output stays in `update.log` rather than filling `/log` with
progress bars.

## What you are told, and when

Three things, each shown once:

**A toast when a release becomes available.** Once per version, not once per
check — and the version is only marked as announced when the toast actually
reaches a connected browser. An update found overnight with nobody looking is
not spent on an empty room; it waits until somebody opens the app.

Pressing *Check now* still reports every time. That answers a button press, so
it is not rationed.

**A dot on Advanced** while an update is available. It follows availability, not
whether the toast was seen: dismissing a toast leaves the dot until the update is
actually installed.

**A dialog after a successful update**, showing the version and what changed,
grouped as Breaking, New, Changed, Improved and Fixed. Breaking is listed first
and is never truncated away.

Above the lists sits **the release's own opening words** — the sentence somebody
wrote because no commit range could produce it, saying whether there is a manual
step or where something has moved. It is the prose the release notes open with,
up to their first heading; headings, bullet lists and fenced commands are left
out, quoted or not, so a dialog never shows an operator a command to type.

It appears after **any** successful update, including one applied automatically,
and stays until you press Dismiss. Closing the tab or reloading does not count —
the notice is held by the server, so it is waiting next time. That is also why a
second browser does not show it again once dismissed. A notice that names a version
other than the one running is discarded, not shown. A notice whose version could not be
determined is still shown.

A release with no usable notes shows the version alone in this dialog (What's
new says the notes could not be loaded instead; see below). An install updating
from a git checkout lists commit subjects without headings, since commit
subjects carry no sections.

**Each section says how much it is not showing.** A release's notes carry a
fixed number of bullets and the dialog shows a fixed number of lines, so a busy
release is listed in part — and every section that was cut ends with the count
it cut, above whatever the release itself said about the omission. A section cut
to nothing still appears, as a heading and a count. The **Full changelog** link
at the foot of the release notes is the complete list.

**Fixed is bugs.** Work that made something quicker rather than repairing it —
holding one stream open instead of polling, dropping a field from a
once-per-second read, or giving a table a little more room (a `polish` commit) —
is listed under **Improved**, so it does not read as a report of something that
had been broken on your install.

**A hand-written notice and the generated lists share a heading.** A release
whose notice (the opening words above) carries its own **Breaking**, **New**,
**Improved** or **Fixed** list gets one list under one heading: the written
bullets first, then the generated ones, then anything the notice wrote under a
sub-heading of its own.

**A stable release does not list the fixes that built its own new features.** It
folds in thirty-odd betas, so Fixed would otherwise fill with the small
corrections behind whatever is announced under New — of no use to somebody
meeting the feature whole, and enough of them to push out the fixes to things
they already had. A fix or improvement is held back only where its scope both
shipped a feature in the same release and had never appeared before it, or where
its author marked it `Beta-only`; a change to anything that was already released
is always listed. Fixed and Improved each state their own held-back count at the
end of the section, so the filter is never silent. Prereleases list everything:
on the beta track, the fix is the reason to update.

The after-update dialog's notes are captured as the update starts, before it can
restart the server. Afterwards the update status describes the next pending release
rather than the one just installed, so for that dialog there is no later moment when
the right answer is still knowable. What's new, below, reads the kept notes or the
release itself instead. An update that fails, is marked stalled, or is stopped takes
the dialog back, so the next page load does not announce a version that never
installed; a stalled one that finishes after all puts it back. A take-back that
cannot be saved says so on `[updater]` (`could not take back the update notice of a
failed update: <why>`).

### What's new, at any time

The Updates card in Advanced has a **What's new** button at the end of the line
naming the running version. It opens the after-update dialog again, read-only,
for the release that is running: titled *What's new in X.Y.Z*, with Close in
place of Dismiss. Closing it changes nothing on the
server, so it never spends an after-update dialog somebody has not seen, and
never brings back one that was dismissed. It always shows the running release,
even with an update waiting (what that update brings is the card's **Coming in**
list), and on a beta it shows that beta's own notes.

Dismissing the after-update dialog keeps its notes on the server for this
button, so it works with no network, and after an update that installed several
releases at once it shows what the after-update dialog showed: all of them. An
install with nothing kept, such as one that updated before the button existed,
reads the GitHub release for the running tag when the button is pressed (never
on a timer or a page load), through the update check's cache, and keeps what it
gets. If that read fails the dialog says the notes could not be loaded and links
the release page, and `/log` has one `[updater]` line naming the tag and why;
a release whose notes list no changes is treated the same way, so the dialog is
never empty. A failed read is not remembered: the next press tries again. A git
checkout on a track with release tags shows the commit subjects its
after-update dialog showed. One on a track with none records its update under
no version, so its subjects are not kept, and What's new shows the release
named by its `package.json` version instead.
