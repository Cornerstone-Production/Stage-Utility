# Installing Stage Utility

Stage Utility is a web/server-only app: a small Node backend serves the kiosk
display, the settings UI, and a phone control panel — on port **8788**, and (by
default, where the process is allowed to) **also on port 80** so displays can use
a URL with no port (`http://<server-ip>/`). Port 8788 always stays available.
It runs anywhere Node runs.

> **Port 80 is best-effort.** If the process can't bind it (no privilege, or the
> port is already in use), the app logs a note and keeps serving 8788 — it never
> fails to start. The Linux installer grants the needed privilege automatically
> (see below). Disable the port-80 listener with `STAGE_UTILITY_FRIENDLY_PORT=0`.

## Most people want the one-liner

```bash
curl -fsSL https://raw.githubusercontent.com/Cornerstone-Production/Stage-Utility/main/install.sh | sudo bash
```

```powershell
irm https://raw.githubusercontent.com/Cornerstone-Production/Stage-Utility/main/install.ps1 | iex
```

No Node, no git, no build. Options and what it does are in
[install and config](docs/ops/install-and-config.md#install). **The rest of this
file is the manual route** — building from a checkout, which you want if you are
developing, running a modified copy, or on a platform with no published build.

---

**It installs on Linux, macOS, and Windows.** The app itself is identical on each;
only the way you make it **auto-start on boot and restart if it crashes** differs.
Pick your platform and follow it top to bottom:

- [Linux (Raspberry Pi / Ubuntu / Debian)](#linux-raspberry-pi--ubuntu--debian) — one-command installer.
- [macOS](#macos)
- [Windows](#windows)

What you'll do on every platform: **install Node + git → get the code → build →
set it to auto-start → configure in the browser.**

---

## Before you start (all platforms)

- **Node.js ≥ 24** and **git** — the steps below install these per-OS.
- **The repo URL:** `https://github.com/Cornerstone-Production/Stage-Utility.git`.
  It's a public repo, so cloning needs no authentication.
- **ffmpeg** (optional) — the Video relay's audio conversion needs the system's
  own. `install.sh` installs it with `apt-get`, `dnf` or `pacman` when run as
  root, `install.ps1` with `winget install --id Gyan.FFmpeg -e`, and the
  Homebrew formula with its dependency; each is best effort and never fails the
  install. Otherwise run `sudo apt install ffmpeg` (or your distribution's
  package), `brew install ffmpeg` or `winget install --id Gyan.FFmpeg -e`. Video
  works without it. Advanced shows whether the server found it.
- **Ports 8788 and 80** must be reachable on your LAN (open them in the firewall —
  shown per platform). Override the main port with `STAGE_UTILITY_PORT`; change or
  disable the port-free listener with `STAGE_UTILITY_FRIENDLY_PORT` (`0` = off).
- **Where config lives:** a *data directory* outside the repo (paths noted per
  platform). Updates never touch it. Back it up — see [Backups](#backups).

---

## Linux (Raspberry Pi / Ubuntu / Debian)

The fastest path: a one-command installer handles the build **and** the
auto-start service.

### 1. Install Node ≥ 24 and git

```bash
# Node 24 from NodeSource (Debian/Ubuntu/Raspberry Pi OS):
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt-get install -y nodejs git

node -v    # should print v24.x or newer
```

### 2. Get the code

Clone into a stable location (e.g. `/opt`):

```bash
sudo mkdir -p /opt/stage-utility
sudo chown "$USER" /opt/stage-utility
cd /opt/stage-utility
git clone https://github.com/Cornerstone-Production/Stage-Utility.git
cd Stage-Utility
```

### 3. Install + set to auto-start (one command)

```bash
sudo ./scripts/install.sh
```

This verifies Node, installs dependencies (`npm ci`), builds the UI
(`npm run build`), creates the data directory (default `/var/lib/stage-utility`),
and writes + enables a `stage-utility` **systemd** service that **starts on boot
and is restarted whenever it exits** (`Restart=always`, `RestartSec=3`; `always`
rather than `on-failure` because the in-app updater restarts the server by exiting
it). It also hands the checkout to the service user, so in-app updates can write
it, and prints the access URLs at the end.

Useful options:

```bash
sudo ./scripts/install.sh --data-dir /srv/stage-utility   # custom data dir (or STAGE_UTILITY_DATA=…)
sudo ./scripts/install.sh --user stagemon                 # run as a specific user (default: the user who ran sudo)
sudo ./scripts/install.sh --no-service                    # build only, no service
```

### 4. Open the firewall (if enabled)

```bash
sudo ufw allow from 192.168.0.0/16 to any port 8788 proto tcp
sudo ufw allow from 192.168.0.0/16 to any port 80 proto tcp    # port-free URL
```

The installer grants the service the `CAP_NET_BIND_SERVICE` capability so it can
bind port 80 as a non-root user. **Upgrading an existing box?** In-app updates
don't rewrite the systemd unit, so re-run `sudo ./scripts/install.sh` once to pick
up the port-80 capability (subsequent in-app updates keep it).

### 5. Configure

Open `http://<server-ip>/settings` in a browser and follow
[First-time configuration](#first-time-configuration-all-platforms).

### Operating & updating (Linux)

```bash
systemctl status stage-utility        # running?
journalctl -u stage-utility -f        # live logs
sudo systemctl restart stage-utility  # restart

# Update to the latest:
cd /opt/stage-utility/Stage-Utility && git pull && sudo ./scripts/install.sh
```

---

## macOS

There is no installer for a checkout on a Mac: you build once, then register a
`launchd` daemon yourself for boot + auto-restart. (The
[one-line installer](docs/ops/install-and-config.md#install) does support macOS,
with no build and no Node; this section is for running from a checkout.)

### 1. Install Node ≥ 24 and git

Install [Homebrew](https://brew.sh) if you don't have it, then:

```bash
brew install node git
node -v    # v24.x or newer
```

*(Alternatively: the Node installer from [nodejs.org](https://nodejs.org), and
`xcode-select --install` for git.)*

### 2. Get the code

```bash
cd ~/Apps            # or wherever you keep apps; create it if needed: mkdir -p ~/Apps
git clone https://github.com/Cornerstone-Production/Stage-Utility.git
cd Stage-Utility
```

### 3. Build and test-run

```bash
npm ci
npm run build
npm start            # → http://localhost:8788/   (Ctrl-C to stop)
```

The first run may prompt to **allow incoming network connections** — allow it.
Confirm `http://localhost:8788/settings` loads, then stop it with Ctrl-C.

### 4. Set it to auto-start (launchd)

Get your absolute Node path and note your repo path / username:

```bash
which node           # e.g. /opt/homebrew/bin/node (Apple Silicon) or /usr/local/bin/node
pwd                  # the Stage-Utility path
whoami               # your username
```

Create `/Library/LaunchDaemons/com.stageutility.server.plist` (a system
daemon → starts at boot before login). Keep the label `com.stageutility.server`:
it is the one the one-line installer uses and the one `scripts/uninstall.sh`
removes, so a job under any other label has to be removed by hand.
Replace **`/ABS/PATH/TO/node`**, **`/ABS/PATH/TO/Stage-Utility`**, and **`youruser`**:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>            <string>com.stageutility.server</string>
  <key>UserName</key>         <string>youruser</string>   <!-- omit this line to run as root if you want the port-free URL (:80) on macOS -->
  <key>WorkingDirectory</key> <string>/ABS/PATH/TO/Stage-Utility</string>
  <key>ProgramArguments</key>
  <array>
    <string>/ABS/PATH/TO/node</string>
    <string>--import</string>
    <string>tsx</string>
    <string>/ABS/PATH/TO/Stage-Utility/server.ts</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>NODE_ENV</key>            <string>production</string>
    <key>STAGE_UTILITY_DATA</key>  <string>/Users/youruser/.stage-utility</string>
  </dict>
  <key>RunAtLoad</key>  <true/>   <!-- start on boot -->
  <key>KeepAlive</key>  <true/>   <!-- restart if it ever exits (crash or kill) -->
  <key>StandardOutPath</key>   <string>/tmp/stage-utility.log</string>
  <key>StandardErrorPath</key> <string>/tmp/stage-utility.err.log</string>
</dict>
</plist>
```

Load and start it:

```bash
sudo launchctl bootstrap system /Library/LaunchDaemons/com.stageutility.server.plist
sudo launchctl enable system/com.stageutility.server
```

`RunAtLoad` starts it on every boot; `KeepAlive` relaunches it if it crashes or is
killed. launchd can leave a `KeepAlive` respawn parked, though, and a checkout run
from a hand-written plist is not kicked back up by the app the way a one-line or
Homebrew install is. If the server does not come back after a restart, an
update or a config import, run
`sudo launchctl kickstart -k system/com.stageutility.server`.

### 5. Configure

Open `http://<this-mac-ip>:8788/settings` and follow
[First-time configuration](#first-time-configuration-all-platforms).

### Operating & updating (macOS)

```bash
sudo launchctl kickstart -k system/com.stageutility.server   # restart
tail -f /tmp/stage-utility.log                               # logs
sudo launchctl bootout system/com.stageutility.server        # stop & unload

# Update:
cd /ABS/PATH/TO/Stage-Utility && git pull && npm ci && npm run build
sudo launchctl kickstart -k system/com.stageutility.server
```

---

## Windows

Build once, then run it as a service. **NSSM** gives a true Windows service with
boot-start + automatic crash-restart (recommended); Task Scheduler is the
no-extra-software fallback.

### 1. Install Node ≥ 24 and git

Easiest, in an **Administrator PowerShell**:

```powershell
winget install OpenJS.NodeJS
winget install Git.Git
# close & reopen PowerShell so PATH updates, then:
node -v    # v24.x or newer
```

*(Or download the installers from [nodejs.org](https://nodejs.org) and
[git-scm.com](https://git-scm.com).)*

### 2. Get the code

```powershell
mkdir C:\StageUtility; cd C:\StageUtility
git clone https://github.com/Cornerstone-Production/Stage-Utility.git
cd Stage-Utility
```

### 3. Build and test-run

```powershell
npm ci
npm run build
npm start            # → http://localhost:8788/   (Ctrl-C to stop)
```

Allow the app through **Windows Defender Firewall** when prompted (at least for
Private networks). Confirm `http://localhost:8788/settings` loads, then stop it.
Windows has no privileged-port restriction, so the port-free URL (`:80`) works
out of the box as long as nothing else (IIS, `http.sys`) already holds port 80.
Add a firewall rule for it too:

```powershell
netsh advfirewall firewall add rule name="Stage Utility 80" dir=in action=allow protocol=TCP localport=80
netsh advfirewall firewall add rule name="Stage Utility 8788" dir=in action=allow protocol=TCP localport=8788
```

### 4a. Set it to auto-start — NSSM (recommended)

Install [NSSM](https://nssm.cc/) (`choco install nssm`, or download the exe). Find
Node's full path with `where.exe node`. Then, in an **Administrator PowerShell**:

```powershell
nssm install StageUtility "C:\Program Files\nodejs\node.exe" "--import tsx server.ts"
nssm set StageUtility AppDirectory "C:\StageUtility\Stage-Utility"
nssm set StageUtility AppEnvironmentExtra NODE_ENV=production STAGE_UTILITY_DATA=C:\ProgramData\stage-utility
nssm set StageUtility Start SERVICE_AUTO_START          # start on boot
nssm set StageUtility AppExit Default Restart           # restart on crash (NSSM default)
nssm set StageUtility AppStdout C:\ProgramData\stage-utility\out.log
nssm set StageUtility AppStderr C:\ProgramData\stage-utility\err.log
nssm start StageUtility
```

NSSM starts the service on boot and relaunches the process if it exits.

### 4b. Alternative — Task Scheduler (no extra software)

1. **Task Scheduler → Create Task** (not "Basic Task").
2. **General:** "Run whether user is logged on or not" + "Run with highest privileges".
3. **Triggers:** New → *At startup*.
4. **Actions:** New → Start a program:
   - Program/script: `C:\Program Files\nodejs\node.exe`
   - Add arguments: `--import tsx server.ts`
   - Start in: `C:\StageUtility\Stage-Utility`
5. **Settings:** enable "If the task fails, restart every 1 minute" (up to 3 times).

Set the data dir via a **system** environment variable
`STAGE_UTILITY_DATA=C:\ProgramData\stage-utility` (System Properties → Environment
Variables), since scheduled-task actions can't easily set per-task env vars.

### 5. Configure

Open `http://<this-pc-ip>:8788/settings` and follow
[First-time configuration](#first-time-configuration-all-platforms).

### Operating & updating (Windows)

```powershell
nssm restart StageUtility           # restart   (or restart the scheduled task)
nssm stop StageUtility              # stop
nssm remove StageUtility confirm    # uninstall the service

# Update:
cd C:\StageUtility\Stage-Utility; git pull; npm ci; npm run build
nssm restart StageUtility
```

---

## First-time configuration (all platforms)

Open the **Settings** page in a browser:

```
http://<server-ip>:8788/settings
```

Then work through the sidebar:

1. **Integrations → Planning Center** — enter your **App ID** and **Secret**
   (from a PCO Personal Access Token at
   [api.planningcenteronline.com](https://api.planningcenteronline.com) →
   Developers → Personal Access Tokens).
2. **Integrations → Wireless Gear** *(optional)* — pick your model (Shure ULX-D /
   Axient / PSM / SBC charger, or Sennheiser EW-DX / ewG4 / Spectera) and enter its
   IP, port (Shure TCP usually `2202`), and channel count.
3. **Integrations → ProPresenter / ProdCom / Smaart / OBS / REAPER / OSC / SenSource /
   Ross** *(all optional)* — host + port: ProPresenter `1025` (add multiple
   instances if needed), ProdCom `24480`, Smaart `26000` (live SPL), OBS WebSocket
   `4455` + password, SenSource Vea client ID + secret (people counting), Ross
   MultiViewer TSL port (pushes people counts). OSC targets are set per **OSC
   button** in the custom-layout editor. The rest of the list is in
   [integrations](docs/integrations/README.md).
4. **Plan**, **Screens** — pick a plan (or Auto) and toggle which
   **Active Service Types** auto-selection considers, build views (slots, dashboard,
   stage, captions, ServiceCue, SPL rundown, calendar, or a custom visual layout),
   and route each screen to a view.
5. **ServiceCue** *(optional)* — choose which service types appear on the `/servicecue`
   landing page and define global column layouts (Audio/Video/Lighting/…). **History**
   (SPL + attendance + item timing) and **Baptisms** appear once there's data.
6. **Advanced** — set the **Public address (DNS)** if you reach the server via a DNS
   name (used for the connect QR + display links); switch the **update track** (beta /
   main); and **save/download a full config snapshot** to back up or move the setup
   (secrets excluded).

The kiosk display is at `http://<server-ip>/` (or `:8788`). On a phone on the same
network, scan the QR code shown on the display (enable it under **Connect**).

To point a kiosk/Pi browser straight at one screen, use
`http://<server-ip>/display-1` (etc.).

## Updating from within the app

Once installed, you can update without a terminal: open **Settings → Advanced →
Updates**, where you can **Check now**, **Update now**, or set **Updates** to
**Install** (applied at the day and hour you choose, and waits for you to press
Restart) or **Install + restart** (applied and restarted in that window; it skips
while a Planning Center service is live). The new version is prepared while the
current one keeps serving, and the server restarts once at the end — the
displays reload for a few seconds.

This works because the service manager restarts the process when the updater
exits:

- **Linux:** the installer's systemd unit uses `Restart=always`. If you set up an
  older version, re-run `sudo ./scripts/install.sh` once to pick up the new unit.
- **macOS / Windows:** the `launchd` `KeepAlive` and NSSM `AppExit … Restart`
  settings in this guide already restart on exit — no change needed. On macOS, see
  the note under [Set it to auto-start](#4-set-it-to-auto-start-launchd) if the
  server does not come back.

In-app updates work however the server was installed. A git checkout fetches the
release and its built pages, and builds them itself only when it cannot use those;
a packaged install re-runs its own installer, which downloads the next release,
verifies it and moves the `current` pointer; Homebrew delegates to `brew`. Only a copy whose install method cannot be worked out refuses, and it
says so rather than starting something it cannot finish. See
[Releases and distribution](docs/ops/distribution.md#how-a-server-updates-itself).

## Backups

Back up the **data directory** — it holds all configuration, the **encrypted
secrets**, and `encryption.key`:

| Install | Default data directory |
|----------|------------------------|
| Linux, one-line installer | `/var/lib/stage-utility` |
| macOS, one-line installer | `/usr/local/var/stage-utility` |
| Windows | `C:\ProgramData\stage-utility` |
| Homebrew | `$(brew --prefix)/var/stage-utility` |
| A checkout, or no installer | `~/.stage-utility` |

`STAGE_UTILITY_DATA` overrides all of them, and the running server prints the
path it is actually using in **Settings → Advanced**.

If you lose `encryption.key`, the encrypted secrets are unrecoverable and you'll
have to re-enter every credential. (Across older releases named `stage-monitor` /
`stage-display`, the server copies the most-recent legacy dir forward on first
start — look for a `recovered config` line in the logs.)

## Uninstall

- **Linux:** `sudo ./scripts/uninstall.sh` (stops and removes the service, the `stage-utility` account if one exists, and `/opt/stage-utility` — which is where step 2 above put the checkout, so move it elsewhere first if you want to keep it). `--dry-run` lists what it would do and changes nothing.
- **macOS:** `sudo ./scripts/uninstall.sh`, or by hand `sudo launchctl bootout system/com.stageutility.server` and then delete `/Library/LaunchDaemons/com.stageutility.server.plist`. An install made before this label was introduced is registered as `com.cornerstone.stage-utility` instead (`sudo launchctl bootout system/com.cornerstone.stage-utility`, `/Library/LaunchDaemons/com.cornerstone.stage-utility.plist`); the script removes whichever is present, and re-running the installer moves such an install to the new label.
- **macOS output helper** (or the `--browser` Chrome kiosk): the same `sudo ./scripts/uninstall.sh` stops it in every logged-in account and removes its LaunchAgent and app. On a Mac with no checkout: `curl -fsSL https://raw.githubusercontent.com/Cornerstone-Production/Stage-Utility/main/scripts/uninstall.sh | sudo bash`, and add `-s -- --dry-run` after `bash` to preview. By hand, see [Removing the helper](docs/kiosk-devices.md#installing-the-mac-output-helper).
- **A service that will not stop** (the systemd unit, a launchd daemon or agent, the Homebrew service) keeps its files: the script removes them only once it has stopped, says which one is left, and exits 1. Files taken out from under a running server leave it serving from deleted files and holding port 8788. Stop it, then run the script again.
- **Windows:** `nssm remove StageUtility confirm` (or delete the scheduled task).

The data directory is never removed automatically — back it up or delete it deliberately. The same goes for a Mac's device id and per-account helper settings, which the script lists. The sleep and screen saver settings the Mac installer changed are not restored, because it does not record them; the script prints the commands to set them.
