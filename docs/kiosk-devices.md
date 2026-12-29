# Kiosk devices

A kiosk device is a machine that shows a display — a Raspberry Pi on a wall, a
laptop on a cart, a PC at FOH. You install an agent on it once; it finds the
server itself and waits to be claimed.

Nothing on the device knows which display it is. The server decides that, once,
when you set it up on the **Screens** page.

There is no separate page for them. A device that has been heard but not set up
is a screen you have not finished configuring, so it appears in a banner at the
top of Screens and under *Not set up yet*, below the cards, and once it is set up
it becomes a line on that screen's own card.

## Setting one up

**1. Turn discovery on.** Settings → Advanced → Network → *Answer devices
looking for a server*. It is off until you switch it on, so a test instance on
the same network cannot claim a screen meant for the real server. Restart the
server afterwards.

**2. Run the installer on the screen.** The exact command, with this server's
address already in it, is under *Setting up a screen* on the same card — click
"Show commands" to reveal it.

| | |
|---|---|
| Linux / Raspberry Pi | `curl -fsSL http://<server>/kiosk/install-linux.sh \| sudo sh` |
| macOS | `curl -fsSL http://<server>/kiosk/install-macos.sh \| sudo sh` |
| Windows (elevated) | `irm http://<server>/kiosk/install-windows.ps1 \| iex` |

