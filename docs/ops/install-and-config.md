# Install and configure

Node ≥ 24, on Linux, macOS or Windows. The only platform-specific part is how it
auto-starts.

## Install

Two supported ways in, both equally current — they install the same release from
the same published archives. Nothing to clone, no Node to install, no build step:
the download carries its own runtime.

**Linux and macOS** — one line. The right choice for a Pi or a server, because
it registers a system-wide service that starts at boot rather than at login.

```bash
curl -fsSL https://raw.githubusercontent.com/Cornerstone-Production/Stage-Utility/main/install.sh | sudo bash
```

**Windows** — in an Administrator PowerShell:

```powershell
irm https://raw.githubusercontent.com/Cornerstone-Production/Stage-Utility/main/install.ps1 | iex
```

The one-line installers work out which build this machine needs, verify the
download against the published checksums, register an auto-starting service, wait
for the server to answer, and print the address to open. If any of that fails
they stop before writing anything.

Both install ffmpeg, which the Video relay's audio conversion needs (see
[ffmpeg](../integrations/video-feeds.md#ffmpeg)), as a best-effort step that never
fails the install: `install.sh` uses `apt-get`, `dnf` or `pacman` when it runs as
root and ffmpeg is missing; `install.ps1` runs `winget install --id Gyan.FFmpeg -e`
when `winget` exists. On macOS run `brew install ffmpeg` (the Homebrew formula
installs it). Video works without it.

| Platform | Architectures | Auto-start | Installs to |
|---|---|---|---|
| Linux (Pi or server) | x64, arm64 | systemd | `/opt/stage-utility` |
| macOS | Apple silicon, Intel | launchd | `/usr/local/stage-utility` |
| Windows | x64 | Scheduled task | `C:\Program Files\Stage Utility` |

A 32-bit Raspberry Pi OS is not published; the arm64 build runs on a 64-bit one.

Options for the one-line installers:

| | |
|---|---|
| `STAGE_TRACK=beta` | install a prerelease instead of stable |
| `STAGE_VERSION=v1.9.2` | pin an exact release |
| `STAGE_REPO=you/fork` | install from a different GitHub repository, for testing a fork |
| `STAGE_PORT=8080` | serve on a different port |
| `STAGE_DATA=/srv/stage` | put config and history somewhere else |
| `STAGE_PREFIX=/opt/stage` | install to a different prefix |
| `STAGE_USER=svc` | the account the service runs as — Linux and macOS only. Default `stage-utility` on Linux (created if it does not exist), `root` on macOS |
| `STAGE_NO_SERVICE=1` | install the files, register nothing — Linux and macOS only |

**Where they go matters.** In a `curl … | sudo bash` pipeline, a variable placed
at the front is set for `curl`, not for the shell that runs the script — the
installer never sees it and quietly installs the defaults. Put it on the `bash`
side, via `env`:

```bash
curl -fsSL https://raw.githubusercontent.com/Cornerstone-Production/Stage-Utility/main/install.sh \
  | sudo env STAGE_PORT=8080 bash
```

`sudo env VAR=…` rather than `sudo VAR=…`: sudo may refuse to set a variable it
was not configured to allow (see `setenv` in `sudoers(5)`), and it refuses
silently. `env` applies the assignment itself, so it works on any machine.

On Windows the script runs in the current PowerShell session, so a plain
assignment on the line before is enough:

```powershell
$env:STAGE_PORT = "8080"; irm https://raw.githubusercontent.com/Cornerstone-Production/Stage-Utility/main/install.ps1 | iex
```

### Installing a beta

Betas are cut from the `beta` branch at the top of the hour after a merge, one prerelease for everything merged since the last tag, and carry the same
verification as a stable release — CI has to pass before the tag exists. They
are the right choice for a spare machine you are testing on, and the wrong one
for the machine running Sunday.

Note the URL: a beta install fetches the installer from the **`beta` branch**,
not `main`. `main` only moves when a stable release is cut, so an installer fix
already shipped to beta would not reach a beta install for days — and the fix it
is missing may be the one that lets it install at all. In-app updates do the
same on your behalf: a beta box runs beta's installer, a stable box runs main's.

**Linux and macOS**

```bash
curl -fsSL https://raw.githubusercontent.com/Cornerstone-Production/Stage-Utility/beta/install.sh \
  | sudo env STAGE_TRACK=beta bash
```

**Windows** — in an Administrator PowerShell:

```powershell
$env:STAGE_TRACK = "beta"; irm https://raw.githubusercontent.com/Cornerstone-Production/Stage-Utility/beta/install.ps1 | iex
```

To pin one exact version instead of "newest on the track", add
`STAGE_VERSION=v1.10.0-beta.30` the same way.

**Re-running the installer upgrades in place — do not uninstall first.** It
unpacks the new release beside the current one, flips the `current` pointer,
rewrites the service definition and restarts it, then waits for the server to
answer before reporting success. Nothing in the old data directory is deleted, but
a re-run without your original options (below) registers the service with the
defaults, which can be a different one. The previous release stays under
`releases/` to go back to:

```
/usr/local/stage-utility/
  releases/1.9.5/
  releases/1.10.0-beta.33/
  current -> releases/1.10.0-beta.33
```

The one thing it does not remember is your **options**. They are read from the
command, not from the existing install, so re-pass any `STAGE_PORT`,
`STAGE_DATA` or `STAGE_PREFIX` you used originally — otherwise the new service
is registered with the defaults and will not find data written somewhere else.

On a Mac whose daemon is still registered as `com.cornerstone.stage-utility`, a
re-run stops that job, removes its plist and registers `com.stageutility.server`
in its place, printing the data directory and port the old daemon used and
warning if this run's differ. In-app updates leave the registration as it is.

An install already running does **not** need reinstalling to change track:
**Settings → Advanced → Updates → Update track** switches between main and beta in place,
in either direction, and keeps your configuration. Use that unless the box is
too old to update itself.

A beta box follows prereleases *and* stable releases, so it is never held back
from the release its own prereleases produced. See
[Releases and distribution](distribution.md#tracks).

After that, update from **Settings → Advanced → Updates** — see
[Releases and distribution](distribution.md).

### From a checkout instead

For development, or to run a modified copy:

```bash
npm ci
npm run build
npm start          # → http://localhost:8788/
```

`sudo ./scripts/install.sh` registers a systemd service from a checkout, building
from source and requiring Node ≥ 24 on the machine. Re-run after a `git pull`, it
builds with the running service left up and stops it only to restart on the new
build; if the install fails after that stop, it starts the service again on the
build it had. `sudo ./scripts/uninstall.sh` removes it. Step-by-step per platform is in [INSTALL.md](../../INSTALL.md).

### Homebrew

On macOS or a Linux workstation, [Homebrew](homebrew.md) is a supported
alternative: it runs the app as a user agent that starts at login (port 8788),
rather than a system service that starts at boot; port 80 is served only where
that account may bind it. Updates work from
**Settings → Advanced → Updates** the same way.

## Uninstalling

Every method leaves two things behind: the **service registration** that starts
it at boot, and the **data directory** holding your configuration, history and
encryption key. Removing the service is safe and reversible; the data directory
is deliberately never removed for you.

Remove the service first. A registration left behind keeps starting a server
that fights the new one for port 8788 — including after you have switched to a
different install method, where it looks like the new method is broken.

**From a checkout, the script does all of this for you:**

```bash
sudo ./scripts/uninstall.sh --dry-run   # say what it would do, change nothing
sudo ./scripts/uninstall.sh             # systemd + launchd + the install tree + the Mac output helper
./scripts/uninstall.sh --brew           # Homebrew — WITHOUT sudo
```

It removes only what is actually present, never touches the data directory, and
prints where that directory is. A server's unit or plist and its install tree are
removed only once systemd or launchd confirms the server has stopped; one still
running (a masked unit, a systemd it cannot reach) is left in place with a warning
(`… did not stop it, so … is left in place`), and the script ends `Done, with
problems above.` and exits 1. Stop it, then run the script again. If you installed to
a custom `STAGE_PREFIX`, pass the same value to the uninstaller; it refuses a prefix
that is empty, `/`, or has fewer than two path components (`/opt`, `/usr`, `/home`),
after resolving links, before it stops or removes anything. It also leaves a folder
that holds no `current/`, `releases/` or server entry point, since that is not an install. Homebrew is separate and unsudoed on purpose:
brew refuses to run as root, and its agent lives in your own `gui/<uid>` domain,
which root cannot reach.

On a Mac that shows screens it also removes what `kiosk/install-macos.sh`
installed: the Stage Utility Output helper (stopped in every logged-in account,
then `/Library/LaunchAgents/com.stageutility.output.plist` and
`/Applications/StageUtilityOutput.app`), or the Chrome kiosk's agent and launcher
from `--browser`. The Mac's device id and token
(`/Library/Application Support/StageUtility`) and each account's output settings
(`~/Library/Application Support/StageUtilityOutput`, which holds secret tokens) are
listed, not removed. The installer turned off display sleep, system sleep and the
screen saver, and did not record what they were, so the script prints the commands
to set them again instead of guessing. A helper copy someone opened by hand is not
launchd's: the script warns that it is still running and leaves it for you to quit.

Without a checkout, the per-method commands below are the same thing by hand.

**Linux** (one-line installer or a checkout)

```bash
sudo systemctl disable --now stage-utility
sudo rm /etc/systemd/system/stage-utility.service
sudo systemctl daemon-reload
sudo rm -rf /opt/stage-utility            # the install; data lives elsewhere
sudo userdel stage-utility                # the service account, if unused
```

**macOS** (one-line installer)

```bash
sudo launchctl bootout system/com.stageutility.server   # stop it now
sudo rm /Library/LaunchDaemons/com.stageutility.server.plist
sudo rm -rf /usr/local/stage-utility
```

The `bootout` matters on its own: deleting the plist stops it coming back at
boot, but leaves the running process serving until the machine restarts.

Installs made before the label `com.stageutility.server` was introduced are
registered as `com.cornerstone.stage-utility`; use that name in the first two
commands. In-app updates keep an install on whichever label it has. Re-running the
installer moves an old one to the new label: it stops the old job, deletes its
plist and registers the new one. `scripts/uninstall.sh` removes whichever it finds.

**Windows** — Administrator PowerShell

```powershell
Stop-ScheduledTask -TaskName StageUtility -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName StageUtility -Confirm:$false
Remove-Item "$env:ProgramFiles\Stage Utility" -Recurse -Force
```

**Homebrew** (no `sudo` — brew refuses to run as root)

```bash
brew services stop stage-utility          # or stage-utility-beta
brew uninstall stage-utility
launchctl bootout "gui/$(id -u)/homebrew.mxcl.stage-utility" 2>/dev/null || true
rm -f ~/Library/LaunchAgents/homebrew.mxcl.stage-utility.plist
brew untap Cornerstone-Production/stage-utility   # optional
```

**The last two lines are the ones people skip, and they are the ones that
matter.** `brew uninstall` does not stop or unregister the service, so the keg
can be deleted while its agent keeps running — the process then serves from
files that no longer exist (version `0.0.0`, no settings page) and holds port
8788 against whatever you install next. Uninstalling Homebrew to try the
one-line installer, and finding the new install "broken", is this and nothing
else. The stale label is also what makes every future `brew services start`
fail with `Bootstrap failed: 5: Input/output error`, permanently, across
reinstalls, until something boots it out.

### The data directory

Left intact by every command above, because it holds config, history, and the
encryption key that makes stored secrets readable. Remove it only when you mean
to, and take a backup first if the machine may be rebuilt
(**Settings → Advanced → Data → Backups → Config snapshot**, or copy the directory).

| Install | Data directory |
|---|---|
| Linux (one-line) | `/var/lib/stage-utility` |
| macOS (one-line) | `/usr/local/var/stage-utility` |
| Windows | `%ProgramData%\stage-utility` |
| Homebrew | `$(brew --prefix)/var/stage-utility` |
| Checkout / dev | `~/.stage-utility` |

A custom `STAGE_DATA` at install time overrides these; the running server reports
its own path as `dataDir` at `/api/version`.

If the main port is already held when the service tries to bind it, the log
names the holder rather than just its pid: if it answers `/api/version` as
another Stage Utility, the retry line gives its version, pid and data
directory, so a second copy started by hand (or a leftover unit from an old
install) is obvious instead of an hour of remote diagnosis. And if this
process itself resolved the home-directory default (`~/.stage-utility`) while
the platform's installed-service data directory above also holds a
configuration, it warns about that on its own `/log` on startup — the case
where the accidental second copy is the one that won the port and is the only
one an operator can actually reach.

## Updates

**Advanced → Updates** works however the server was installed, and so does
switching between the stable and beta tracks. A live service or an active
recording blocks an update until you override.

**It keeps serving while it updates.** The new version is downloaded, verified
and swapped into place while the current one is still running, and only then is
the server asked to exit so its service manager relaunches it. The interruption
is a single restart, not the length of the download.

What actually happens depends on the install:

| Installed by | How it updates |
|---|---|
| the one-line installer | re-runs the current installer, which downloads, verifies the checksum, swaps, and restarts |
| Homebrew | `brew update` and `brew upgrade` on its own formula, then restarts the service. See [Homebrew](homebrew.md) |
| a git checkout | fetch, reinstall if the lockfile moved, rebuild if the UI changed, restart |

On Linux the update runs as the service account rather than root — it only has
to write the install directory, which that account owns. One consequence for a
box installed before 1.10.0: port 80 used to be granted to a specific release's
runtime, so the first in-app update moves off it and `:80` stops answering.
`8788` is unaffected, and re-running the installer once with `sudo` restores it
permanently. The update log says so when it happens.

There is no extra tooling requirement on any platform. If the app cannot work out
how it was installed, it refuses and says so rather than starting something it
cannot finish.

A server follows **release tags, not the tip of its branch**. Tags are cut only
after lint, type-check, tests and the build all pass, so a failed build cannot
reach a display; work that has merged but not yet released is reported as such
rather than counted as an available update. A git checkout installs a release only
once its signed manifest verifies against the release signing key it already has
([A release must be signed](updates-and-logs.md#a-release-must-be-signed)). A branch
with no tags has nothing signed to install: its tip is followed only by an update
run by hand with `STAGE_UPDATE_ALLOW_UNSIGNED=1`.

Two tracks: **main** takes stable releases only, **beta** takes prereleases too.
Switching tracks reinstalls and rebuilds.

## Development

Two terminals, from the repo root:

```bash
npm install
npm run server     # backend on :8788
npm run dev        # Vite with hot reload on :3000
```

Then open `http://localhost:3000/` for Home, or
`http://localhost:3000/settings`. Vite proxies the API and image paths to the
backend, on `STAGE_UTILITY_PORT` when that is set.

## Configure

Everything is configured in the app — nothing lives in the repo. Open the
server's address and work down the sidebar; what each page is for is in
[The operator app](../features/operator-app.md).

**Integrations** — connect Planning Center first, since the plan drives everything
else. Enter an App ID and Secret from a
[PCO Personal Access Token](https://api.planningcenteronline.com). Add whatever
other gear you run; each integration is independent and shows its own connection
state. See [integrations](../integrations/README.md).

**Plan** — Auto follows the next upcoming service and rolls forward after it ends;
Manual pins one, and its picker also lists the last 30 days so you can point the
screens at a service that has already happened. Active Service Types limits which
types Auto considers, and the plan switcher setting beside it chooses how the Mic slots
page's and layout editor's switcher steps — within one type, or across every active type by date.
See [Switching plans in the editor](../slots.md#switching-plans-in-the-editor).

**Screens** — build the content and route it to your physical screens. A view is a
mic slots view, dashboard, stage screen, transcription, ServiceCue rundown, SPL rundown, calendar, or a
custom layout you design on a canvas; build once and route it to any number of
screens, each with its own URL. **Mic slots**, beside it in the sidebar by default, edits the
[slot boards](../slots.md#the-mic-slots-page) those views show.

**Branding, Automation, History, Baptisms, Patch** — appearance, event-driven
rules, recorded services, the baptism timer and the stage patch sheet.

**Advanced** — updates and the update track, the server log, the sidebar and context bar layout, the public ServiceCue link,
kiosk devices and the server id they bind to, time zone and clock format, the
public address, host names, how integrations back off between services, backup
and restore, automatic backups, and the data archive.

**Host names** lists the DNS names this server answers to, its defence against DNS
rebinding ([SECURITY.md](../../SECURITY.md)). IP addresses, names with no dot and
names under `.local` always work. A screen, panel or Home Assistant that opens the
app by any other name, such as `stage.example.org`, needs that name on the list
before **Refuse names not on the list** is turned on: names that reach the server
wait on the card to be accepted or dismissed, and the sidebar counts them.
Turning refusal on opens a confirmation listing every listed and waiting name
with when it was first and last seen. Names already on the list are ticked and
every waiting name is not; the list becomes exactly the names ticked, and
Cancel changes nothing. The name you are using stays on the list, so you cannot
lock yourself out. The server logs a `[security]` line with how many names were
kept and how many left out. Removing a name from the list asks first, and says
so when it is the name you are using; while refusal is on, the server refuses to
remove that one, with a `[security]` line, so remove it from the server's IP
address or turn refusal off first. Change the list from the server's IP address or a
name already on it.

### Time zone

Set this if the server's own clock is not your local zone. Servers and containers
commonly run UTC, and a UTC clock rolls its date mid-evening everywhere west of
Greenwich — 19:00 in Chicago, 16:00 in Los Angeles.

The setting shows what the host clock reads plus a live clock in the zone you
pick, so a wrong one is obvious immediately. It governs which day a service is
filed under, the scheduled update window, and the day-of-week and time-of-day
automation conditions.

It also governs the dates the app writes for you to read:

- the date in the name of every downloaded file: config, archive, view, plan, patch and
  Video feeds exports
- the plan dates in the editor's plan switcher and its pill, and in the Mic slots
  **Copy from** dialog
- the clock in the ServiceCue header, and the plan dates in the ServiceCue page's
  plan list, which reads Planning Center's own zone for the plan first when it has
  one
- every other clock and stamp the app draws: the context bar, the Dashboard, Stage
  display and SPL rundown clocks, the layout Clock object, the times and dates in
  History, and the dates in Advanced (last backup, last update check). They also
  follow **Clock format**. A few readings stay on the browser's own clock because
  they describe this session rather than the venue: the Video feeds retry and
  since times, the integrations' Synced time, the Automation log and run results,
  and a score card's game start.

Left unset, each of these follows the server's clock, never the zone of the
browser viewing it (a page the server cannot tell its host zone to, such as the
public ServiceCue page, falls back to its own browser's). The setting does not govern whether a live service is
recorded: that is deliberately independent of the clock.

Setting the host's own zone (`timedatectl set-timezone America/Chicago`) also
works and is worth doing for sane log timestamps, but the app no longer depends on
it.

## URLs and ports

| Surface | Development | Production |
|---|---|---|
| Home, and everything an operator does | `localhost:3000/` | `http://<host>/` |
| A display | `localhost:3000/display-1` | `http://<host>/display-1` |
| Settings | `localhost:3000/settings` | `http://<host>/settings` |
| ServiceCue | `localhost:3000/servicecue` | `http://<host>/servicecue` |
| API and SSE | proxied to `:8788` | `http://<host>/api/*` |

Every address is in [Display URLs](../display-urls.md).

The server binds `0.0.0.0:8788`, and also `:80` where the process is permitted, so
URLs need no port — `8788` always stays up either way. If `:80` is refused it
says why in the log once and keeps retrying; nothing else is affected.

## Environment

Set at install time by the installers, and read by the running server. Nothing
here is required — every one has a working default.

| | |
|---|---|
| `STAGE_UTILITY_DATA` | Where configuration, history and the encryption key live. Default `~/.stage-utility`; the installers set their own, above |
| `STAGE_UTILITY_PORT` | The main port: digits only, 1-65535. Default `8788`; any other value is ignored with a `[server]` line in the log and the default is used |
| `STAGE_UTILITY_FRIENDLY_PORT` | The extra port-free listener. Default `80`; `0` disables it |
| `STAGE_UTILITY_LOG_TOKEN` | Require `?token=…` on `/log`, `/api/log` and `/api/prodcom/transcript/raw` (the [unredacted transcript](../integrations/prodcom.md#sensitive-keywords)). Unset leaves them open on the LAN |
| `STAGE_UTILITY_KEY_FILE` | Read the encryption key from a path of your own instead of beside the secrets — see [Reliability](reliability.md#backups) |
| `STAGE_UTILITY_KEY` | The key itself, as raw base64 or hex. No key file is read or written |
| `STAGE_UTILITY_ROOT` | The install directory, when it cannot be worked out. Ignored unless it holds a `package.json` or a `VERSION` |
| `STAGE_UTILITY_INSTALL_KIND` | `git`, `tarball` or `homebrew`, when the updater cannot tell. Normally inferred |
| `STAGE_UTILITY_DEBUG` | `1` logs every Planning Center and HTTP request. Noisy; for diagnosing, not for running |

Per-integration debug logging: `PP_DEBUG`, `PRODCOM_DEBUG`, `RESI_DEBUG`,
`SHURE_DEBUG`, `SENNHEISER_DEBUG`, `SPECTERA_DEBUG` — each `1` to turn on.

The `STAGE_*` variables in the installer table further up are read by the
installer scripts only, not by the server.

**Set by the supervisor, read by the server.** `INVOCATION_ID` and
`JOURNAL_STREAM` (systemd) and `XPC_SERVICE_NAME` (launchd) are how the server
tells that a service manager started it, so it knows whether a deliberate restart
will be followed by a relaunch. Nothing to set.

**Kiosk installers.** The scripts a screen runs (`/kiosk/install-*`) read their
own variables, set on the command line of the machine being set up:

| | |
|---|---|
| `STAGE_SERVER` | Pin the device to one server's address, for a network where discovery does not reach it. All three installers |
| `STAGE_KIOSK_PORT` | The UDP port the device broadcasts its discovery probe to. Default `8789` |
| `STAGE_KIOSK_UID` | Linux only: the numeric id of the account the kiosk browser runs as. Default `1000` |
| `STAGE_DOWNLOAD_FROM` | macOS and Windows: the server to download the output helper, or the Windows launcher, from, without pinning the device to it. The device's updater asks that server from then on. See [Installing the Mac output helper](../kiosk-devices.md#installing-the-mac-output-helper) and [The Windows kiosk's launcher](../kiosk-devices.md#the-windows-kiosks-launcher) |

**Tooling and tests.** `STAGE_UTILITY_TEST_RELEASE_BASE` points the Mac output
helper download, and the releases API call that gives its digest, at a test server
instead of GitHub, and the server logs a notice when it is set. `STAGE_UTILITY_RELEASE_NOTES_DIR` redirects where
the release-notes script looks for notes. `PRIVATE_TERMS` and `REQUIRE_TERMS` are
read by the public-hygiene check in CI, described in
[Contributing](../contributing.md#public-hygiene). None of these has a use in
running an install.