On a Mac the same command installs the [Mac output helper](#installing-the-mac-output-helper)
instead of a browser. For a Mac the helper cannot run on, `-s -- --browser` after
`sh` installs a Chrome kiosk instead (Safari when Chrome is not installed). Its
launcher, `/usr/local/bin/stage-utility-kiosk`, runs as the logged-in account and
opens the browser on `stage-utility-start.html` in that account's own temporary
folder (`getconf DARWIN_USER_TEMP_DIR`, which macOS keeps 0700 for it), created
0600 at each start, which waits for the server as the Linux page below does. The
token stays in `token` in `/Library/Application Support/StageUtility/` and is
never on the browser's command line. With no such folder the page goes in the
state folder instead. Each of these says so on a `[kiosk]` line in the system log
(`/usr/bin/log show --last 1d --predicate 'eventMessage CONTAINS "[kiosk]"'`): no
folder of the account's own, a token it cannot read, a page it cannot write.
Without the page it opens nothing and tries again a minute later.

Installed while the kiosk account is logged in, the state folder and the token
(0600) are that account's, and nothing more is needed. Installed with nobody
logged in, both stay root's, the token readable by administrators (0640): a
Safari kiosk on an administrator account works; a Safari kiosk on a standard
account cannot read the token, and Chrome cannot keep its profile in the state
folder on any account, so for either run the installer again while the kiosk
account is logged in. The installer says which when it finishes. Nothing updates
a `--browser` kiosk on its own: it keeps the launcher it was installed with, and an
older launcher gives the browser the address with the token on its command line.
Run the installer again with `--browser` to replace it. The browser already
running keeps its command line until it quits, so log the account out and in, or
restart the Mac, after the re-run. Where other accounts on the Mac could have read
the old token, give it a new one: delete `token`, run the installer again, then
release the screen in its Screen settings and set it up again. On Windows it installs a launcher that follows
the server's version on its own: see [The Windows kiosk's launcher](#the-windows-kiosks-launcher).
On Linux it runs the display as the desktop account (uid 1000, or `STAGE_KIOSK_UID`;
failing that, the account that ran `sudo`, or `pi` when it was run from a root shell) and starts Chromium on a page in the
device's state folder, readable only by that account, which shows "Waiting for Stage
Utility at" and the server's host and port until it answers, then opens it. The device's
token is never on Chromium's command line, and a server that is down when the
display starts does not put it on Chromium's error page. Running the installer
again keeps the device id and restarts the display on the new launcher.

**3. Set it up.** Open **Screens**. A screen that has been heard and not set up
is named in a banner at the top of the page, with **Set up** beside it, and again
under *Not set up yet*, which sits directly below the cards. Having the page open
is also what gets the device answered (see [Discovery](#discovery)). Under *Not
set up yet* the new device offers two things:

| | |
|---|---|
| **Set up as a new screen** | Opens the [Screen settings panel](features/operator-app.md#adding-a-screen) in two guided steps for this device: its name, then what it shows. **Create screen** makes the screen and binds the device to it in one step; closing the panel first makes nothing. |
| **Use for an existing screen** | Binds it to a screen that already exists — the hardware-swap case. |

The screen redirects itself; you do not have to walk to it.

**Dismiss** on the banner hides one device from the banner, in that browser only:
nothing changes on the server, the device stays under *Not set up yet*, and the
toast offers **Undo**. **Show dismissed** brings every dismissed device back, and
**See all below** scrolls to *Not set up yet*. A dismissal is remembered for 30
days. A device that is set up is no longer dismissed, so if it is released later it
is named again. The **Screens** entry in the sidebar carries a count of the devices
not set up, from any page. A device that is set up on another server is listed under
*Not set up yet* but is not counted.

Nothing is created just because a device was heard. A spare machine booting
mid-service would otherwise mint a screen nobody asked for, and deleting it
would not stick while it kept announcing itself.

A screen that is not set up yet shows its own device id, address, hostname, MAC
and size, large enough to read from across a room. That is how you tell four
identical Pis apart. The Linux, Windows and Mac `--browser` agents send a
hostname of letters, digits, `.`, `_`, `:` and `-` only, dropping any other character,
so one may show shorter than the machine's own name.

## Installing the Mac output helper

On macOS 14 or later, on Apple silicon or Intel, `install-macos.sh` installs the
**Stage Utility Output** helper, a menu bar app that turns the Mac's displays and
DeckLink SDI ports into screen devices. What the helper does once it runs is
under [Mac output helper](#mac-output-helper); this is how it gets there.

```sh
curl -fsSL http://<server>/kiosk/install-macos.sh | sudo sh
```

| Option, after `sudo sh -s --` | |
|---|---|
| `--dry-run` | Prints every step and changes nothing. Needs no `sudo` |
| `--replace-signing-key` | Take the server's [release signing key](#signed-updates) in place of the one this Mac has. A re-run without it keeps the installed key. For rotating the key |
| `--browser` | The Chrome kiosk instead, one full-screen browser with the same identity files. For a Mac the helper cannot run on, such as one older than macOS 14 |

**What it does:**

1. Keeps the Mac's `device-id`, `token` and `server` file in
   `/Library/Application Support/StageUtility/`, and makes them as the Chrome kiosk
   did if they are missing. Running the installer again never makes a new id.
2. Downloads `StageUtilityOutput-arm64.zip` or `StageUtilityOutput-x86_64.zip`,
   whichever this Mac is (an Apple silicon Mac gets the arm64 app even from a shell running under Rosetta), and checks its SHA-256 and the release's
   [signature](#signed-updates) of it, against the release signing key it gets from
   the server first. A zip whose signature is missing or does not verify is not
   installed. The app is a few hundred MB because it carries Chromium.
3. Unpacks it beside `/Applications`, checks it is the helper, then swaps it in. The
   old copy is kept until the new one is in place and put back if anything fails,
   so a Mac is never left without the app.
4. Writes `/Library/LaunchAgents/com.stageutility.output.plist`, root-owned, the same
   place the Chrome kiosk's agent lived, so the helper starts at every GUI login of
   any account, is restarted if it crashes, and stays closed if someone quits it. If
   someone is logged in it is started for them now; if nobody is, it starts at the next
   login, and the installer says so. The helper's own *Open at login* switch adds a
   second way to start it, which does no harm: a second copy hands over to the first.
5. Turns off display sleep and system sleep (`pmset`), and sets the console user's
   screen saver to never and the password after it to off, where macOS accepts it. With
   nobody logged in the screen saver is left alone, since it is a per-account setting,
   and the token is readable by administrators until an account owns it: if the first
   account to log in is not one, run the installer again after it has.
6. Installs the updater, with the release signing key the install verified the app
   with, so the helper follows the server's version from then on (see
   [Keeping the helper on the server's version](#keeping-the-helper-on-the-servers-version)).
   A failure here is said plainly and leaves the helper installed; run the installer
   again to add it.

Running it again upgrades in place.

**Where the app comes from.** The installer asks the server first: the address in
`STAGE_DOWNLOAD_FROM` if set, else `STAGE_SERVER`, else the one the server stamped into
the script when it served it, else the `server` file of an earlier install. A script
saved and run by hand has no stamped address, so it needs one of the first two:
`sudo STAGE_DOWNLOAD_FROM=http://<server> sh install-macos.sh`. That names the server to
download from without pinning the Mac to it; the updater installed with the helper asks
that server from then on, as it asks whichever server an install came from, so run it
from the server the Mac belongs to. `STAGE_SERVER` is a different choice: it also writes the
`server` file, which pins the Mac to that server and skips discovery for good, so the
Mac does not follow the server if it moves. Use it only where discovery's broadcast
does not cross. If that server cannot supply a zip
that matches its checksum and its signature, it falls back to the GitHub release for the version in the
server's `/api/update/status`, taking the digest from the releases API and the zip and
its `.sig` from the release's downloads, and verifies both the same way. The API call carries no token, so GitHub allows 60 an hour per
network; a refusal for that says so. If neither works, it installs nothing and says what each
answered.
A server that has not cached the zip yet sends nothing until it has all of it, so the
installer waits on a server for up to 2 hours 10 minutes. A download from GitHub is given
up on after a minute below 1 KB/s, with the same overall limit. Every download follows
at most five redirects, and only to `https://`: a redirect to plain `http://` fails
the download.

| Request | |
|---|---|
| `GET /kiosk/StageUtilityOutput-<arch>.zip` | The app. The first request fetches it from the GitHub release matching the server's version and checks it against the SHA-256 the releases API lists for that asset; later requests come from the cache |
| `GET /kiosk/StageUtilityOutput-<arch>.zip.sha256` | That zip's SHA-256, one `shasum` line the server builds from the release's digest, which the installer compares its download with. It is read once per version and cached beside the zip. A refusal is not cached, so each retry asks the releases API again, from the same 60-an-hour allowance the update check uses |

The cache is `cache/output-helper/<version>/` in the data directory. It holds the
running version only, is not part of a config backup, and costs one download to
rebuild. One fetch runs at a time per file, a transfer that goes a minute without data is
given up on (one that keeps moving, however slowly, is not, up to two hours in all),
and a file over 1 GB is refused. A download that does not match
its checksum is never stored and answers `502`. A cached zip is hashed again against
its checksum the first time it is served after the server starts, and again whenever its
size or modification time changes, so a file damaged on disk is dropped and fetched
again rather than served; every other request is a single stat.

**Disk use.** Each architecture's zip is about 145 MB, so a version takes about 290 MB
once Macs of both kinds have asked for it, and only an architecture someone has asked
for is stored. On a Pi that serves from an SD card, that is real space. Older versions
are removed when the server starts and on the first request after an update, so the
cache never holds more than one.

**With no internet on the server** and nothing cached, the route answers `404`
with the reason. The installer then goes to GitHub from the Mac itself, so a Mac
with internet still installs; a Mac with none cannot until the server has the file,
which any request for the zip made while the server is online puts in its cache. A
release made before the helper existed has no zip, and answers `404` the same way.
Each release attaches the two zips when the build ran for it, and GitHub lists a digest
for each; see [distribution](ops/distribution.md#what-a-release-contains). A release
whose zip has no digest cannot be verified: the server answers `502` and says so, and
the installer's GitHub fallback refuses it the same way.

A release whose helper build failed has no zips either, and the installer does not get
around that: a Mac whose server runs that version cannot install the helper, from the
server or from GitHub, until the server updates to a release that has them.

### Keeping the helper on the server's version

The helper's version is the server's, so a helper is up to date exactly when it runs
the version in the server's `/api/update/status`. When the server updates, each Mac
installs the same version on its own, with nobody at it.

The installer leaves an updater beside the helper: in
`/Library/Application Support/StageUtilityUpdater/`, a folder only root can write, a
copy of the installer, the Mac's device id, the server the install downloaded
from (the one `STAGE_SERVER` names, when the Mac is pinned), and the release signing
key, `release-signing.pub.pem`; and a LaunchDaemon,
`/Library/LaunchDaemons/com.stageutility.output-updater.plist`, that runs the copy with
`--check-update` every five minutes and at boot. It reads nothing from the state
folder, which the logged-in account owns. Each run:

1. Asks that server whether to update (`GET /api/machine-updates/check`), saying which
   Mac it is, what it runs and what it last did. A server that moves to another
   address is followed by the helper (discovery) but not by the updater: run the
   installer again from the new address.
2. **The server decides when.** Never while a service is under way (Planning Center in
   one of the plan's items, or a recorder still open: the check
   [the server's own updates](ops/updates-and-logs.md#the-update-lock) use), and not within the window around a rehearsal or service (the same window integration
   reconnects use, [Winding down between services](ops/reliability.md#winding-down-between-services):
   *Lead time before rehearsal* and *Keep active after service ends* in Settings >
   Advanced > Schedule). Not with *Update Mac output helpers and Windows kiosks with this
   server* off (Settings > Advanced > Updates; on by default), and not again for a
   version that already failed on that Mac. With Planning Center set up, not until its
   service times and live state have been read: just after the server starts, and
   while Planning Center cannot be reached, a Mac waits, for at most 30 minutes from
   the start or the last time the state was known (then it updates, as
   [the server's own update](ops/updates-and-logs.md#automatic-updates) does). **Update now** and **Try
   again** override the switch, the window, not knowing and a past failure, never a
   live service. With no Planning Center there is no window, and a Mac updates within
   five minutes of the server.
3. Downloads the zip, its SHA-256 and its signature from that server exactly as an
   install does, and verifies the signature against the key in its own folder, never
   one the server sends. Then it checks the app in it is the version the server
   named, and clears any set-user-id bit (root unpacks it).
4. Stops the helper, swaps the new app in keeping the old one, and starts it through
   launchd. The download, the check and the unpacking all happen while the old helper
   is still on air; only the restart takes the outputs off. Measured on an automatic
   update on an M4 Mac mini with a DeckLink 8K Pro, the SDI port reopened 2.7 s after
   launchd had the old helper gone, and the screen was showing again 0.1 s later.
5. Waits up to 90 s for the new helper to say, in `helper-status.json` in the
   logged-in account's `~/Library/Application Support/StageUtilityOutput/` (only a
   regular file that account owns is read), that it is the new version, with the pid
   launchd started, and that Chromium started. If it does not, the old app goes back
   and is started again; if that one does not come back within 20 s the updater
   restarts it itself, and says so if it still cannot.

**When an update fails.** A failure that belongs to the version (the new helper did
not start, the server sent another version, the zip is not the helper, no readable key
is installed) holds that version until someone presses Try again. A failure that does
not (the download did not finish, its checksum or signature did not hold, the Mac shut
down in the middle) is tried again on its own, half an hour later,
then an hour, two, four, and every six hours after, and Screens shows it as retrying.
A failed update keeps the outputs off air longer than a good one: the new helper is
given its chance to start before the old one goes back. Measured with a build whose
browser host was missing, on the Mac above, it was 22 s from the old helper stopping to
its picture being back. An install run by hand and an update never overlap: whichever
starts second waits for the first (an install by hand up to three minutes).

It does not update a Mac nobody is logged in to (the new helper could not be started
and checked), nor start a helper someone quit at the Mac (to free a card for another
app, say): each waits, and Screens says why. It never runs anything it downloaded as
root: it swaps the app, which runs as the logged-in account. A change to the installer
itself, the agent file it writes for instance, reaches a Mac only when the installer is
run again by hand, and a release that needs that says so in its notes.

**What it trusts.** The app is downloaded over the network from the server, and
checked against the SHA-256 that same server publishes and against the release's
signature, made in CI with a key the server never has. The checksum says the download
is whole; the signature says it is the release's. A server, or anything that can answer
as the server on its address, can still tell a Mac *when* to update, but not hand it a
payload of its own: the signature is checked against the key installed with the
updater, which an update never replaces. See [Signed updates](#signed-updates) for what
the first install still trusts. The updater only ever asks the address recorded at
install, in a folder only root can write, never one a logged-in account or the network
can change (the state folder's `server` file, discovery); and what it installs runs as
the logged-in account, as the helper always has.

**Installed before this.** A helper installed by an installer older than 1.27.0 has no
updater, and needs the installer run once more, at the Mac, to get it. Its screens say
*Helper version unknown. Run the macOS installer once* once the server has been up
longer than a check takes. An updater installed before signed updates verifies the
checksum only, since the updater never replaces its own script; run the installer once
more to give it the key and the signature check.

**What Screens shows.** Each screen shown by a helper output has a line under its
device saying what the Mac's helper runs and what it was told: up to date, waiting
(with why, and until when), updating, retrying, updated, or failed and put back
(with why).
Screen settings > Device has the same as a **Helper** row, with **Update now** when
automatic updates are off and **Try again** after a failure. Both act at the Mac's next
check, within five minutes.

**Local Network after an update.** macOS keeps the Local Network answer by bundle id,
and the logs on a Mac running the helper show it kept across an ad hoc signed update.
If it ever asks again, the helper says so in its window and on its outputs, and since it
then cannot reach the server itself, the updater reports it: the screen's line and
`/log` say someone at the Mac has to choose Allow.

**Logs.** On the server, `[helper-update]` lines on `/log`: each Mac's decision when it
changes (waiting and why, going ahead, up to date), what it reports it did (updated,
failed and why, retrying and why, waiting for a login, the helper quit, Local Network
refused), Update
now pressed, and a Mac that stopped checking. Never one per check. On the Mac,
`/Library/Logs/StageUtility/helper-update.log`, the same decisions as the updater saw
them, with the download, the signature (`signature valid`, `signature missing`,
`signature invalid`, or `signature not checked` when no key is installed) and the swap.
A refused signature is reported to the server at the next check, so Screens shows it
as retrying or failed with the reason.

**Coming from the Chrome kiosk.** If the earlier agent is there
(`com.stageutility.kiosk`), the installer writes
`/Library/Application Support/StageUtility/migrated-from-kiosk` before it stops, swaps
in or starts the helper, because the helper reads the file once, when it launches. Once
the helper's agent is in, it stops the kiosk's agent and removes its LaunchAgent and
launcher. The file is written only for a Mac that has the kiosk's agent, never on a
fresh install, and a failure anywhere in the install takes it back and leaves the kiosk
as it was. The Mac keeps its device id, token and Chrome profile. The helper reads the
file and gives the Mac's main display the kiosk's own id and token, and turns it on, so
the screen the Chrome kiosk showed comes back by itself on that display. The Mac's other
displays are new outputs under *Not set up yet*. Deleting the file stops the helper doing
this. With nobody logged in the kiosk is replaced at the next login.

**Removing the helper.** `scripts/uninstall.sh` removes it, as root:

```sh
sudo ./scripts/uninstall.sh --dry-run   # say what it would do, change nothing
sudo ./scripts/uninstall.sh
```

A Mac with no checkout fetches it:
`curl -fsSL https://raw.githubusercontent.com/Cornerstone-Production/Stage-Utility/main/scripts/uninstall.sh | sudo bash`
(`bash -s -- --dry-run` previews). It stops the updater and removes its LaunchDaemon
and its folder first, so a run mid-update cannot put the app back, then stops the
helper with `launchctl bootout` in every account that has it loaded, and removes the
LaunchAgent and the app. It also
removes the Chrome kiosk's agent and launcher where `--browser` installed them, and
removes the Stage Utility server if one is on the same Mac (its launchd daemon,
`com.stageutility.server`, or `com.cornerstone.stage-utility` from an install that
predates that label). A copy of the helper opened by hand is not launchd's: the script warns that it is still running and leaves
it for you to quit from its menu bar icon.

It lists, and does not remove, the Mac's device id and token in
`/Library/Application Support/StageUtility` and each account's
`~/Library/Application Support/StageUtilityOutput` (`outputs.json` holds the outputs'
secret tokens). With the device id kept, installing again keeps the Mac's binding;
removing it makes the Mac a new device whose screens are claimed again.

It does not put back the sleep and screen saver settings: the installer turned off
display sleep, system sleep and the screen saver's idle time and password, and does
not record what they were. The script prints the commands to set them, or set them in
System Settings > Lock Screen.

By hand, as root: `launchctl bootout system/com.stageutility.output-updater` and remove
`/Library/LaunchDaemons/com.stageutility.output-updater.plist` and
`/Library/Application Support/StageUtilityUpdater`, then
`launchctl bootout gui/<uid>/com.stageutility.output`, and remove
`/Library/LaunchAgents/com.stageutility.output.plist` and
`/Applications/StageUtilityOutput.app`. The plist is what starts the helper at every
login, so removing only the app leaves an agent trying to launch a missing one.
`install-macos.sh --browser` on a Mac that has the helper prints these same commands
rather than running them.

**What a person still has to do, once, at the Mac.** macOS does not let a script:

- turn on **automatic login** (System Settings → Users & Groups). The helper's browser
  needs a logged-in session;
- answer the **Local Network** prompt the first time the helper opens ("Allow Stage
  Utility Output to find devices on local networks?"). Without it the helper cannot
  find the server or load its pages, and says so in its own window and on each output.
  It is the helper's one entry in System Settings > Privacy & Security > Local Network.
  macOS keeps the answer by bundle id, and the logs on a Mac running the helper show it
  kept across an update;
- check **Lock Screen**: require a password after the screen saver or display off is
  *Never*, and the screen saver and display-off times read *Never*. The installer sets
  them where macOS accepts it, and a managed Mac may not.

The installer prints this list when it finishes. On a Mac that is not coming from the
Chrome kiosk, the main display, the one with the menu bar, is off until you turn it on
in the helper's window.

## The Windows kiosk's launcher

The Windows installer writes the device's identity to `%PROGRAMDATA%\StageUtility\`
as before, and downloads the launcher, `kiosk-windows.ps1`, from the server it was
fetched from into that folder as `kiosk.ps1`. The download must be the one the server
names: the installer asks `GET /api/machine-updates/check`, as the updater does, for
the launcher's SHA-256 (updates held or not: the switch stops updates, not a first
install), saying what it downloaded, and installs the file only when its SHA-256 is
the one named and it parses. A server that does not answer, or names no SHA-256,
leaves the launcher as it was (none, on a first install) and the installer stops. This
shows the PC in Screens at once; the updater's first check takes over from there.
That proves the file arrived whole from this server over the same plain-HTTP
connection, not who sent it: anything that can answer as the server can name its own
digest. The first launcher is not checked against the release's signature: the
installer trusts the server it was run from in any case, and the launcher is served
from the server's own tree, so a server with no internet can still install one. Every
launcher the updater installs after it is. The updater script the installer also
downloads is only checked to parse, since the server names no SHA-256 for it, and the
release signing key it installs beside it (`release-signing.pub.xml`) is refused unless
it is a 3072-bit RSA key. A key already there is kept, and held to the same check: one
that fails it leaves the updater uninstalled, with a warning naming
`STAGE_REPLACE_SIGNING_KEY`. The scheduled task `StageUtilityKiosk`
runs it at every sign-in and every minute, as the account that ran the installer;
it finds the server and opens the browser on the device's `/enroll` address, by way
of a start page in its own folder, so the token is on no command line (see
[Discovery](#discovery) for what it takes as a server). The
discovery port is in the `port` file beside it (`STAGE_KIOSK_PORT` at install, 8789
by default). A launcher with no `device-id` or `token` opens nothing: it logs why
and exits 1, so Task Scheduler shows the task failed.

**Who can read and write what.** `%PROGRAMDATA%\StageUtility` holds the token and
the launcher the logon task runs, so the installer makes it before reading or
writing anything in it: owned by Administrators, inheriting nothing, full control
for SYSTEM and Administrators, and read for the account installing, which the
launcher runs as (under UAC that account's Administrators membership does not
count for the task, so it is named). No other account can read the token or add a
file. Program Files, where the updater, its key and `update-from` live, is
writable by administrators only, as Windows sets it.

A state folder that is already locked that way, with nothing in it that is a link or
that another account owns, is kept where it is. Any other (an older installer's,
which let any user add files and links, one another account made first, one whose
ACL was changed, one holding a file another account wrote) is moved aside whole, to
`%PROGRAMDATA%\StageUtility.old-<id>`, and a new, locked one is made in its place;
the installer says where it moved it. Before the move it stops the kiosk browser
running from that folder and disables the logon task; however the installer ends,
it enables that task again. A move that fails leaves the old install where it was,
so the screen comes back on it, and the installer says what to close before running
it again; a failure after the move leaves the screen dark until the installer runs
to the end. Only the `device-id` and `token` are carried over, and only as plain
files an administrator wrote, in the shapes the installer writes them (a GUID, and
48 hex characters), and the `token` only from a folder SYSTEM or Administrators
owned. Otherwise a new one is made, and the run ends with a warning,
`THIS SCREEN HAS A NEW TOKEN`: release the screen and set it up again (below). A `bound-to` holding a server
id, written by the account installing or an administrator, moves to the launcher's
own folder. Nothing else in the old folder is read: not a launcher, not a `server`
address (a PC pinned with `STAGE_SERVER` is pinned again by setting it for the
reinstall), not a link. The folder moved aside still holds what the old browser
profile's history kept, the `/enroll` address with the token in it, so before
anything is read from it, when SYSTEM or Administrators owned it, it is locked to
them: owned by Administrators, inheriting nothing, and every other ACE removed,
explicit ones included, so what is in it loses what it inherited. The new state
folder is locked the same way. A folder already there is relocked in one step, so it
never passes through a moment of inheriting from `%PROGRAMDATA%`, which lets every
user read and create files. A new folder inherits for the moment between its creation
and its lock, while it is still empty and holds no token; anything that appears in
it meanwhile stops the install. A folder that appears at that path in the moment
after the old one is moved aside was made by something else, and is refused, `was
made by something else while this ran`, with nothing written into it. The installer
sets Administrators as the owner of each file it writes there. The `token` in it is
deleted once it is carried over. A folder moved aside that turns out to be a link
is refused, `(a link)`. One another account made is left as it is: that account
could read everything in it all along, and as its owner could undo any lock, so
its token is not carried over. The folder moved aside is not
used again, and once the screen works it can be deleted. A state folder that is
itself a link is refused, with the message `(a link)`, and nothing is changed:
remove the link and run the installer again.

**An upgraded PC keeps a token others could read.** Before the folder was locked,
every local account could read the token, so on a PC upgraded from such an install
the token it keeps is one other local users may already have, and the server
accepts it until the screen is released. To replace it: delete
`%PROGRAMDATA%\StageUtility\token` in an elevated PowerShell and run the installer
again, which makes a new one. A PC whose old state folder another account made gets
a new token on the reinstall without this, and says so. Either way the server still
holds the old token, so the screen shows the holding screen. **Release** the screen
in its Screen settings, which drops the old token, then set it up again when the PC
appears under *Not set up yet*: the server pins the token the PC showed since the
release. Until the release, the old token still opens the screen.

The launcher writes only to its account's own `%LOCALAPPDATA%\StageUtility`: the
server binding (`bound-to`), the browser profile (`browser`), the start page the
browser opens (`start.html`, which holds the `/enroll` address with the token, so
that the browser's command line does not) and its log,
`kiosk.log`, one `[kiosk]` line for each failure or decision, never one a minute
for a launch that worked, kept under 256 KB with one older file beside it. A
launcher put in place by an older install's updater, before the installer has
been run again, reads `bound-to` from the state folder while its own folder has
none.

**Where it downloads from.** Every download, by the installer and by the updater,
is from that server itself, and follows no redirect: the server never answers one
with a redirect, so one is refused rather than followed elsewhere, or from `https`
down to `http`. The address in `STAGE_DOWNLOAD_FROM` if set, else
`STAGE_SERVER` (which also pins the PC to that server, as on a Mac), else the one the
server stamped into the installer when it served it, else the `server` file of an
earlier install. An installer saved and run by hand has no stamped address:
`$env:STAGE_DOWNLOAD_FROM = 'http://<server>'` first. With none, it stops and says
so, after making the state folder (and moving an old one aside, as above).

**Keeping it on the server's version.** The installer also puts
`kiosk-update-windows.ps1` in `%PROGRAMFILES%\StageUtility\kiosk-update.ps1` (only an
administrator can write there; it runs as SYSTEM) and registers the task
`StageUtilityKioskUpdate`, which runs it as SYSTEM every five minutes. Each run asks
the server (`GET /api/machine-updates/check`, the same check a Mac's updater makes)
whether its launcher, compared by SHA-256, is the server's. When the server says to
replace it, it downloads `kiosk-windows.ps1` to a temporary file in
`%PROGRAMFILES%\StageUtility`, checks its SHA-256 is the one the server named, checks
the release's [signature](#signed-updates) of it, `kiosk-windows.ps1.sig`, against the
key the installer left beside the updater, checks that it parses, and moves it over
`kiosk.ps1`. Nothing restarts: the new launcher
runs at the next sign-in, or the next time the browser exits. The launcher is the one
the running server started with: an update's new one is offered once the server has
restarted, with the signature that belongs to it. Before it downloads
anything it checks that only SYSTEM and Administrators own or can write the state
folder and `kiosk.ps1`, and that nothing in the folder is a link or owned by
another account (the same the installer refuses to keep), and after the move it gives `kiosk.ps1` the folder's ACL
rather than the one it was staged under. The installer stages its own downloads in
the same folder, never in `%PROGRAMDATA%`, where an older install let any user
create files. Any failure leaves `kiosk.ps1` as it was. The switch *Update Mac output
helpers and Windows kiosks with this server* (Settings > Advanced > Updates) holds
it, and **Update now** overrides that. Service times do not, since a file replaced
restarts nothing.

How a failure is held depends on whether it would happen again:

| Failure | Reported as | Then |
|---|---|---|
| The download of the launcher or its signature fails or times out, or the server has no signature to give (`signature missing`) | `retrying`, with the reason | Not downloaded again for 30 minutes, then 1, 2, 4 and at most 6 hours between tries while it keeps failing; the wait starts over on success or a new launcher. The PC still checks in every five minutes, so it stays listed |
| The SHA-256 does not match, the signature does not verify (`signature invalid`), no readable key is installed (`signature not checked`), the download does not parse, the server named no SHA-256, `kiosk.ps1` is a link, the state folder or `kiosk.ps1` is owned or writable by an account other than SYSTEM and Administrators, or a file in the folder is a link or owned by another account (`not replaced: … run the installer again to lock it`; a folder whose ACL was changed after install) | `failed` | The server does not offer that launcher again until someone presses **Try again** in Screen settings > Device |

A launcher updated more than a day ago is reported as `idle` again, so Screens stops
saying it takes effect at the next sign-in.

The server it asks is the address in `update-from`, beside the updater in Program
Files. The installer writes it from the address it downloaded from, which is
`STAGE_SERVER` when that pins the PC, so a pinned PC asks its pinned server. The
updater does not read the `server` file in `%PROGRAMDATA%`: it runs as SYSTEM, and
an older install's folder is writable by any user. What it last did is `status.json` beside the
updater, and its log, `kiosk-update.log` beside it, says each decision when it
changes, `[helper-update]`-tagged, as the server's `/log` does, including whether the
launcher's signature was valid. A PC installed before 1.27.0 has no updater and a
launcher written by the installer; run the installer once more to get both. An
updater installed before signed updates checks the digest only and has no key: run the
installer once more for both. An install from before the state folder was locked
keeps that folder's old ACL, and its updater, which predates the check, keeps
replacing the launcher in it: run the installer once more to lock it.

**Removing it**, in an elevated PowerShell. The updater first, so it does not put the
launcher back:

```powershell
Unregister-ScheduledTask -TaskName StageUtilityKioskUpdate -Confirm:$false
Remove-Item -Recurse -Force "$env:ProgramFiles\StageUtility"
Unregister-ScheduledTask -TaskName StageUtilityKiosk -Confirm:$false
Remove-Item -Force "$env:ProgramData\StageUtility\kiosk.ps1", "$env:ProgramData\StageUtility\port"
Get-ChildItem $env:ProgramData -Directory -Filter 'StageUtility.old-*' | ForEach-Object { cmd /c rmdir /s /q $_.FullName }
Remove-Item -Recurse -Force "$env:LOCALAPPDATA\StageUtility"
```

The `StageUtility.old-*` line removes old state folders a reinstall moved aside;
`rmdir` removes a link in one without following it, as `Remove-Item -Recurse` in
Windows PowerShell may not.
The last line is the launcher's own folder, for the account the kiosk ran as: run
it as that account.

That leaves the PC's `device-id` and `token` in `%PROGRAMDATA%\StageUtility`: with them
kept, installing again keeps the PC's binding, and removing them makes it a new device
whose screen is set up again.

## Signed updates

Every payload a machine updates itself from is signed in CI, as part of the release,
by a key the server never has: each Mac output helper zip, and the Windows kiosk's
launcher. The signature is RSA-3072 with PKCS#1 v1.5 over SHA-256, chosen because
both machines can check it with what they already have, macOS's `/usr/bin/openssl` and
Windows PowerShell 5.1.

The server serves each signature beside its payload, fetched from the release for its
own version and checked against the digest the releases API lists for it, like the zip:

| Request | |
|---|---|
| `GET /kiosk/StageUtilityOutput-<arch>.zip.sig` | The release's signature of that zip |
| `GET /kiosk/kiosk-windows.ps1.sig` | The release's signature of the launcher, which the server itself serves from its own `scripts/kiosk`. It verifies only when that file is byte for byte the one the release was built from (see below) |
| `GET /kiosk/release-signing.pub.pem` \| `.xml` | The public key, from `scripts/kiosk/release-signing.pub.pem`, as PEM and as .NET's `<RSAKeyValue>` |

Each signature is read once per version and cached beside the zips in
`cache/output-helper/<version>/`. A release that lists no signature answers `404`, and
the machine refuses the update. Each signature costs one more call to the releases API
the first time it is asked for, from the same 60-an-hour allowance.

**On a Mac**, a first install downloads the key from the server it was run from
(`/kiosk/release-signing.pub.pem`), verifies the zip with it, and writes it to
`/Library/Application Support/StageUtilityUpdater/release-signing.pub.pem`. The updater
verifies every update with `/usr/bin/openssl dgst -sha256 -verify` against that file
and never asks the server for a key. A key that is not a 3072-bit RSA public key is
refused at install, and no such key there holds an update as failed.

**On a Windows PC**, a first install downloads the key as `/kiosk/release-signing.pub.xml`
and writes it to `%PROGRAMFILES%\StageUtility\release-signing.pub.xml`, beside the
updater, where only an administrator can write. The updater verifies each new launcher
with .NET's `RSA.VerifyData` (SHA-256, PKCS#1 v1.5) against that file, which Windows
PowerShell 5.1 does with nothing installed, and never asks the server for a key. The
launcher is served from the server's own `scripts/kiosk`, so its signature holds only
while that file is the one the release was built from. `.gitattributes` marks it `-text`,
so git checks it out as the committed bytes on every platform, whatever
`core.autocrlf` says (Git for Windows would otherwise convert it to CRLF). A checkout
made before that attribute has the file CRLF until it is checked out again; the in-app
updater does that before it updates, for any file pinned this way that is byte for byte
the committed file once every CRLF in it is made LF, and says so on an `[updater]` line.
Any other change, a trailing space or a removed final newline included, is left for the
operator, and the update is refused on the dirty tree as before. A local edit
still breaks it: the server checks its own launcher against the release's signature the
first time it serves that signature, and says on a `[helper-update]` line when they do
not match, since every PC would then refuse the launcher as `signature invalid`. Once the
file is put right, restart the server: it serves the launcher it started with.

**What the first install trusts.** The installer itself, and the key it installs, come
from the server it is run from, over plain HTTP. So the first install trusts that
server, exactly as `curl ... | sudo sh` and `irm ... | iex` always have. From the first
update on, the key on the machine decides: a server, or anything answering in its place,
can still say *when* to update, but a payload it did not get from the release is
refused. A signature covers a payload, not a version, so a server can still offer an
older release that CI signed, and a machine installs it: a switch from the beta track
to main lowers the version on purpose, so going down is not refused. It cannot offer
bytes CI did not sign.

The installed key survives every automatic update check. Running the genuine installer
again keeps it too, and on a Mac verifies the new app against it, whatever server it
downloads from; only an explicit choice takes the server's: `--replace-signing-key` on
a Mac (`curl ... | sudo sh -s -- --replace-signing-key`), `$env:STAGE_REPLACE_SIGNING_KEY = '1'`
before the installer on Windows. But a reinstall fetches the installer itself from the
server (`curl http://<server>/kiosk/install-macos.sh | sudo sh`, `irm ... | iex`), and an
installer served by something answering as the server can write any key it likes. So a
reinstall from a server that is not trusted is a first install, with a first install's
trust.

**Rotating the key** is a new key pair, its public half committed in place of
`scripts/kiosk/release-signing.pub.pem` and its private half set as the
`RELEASE_SIGNING_KEY` secret (see [distribution](ops/distribution.md#the-release-signing-key)).
A machine keeps the key it was installed with, so it refuses every release signed with
the new one until its installer is run again with the replace choice above: on every
Mac and PC, from a server on the first release signed with the new key.

## Size

Two things say how big a screen is, and they can disagree:

- the **browser** reports CSS pixels on every platform;
- the **physical mode** is read from `/sys/class/drm` and put on the discovery
  probe. Linux only.

A disagreement is the useful part — `1280 × 720 (driving 1920 × 1080)` means the
desktop is scaled, which is the usual reason a 1080p panel renders a 720p layout.
Both are kept, and both are shown on the card and on the screen itself.

Only the device bound to a screen may report that screen's size. Opening a
display's URL in a browser to check on it does not overwrite it — otherwise a
phone held up to the wall would record itself as the screen.

## What survives what

The device id is generated once at install and stored outside any browser
profile:

| OS | Path |
|---|---|
| Linux / Pi | `/var/lib/stage-utility-display/device-id` |
| macOS | `/Library/Application Support/StageUtility/device-id` |
| Windows | `%PROGRAMDATA%\StageUtility\device-id` |

So clearing browser data, wiping a cache, resetting a profile, a reboot, a DHCP
change or the server moving all leave the binding intact. Re-running the
installer keeps the existing id on purpose.
The Mac output helper reads the same file. Each of its outputs is a device whose
id starts with it, so one Mac's outputs keep their bindings across a re-install.

You have to claim again only after a full OS reinstall or on different hardware —
which is a different device. Even then, if the MAC matches a screen that is
claimed but offline, Screens says so and offers to re-bind it.

## Bindings, and more than one server

A binding is to an **output**, not to a name — so a replacement Pi claimed as
*Left Mic Display* inherits that output's view, its slug and every QR code
pointing at it.

A claim names a screen that exists, and the device is sent only to that screen on
this server. Deleting a screen does not release the device bound to it: that device
shows the holding screen and logs `[kiosk] … does not exist` once. Screens has no
card to release it from, so release it with `POST /api/devices/release`
(`{"deviceId": "<id>"}`, see [API](reference/api.md)), and it can then be set up
again.

A device carries its own binding, which is what keeps two servers out of each
other's way:

- an **unclaimed** device shows on every server that hears it, which is harmless;
- the moment you claim it on one, its probe says so and every **other** server
  ignores it;
- **release** it, and the next answer from that server says it is no longer set
  up there. The device forgets that server, its probes stop naming it, and it
  shows on every server again, ready to set up on any of them.

A device learns all of this from the server's answer to its probe, which says
whether the device is set up on the server answering. It remembers a server only
once one says yes: a server that merely answered it, with a Screens page open, has
claimed nothing. When more than one server answers the same probe, the answer from
the server it remembers wins, then one from a server it is set up on, then the
first to arrive, on every kiosk agent. An answer the agent ignores for its shape
(see [Discovery](#discovery)) is dropped first, so it is never the first.

A Mac output helper output keeps probing every 30 s, so it hears a release within
half a minute. A Pi, Linux, macOS or Windows kiosk probes only when it starts, and
hands over to the browser once a server answers. To move one: release it, open
Screens on the other server, and restart the screen. Told at that probe that it is
released, it forgets the old server and probes again straight away, and the server
with Screens open answers it. A helper output set up nowhere follows the first
server that answered, so two Screens pages open at once do not pass its holding
screen back and forth, until a server sets it up.

A Mac output helper, macOS or Windows kiosk installed before servers said whether
a device is set up there remembers any server that answers it. Re-run its
installer (or update the helper) before releasing it, or it stays out of other
servers' reach. An older Pi or Linux kiosk never sent a binding, so it is free as
it is. Likewise a server that old is remembered on any answer by the helper and
the macOS and Windows agents, never by the Linux agent, until it is updated or the
device's `bound-to` file (`boundTo` in the helper's `outputs.json`) is removed by
hand.

No coordination between servers over bindings, and nothing about them to get out
of sync. (Two servers carrying one id is another matter: see below.)

A device that cannot reach the server that owns it keeps trying and says so on
screen. It does not re-home itself — a display that changed servers during an
outage would be worse than a dark one — but other servers can show it as *bound
elsewhere* behind an explicit force-claim, so recovering from a decommissioned
server does not need SSH.

A device marks its probe `unreachable` once its own server has left more than 30
probes unanswered, which is what makes other servers list it. Every agent (Pi and
Linux, macOS, Windows, and the Mac output helper) probes every 2 s for ten
unanswered probes, then every 30 s, and sets the flag from the 32nd. An older macOS shell
agent never sent it, and an older Windows one fetches the new launcher on its own
update; re-run a Mac kiosk's installer to make it appear on other servers.

## Two servers with one id

A server's id (`serverId` in its `settings.json`) is what every screen and Mac
output binds to. Two servers carrying the same id both answer those screens, which
then switch between them. A Mac output helper with no `server` file stays on the
address it loaded, logs it once, and says in its window that two servers answer for
the id; the note clears once no second address has answered for 75 seconds. A config restore is the usual way it happens, which is
why a restore keeps this server's own id unless told this box replaces the one the
config came from ([Restoring a config snapshot](ops/reliability.md#restoring-a-config-snapshot)).
A restore that keeps the id but brings the config's screens also releases every
screen set up here, because a binding names a screen id (`display-2`) that now
means the config's screen: each one shows under **Not set up yet**, to be set up
again.

The server finds such a twin itself, whatever made it. While discovery is on, it
sends a check when it starts (at boot, and after the restart a restore or the
discovery switch causes): the ordinary probe, naming its own id as the server it is
bound to. Every server with another id ignores it, and one with the same id
answers, whatever its version. A server of this version that hears another one
check for its id also takes that as the answer, so the second of two to start is
found by both.

- Another server found is shown on Home's **Needs attention** (one row per
  address), on **Advanced → Network → Server id**, and as a red mark on the
  Advanced row and the Network tab, and logged once on `[kiosk-responder]`.
- While one is heard, the check repeats every 60 seconds. An address clears after
  two checks in a row go unanswered, so within about two minutes of the other
  server changing its id or going away. A check that could not be sent (a
  server that booted before its network had an address, say) is tried again
  every 60 seconds until one goes out. Otherwise, with none heard, nothing repeats: two
  servers that are both already running when they first meet (a laptop install
  joining the network, say) are found when either next starts.
- **New server id…**, in the alert on that row, gives this server a new id, after
  a confirm. It is offered only while another server is heard with this one (the
  API refuses it otherwise, `409`), because every screen bound here refers to the
  id. The other server keeps the old id, and the screens both have set up stay
  with it. Screens set up only on this server are told by the other one that they
  are not set up there, are answered as set up here, and follow the new id on
  their own: a Mac output within 30 seconds, a kiosk the next time it starts.
  They learn it from the other server, so leave it running until they have moved.
  An older Pi or Linux kiosk that sends no binding of its own, set up on both, is
  answered by both until it is released on one. Nothing restarts, and the check
  runs again at once under the new id.
- The Server id row says what the last check found and when (*Checking for another
  server with this id…* for the three seconds its answers are counted), **Not checked** while
  discovery is off (nothing answers or checks), and why when the check could not
  be sent.
- A server older than this check answers it too, and also lists the server that
  sent it as a screen not set up yet, for 90 seconds at a time; while it is
  flagged, the 60-second re-check keeps it listed. That cannot be shaped away: an
  older server answers a probe bound to its own id from the same branch that lists
  it, so a check it would not list is one it would not answer, and an older server
  sharing the id would go unfound.

## Discovery

The device broadcasts a probe on **UDP 8789** and the server answers it unicast.
The port is adjustable, because AV gear is fond of odd ports: `kioskDiscoveryPort`
in the server's `settings.json` (default 8789), and `STAGE_KIOSK_PORT` for the
installer on the device.

![The Screens page with two screens found on the network, each offered Set up or Dismiss, and the count beside Screens in the sidebar](images/screens-overview.png)

- A device bound to **this** server is answered, unless the bindings cannot be
  read (below), so a display re-finds its
  server after an IP change with nobody present.
- An **unclaimed** device is always **listed**: the server records every one it
  hears, with no scan to open, so the banner, *Not set up yet* and the sidebar
  count are filled the moment anyone looks. A device not heard for 90 seconds
  drops out, and the list holds at most 256 unclaimed devices: the first heard are the ones kept, and the log says when it is full.
- An unclaimed device is **answered** only while a scan is open, which is for as
  long as a Screens page is open. A device loads its holding screen from the
  first server that answers it, so a server answering every new device at all
  times would race any other Stage Utility on the network for it. The answer is also what puts the holding
  screen, with its id, address and MAC, on the physical screen.
- While the server cannot read its record of which devices are bound to it,
  it answers **nothing** and lists nothing, rather than taking every device
  for unclaimed, and the device routes fail (`503`): a screen loading its page
  gets an error rather than the holding screen. To the screens it looks like the server being down. See [When a store file cannot be read](ops/reliability.md#when-a-store-file-cannot-be-read).

Where broadcast does not cross a VLAN, write the server address into a `server`
file beside the device id and discovery is skipped.

A Linux kiosk takes an address only as `http://` or `https://` (none means
`http://`), a host and an optional port, with nothing after it. The host is an IPv4
address of four 0-255 octets with no leading zeros, or a name of letters, digits, `.`
and `-` that does not end in `.` and whose last part is not a number or `0x`
followed by hex digits. The port is 1 to 65535 and not one the browser blocks (the
[Fetch standard's bad ports](https://fetch.spec.whatwg.org/#port-blocking), such as
22 or 6000). A server id is only letters, digits, `.`, `_` and `-`. The kiosk
ignores a `server` file, or a discovery reply, that is not in that shape, and says so in `journalctl -u stage-utility-kiosk`; the installer
refuses such a `STAGE_SERVER`. A Windows kiosk holds a `server` file and every
reply to the same rules, and says so in its `kiosk.log`; it also ignores a `server`
file that SYSTEM or Administrators do not own, or that is a link (an
administrator writes it, so one anybody else wrote could point the screen, and its
token, at a server of theirs), and finds the server by discovery instead.
A Mac's `--browser` kiosk holds a discovery reply to
the same rules, and skips a reply that fails them on one network without missing a
server answering on the next. It says so in the system log, which
`/usr/bin/log show --last 1d --predicate 'eventMessage CONTAINS "[kiosk]"'` reads. It holds its
`server` file to the same rules: one that is not such an address is ignored, with a
`[kiosk]` line in the system log, and the Mac finds its server by discovery instead. The
installer refuses such a `STAGE_SERVER` as the Linux one does. This is a check on form only. It does not
tell a Stage Utility server's reply from one sent by any other host on the network,
which a well-formed reply can still come from.

Anything on the network can answer a probe, so the Mac output helper holds every
answer to what a server sends. An answer whose `url` is not `http://` or `https://`
with a host and a port from 1 to 65535 that browsers do not block (no path, no user
name, no IPv6 literal), or
whose `serverId` is not 1 to 128 letters, digits, `.`, `_` and `-`, is not a reply.
With a `server` file, the helper reads answers only from that file's host's address
(a check of the source address, which a host on the network can forge): one from any
other address cannot bind or release the output or name its server, and the log
says `ignored an answer from <address>, which is not the server file's host` once per
search. A datagram that is not a reply is logged once, and the rest are counted until
the server next answers. The `server` file is held to the same address rule: one
that fails it is refused, with what is wrong ("a host with an underscore", "an IPv6
address", "a port outside 1-65535", "a port browsers block") as an error in the
helper's log and a note in its window. A refused file fails closed: no output looks
for a server or loads a page, rather than fall back to discovery, until the file is
fixed and the helper restarted (it reads the file when it starts). With no `server`
file, or an empty one, the helper uses discovery.

## Reliability, honestly

Not every platform is equal at this, and pretending otherwise is how a screen is
dark on a Sunday:

- **Raspberry Pi** — the intended home. Auto-login, blanking, browser flags and
  update policy are all controlled.
- **Linux desktop** — nearly as good, subject to whatever else the machine does.
- **macOS / Windows** — best-effort. They need automatic login enabled and sleep
  and screen lock turned off, and they live on a general-purpose OS that reboots
  for updates on its own schedule. Good for a laptop on a cart; not what to
  deploy for a permanent wall screen. On a Mac that is a screen for several
  outputs, use the [output helper](#installing-the-mac-output-helper); with
  `--browser` the installer sets up one Chrome kiosk.

The installers set what they can and print what is left. On macOS, automatic
login is not scriptable and the screen saver may not be; the helper installer sets
what it can. On Windows, automatic login is set in `netplwiz`.

## The prebuilt Pi image

Flash and boot, with no SSH step. Built by the **Kiosk image** workflow on
demand, not on every release — the image changes rarely, because what is on
screen is a web page from the server, so the payload updates itself and only the
OS and kiosk layer live in the image.

It runs the SAME `install-linux.sh` this server hands out, on first boot rather
than during the build: the device id and secret must be unique per SD card, and
generating them at build time would put one identity on every card ever flashed.

**Wi-Fi credentials are not in the image.** Raspberry Pi Imager already sets
SSID, password, hostname and SSH keys, and its customisation applies to this
image like any other Raspberry Pi OS one — so they go in at flash time, on the
machine doing the flashing. This repository is public; a released image must
never carry a credential or a site's server address.

## Mac output helper

A Mac running the **output helper** (a menu bar app) is not one screen but
several: each of its own displays and each port of a Blackmagic DeckLink or
UltraStudio card is a separate output. The helper announces one device per
output and the server sets each up like any other. A screen can therefore go out
over SDI from a Mac mini, and the SDI ports are not counted against the Mac's
limit on external displays.

Each output is a device of its own, with an id of the form
`<the Mac's device id>.<output key>`. A binding is to an output, so moving a
cable to another port moves which screen goes out where. All of a Mac's outputs
share its MAC addresses and hostname. Screens groups outputs by the Mac's id in
that name, not by MAC address: Intel Macs with a T2 chip report the same MAC, and
two of them stay two machines.

The probe gains an `output` object, otherwise the probe described under
[Discovery](#discovery):

| Field | |
|---|---|
| `kind` | `display` or `decklink`. A probe with any other kind is treated as a plain device |
| `name` | What the row calls it, for example `SDI 1 · Card A` |
| `port` | The physical port, for example `SDI 1` |
| `modes` | Optional. The video modes a DeckLink port reported, for example `1080p59.94` |

A probe without `output` behaves exactly as it always has. Every field is
bounded like the rest of the probe: names and ports at 128 characters, at most
24 modes of 32 characters each.

**On the server's own Mac.** The responder ignores a probe that carries one of
the server's own MAC addresses, because a kiosk agent on the server's machine was
never a wall screen. A probe with an `output` is let through, so the helper on the
server's Mac works.

The stored binding keeps the `output`, so a bound screen still names its port
while the output is off.

**On Screens.** The outputs of one Mac are grouped under the Mac in *Not set up
yet*: its hostname, OS, address and the DeckLink card its SDI ports are on once,
then a row per output, displays first and SDI ports after, each with the two
actions above and what it is: a display reads `Built-in display · 1920 × 1080`
and the refresh rate when the Mac reports one. An output that already has a
screen stays in the group, dimmed, saying which screen it is set up as and
whether that screen is showing. A Mac whose outputs are all set up is not
listed. Outputs of one Mac are not flagged *Looks like … same MAC address*
against each other; a device that is not an output keeps that hint. An output
set up as a new screen starts named for the output, not for the Mac.

A screen's card says `<hostname> · <port> · <mode>`: the Mac, the port, and the
video mode the port sends (a display shows the size it is driven at). Its
[Screen settings](features/operator-app.md#adding-a-screen) Device section shows the port and
card, whether the screen is online, **Format** (DeckLink ports only, from the
modes the port reported that the server accepts, otherwise all of them),
**Rotation**, the output's health and **Release**. Releasing asks first and returns the
output to *Not set up yet*.

**The output's switch** turns the port on or off from Screens. It is on the screen's
card and in the Device section as **Output on `<port>`**, one value shown twice. It belongs
to the output, the port on the Mac, not to the screen it shows: off stops that port
drawing, the screen keeps its view, URL and binding, and binding another screen to the
port leaves it off. Releasing the output forgets the switch: set up again, it is on. The helper hears it in the answer to its next health post (within
ten seconds), so nothing on the Mac listens for it. Until the Mac says it holds the new
value, the card reads *Turning off…* (or *Turning on…*); once it does, *Off on this
Mac*. An output that is off draws nothing and sends no figures, but keeps posting
every ten seconds so that it can be told to come back. Only an output that is set up
can be switched from Screens: one in *Not set up yet* has no secret to answer with,
and is switched in the helper's own window. A switch changed in the helper's window is
sent with an id for that change, taken once however many times it is sent again, and is the one report that overrides Screens; any other
report only says what the Mac holds. A Mac helper that predates the switch ignores it,
and Screens shows the output as off with the Mac not confirming.

**Format and rotation** are settings of the screen, not of the Mac: a DeckLink
port's video mode (`videoMode`, `1080p59.94` unless changed) and a quarter-turn
rotation for a monitor on its side (`rotation`, 0 unless changed). They are
written through `PATCH /api/outputs/:id`, are in every backup, and the helper
reads its output's record from `GET /api/outputs`. The helper applies rotation to
every output and opens each DeckLink port in its Format; see
[Running the helper](#running-the-helper) and the [API](reference/api.md).

**Health.** Each output reports every ten seconds, authenticated by the device's
own secret, and the server keeps the latest in memory only. It is shown with the
screen: frames per second, the percent of frames repeated because the page was
late, and the frames the card has dropped. A DeckLink output that has measured it
also shows its **latency**, in milliseconds from render to air; the line is absent
until the helper reports one. Latency is information only and does not count
towards *struggling*. Three reports running with frames dropped or 5% or more
repeated mark a DeckLink output **struggling**, and three clean ones in a row clear it. A display output is never marked: its rate comes
from the display link, which stops while the display sleeps or the screen is
locked, so it can report 0 fps while healthy, and Screens shows that as a dash. A
struggling output also puts a warning on its screen's card, under the preview: the
port, what the report shows (the percent of frames repeated, the frames the card
dropped) and what to check. A reading that stops being refreshed is dropped after
60 seconds. Until one arrives, the Device section says the helper has not reported
yet; after one was dropped, that it stopped reporting; and for a screen no page is
showing, that it is offline.

### Running the helper

Build it with `helper/macos/build-app.sh --arch arm64` (or `x86_64`; macOS 14 or later,
and the Command Line Tools are enough). That downloads the pinned Chromium Embedded
Framework, checks its checksums, and writes `StageUtilityOutput.app` for that
architecture, about 325 MB, signed ad hoc. It renders every screen in Chromium, as the
Raspberry Pi kiosks do. Open it: the menu bar icon opens its window, where each of the
Mac's displays and DeckLink ports has a switch and a status line. Launching it again
brings the window back, and so does Control-Option-Command-O from any app, which is
the way back when an output covers the menu bar icon. Where `/Library/LaunchAgents/com.stageutility.output.plist`
exists, it starts at every login from that LaunchAgent, and the window says "Starts at
login (installed)"; the installer writes the file, see
[Installing the Mac output helper](#installing-the-mac-output-helper).

**DeckLink outputs.** Each output port of a Blackmagic DeckLink or UltraStudio card
appears under *Not set up yet* as its own output, named as Blackmagic's driver names
it ("DeckLink Duo 2 (3)"), with the formats the port can play, and is set up like a
display. It needs Blackmagic's **Desktop Video** driver, 12.0 or later, installed on
the Mac; without it there are no DeckLink outputs and the helper's window says so.
**Restart the helper after installing or updating Desktop Video**: it looks for the
driver only when it starts. The screen's **Format** (1080p59.94 unless changed) is the
mode the port is opened in; a change reopens it, and a format the port does not have
is refused, with the reason on that output's line in the helper's window. Rotation
applies as it does on a display. A card unplugged keeps its screen and comes back by
itself when plugged in again. A connector set as an input in Desktop Video Setup is
not an output: the window lists it as "Set as an input in Desktop Video Setup", and it
appears under *Not set up yet* within about 10 s of being set as an output. A DeckLink
output runs 20 ms behind its page at 1080p59.94, and its line in the window says how
far behind it is.

Flags, for a Mac nobody is looking at: `--show-window`, `--list-outputs` (reads the
stored state and exits), `--new-token <output key>` (below), `--dump-frames <dir>` (a PNG of every output and of the window
every 5 s, with no Screen Recording permission), `--discovery-port <n>`, `--log-stderr`,
and, for development, `--virtual-sdi <n>` (n SDI outputs with no card behind them,
offering every format, so the whole card path runs on any Mac), `--test-pattern
latency` (a clock on every output, to photograph two side by side), `--frame-timings
<file>` and `--head-start`/`--fill-lead <ms>`. The log is the unified log, subsystem
`com.stageutility.output`.

**Local Network permission.** One permission, for the app, covers the helper: it finds
the server, loads every output's page and posts health under it. It is asked for the
first time the helper reaches the network, and lives in System Settings > Privacy &
Security > Local Network. A server on the same Mac does not need it.

**When an output cannot load its page** it shows "Can't reach `<server host:port>`",
and keeps trying (after 2, 4, 8, 16, then every 30 s). It never shows Chromium's error
page, which printed the whole address, the output's secret token included. When the
failure looks like Local Network access being off (no route to a server on the local
network that has answered this output's probes since its loads began failing, or every
broadcast probe refused), a second line says
where to turn it on. The helper's log has one line per run of failures, with the error.

**What an output talks to.** Health posts, which carry the output's token, and the
read of the server's screens never follow a redirect: a `3xx` is the answer, and the
log says the post was refused with that status. Each request gives up after 10 s in
all.

An output's page goes only to its server's address (scheme, host and port) and the
helper's own pages. A page that moves itself anywhere else (a link, `location=`, a
meta refresh) stays where it was, and a redirect to anywhere else counts as a failed
load: the output shows "Can't reach" and tries its server again. Either way the log
has `[cef] <output>: cancelled … an output goes only to its server`, once per site.
A server served over `http://` that redirects to `https://` is another address, so
point the helper at the address that answers.

**Replacing an output's token.** If an output's token has been seen (an older helper
showed it on air in Chromium's error page), give that output a new one: quit the
helper from its window, run
`/Applications/StageUtilityOutput.app/Contents/MacOS/StageUtilityOutput --new-token <output key>`
(the key is the first column of `--list-outputs`), and start the helper again. The
server still holds the old token, so the output shows the holding screen and the server
logs `[output-helper] <device id> showed a token other than the one pinned`. **Release**
the screen in its Screen settings, which drops the old token, then set the output up
on that screen again when it appears under *Not set up yet*: the server pins the token
the output showed it since the release. Until the release, the old token still opens
the screen; if the output stays on the holding screen and the mismatch line comes
back, something else showed the old token first, so release and set it up again.

Where `/Library/Application Support/StageUtility/migrated-from-kiosk` exists, the Mac
was a Chrome kiosk and keeps its screen: its main display takes over the kiosk's device
id and secret. The installer writes the marker, see
[Installing the Mac output helper](#installing-the-mac-output-helper).

Everything else about it (state files, discovery, health, rotation, DeckLink outputs,
Chromium and its sandbox, the Local Network permission, recovering an output from a
server that is gone) is in [helper/macos/README.md](../helper/macos/README.md), and the
DeckLink layer itself in [helper/macos/DECKLINK.md](../helper/macos/DECKLINK.md).

## Removing one

*Release*, on the screen's card, unbinds it: the screen keeps its view and its
slug and simply has no machine showing it, and the device returns to the holding
screen.

Uninstalling the agent leaves the device id in place, so reinstalling on the same
machine does not orphan the binding.
