# Homebrew

> **Update from Settings → Advanced → Updates, not from `brew upgrade`.** Both work, but
> only the in-app path restarts the service for you — see
> [In-app updates](#in-app-updates).

On macOS and Linux, Stage Utility can be installed and kept running by Homebrew
instead of the [one-line installer](install-and-config.md#install).

```bash
brew tap Cornerstone-Production/stage-utility
brew install stage-utility
brew services start stage-utility
```

Then open `http://localhost:8788/`. Configuration and history live in
`$(brew --prefix)/var/stage-utility`, outside the keg, so `brew upgrade` never
touches them.

| | |
|---|---|
| `brew services start stage-utility` | run it now and at login |
| `brew services stop stage-utility` | stop it |
| `brew services info stage-utility` | is it running, and where are the logs |

To move to a newer release, use [In-app updates](#in-app-updates). The terminal
path works too but needs extra steps, because `brew upgrade` on its own leaves
the service stopped — see [Upgrading from the terminal](#upgrading-from-the-terminal).

The formula installs a prebuilt archive that already contains its own Node
runtime, so it depends on nothing and compiles nothing.

## Which to use

The one-line installer registers a **system** service that starts at boot,
before anyone logs in, and can serve on port 80. That is what a stage machine or
a Pi wants.

Homebrew runs it as a **user** agent that starts at login, on port 8788 and on
port 80 only where that account is allowed to bind it (the log says when it is
not). That suits a laptop or a workstation where the app is one of several things you
run, and where `brew upgrade` alongside everything else is convenient.

## Upgrading from the terminal

**`brew upgrade` does not restart the service.** It stops it, swaps the keg, and
prints a caveat telling you to restart it yourself. Homebrew says so in its own
output:

```
To restart stage-utility-beta after an upgrade:
  brew services restart cornerstone-production/stage-utility/stage-utility-beta
```

So an upgrade on its own leaves the app **stopped**, with nothing on port 8788 and
no error to tell you. Two more things can go wrong on macOS after that:

- `brew services start` can fail with **`Bootstrap failed: 5: Input/output error`**
  when the old launchd label is still registered. Clear it with
  `launchctl bootout "gui/$(id -u)/homebrew.mxcl.<formula>"` and start again.
- launchd may **park** the start when it is issued outside a foreground session —
  `launchctl print` shows `runs = 0` with `pended nondemand spawn = speculative`.
  brew reports success and nothing runs. `launchctl kickstart -k -p
  "gui/$(id -u)/homebrew.mxcl.<formula>"` forces it.

Doing it by hand, that is:

```bash
brew upgrade stage-utility
brew services restart stage-utility
curl -fsS http://127.0.0.1:8788/api/version   # confirm it actually came back
```

The last line is not optional. Brew reporting success is not evidence that
anything is listening.

### `scripts/stage-upgrade`

The repo ships a script that does all of the above, recovers from both failures,
and polls until the server answers as the version brew just installed rather than
trusting brew:

```bash
scripts/stage-upgrade                      # the formula installed here (stable if neither)
scripts/stage-upgrade stage-utility        # stable track
scripts/stage-upgrade stage-utility-beta   # beta track
```

Only those two formula names are accepted; anything else exits with an error
before brew runs. With no argument it follows the install: the beta formula only
if that is the one installed, otherwise stable. It restarts the service only when
the upgrade changed the installed version (a formula revision counts), and says
which happened; when nothing changed it leaves a running server alone.

Copy it somewhere on your `PATH` to use it by name. It exits non-zero and names
what to check if the server never comes back, or comes back reporting another
version (an old process still on the port). It leaves the service alone if
`brew upgrade` itself fails, and exits non-zero if `brew services list` fails,
since the upgrade may have stopped the service. Set `STAGE_UTILITY_PORT` if you do not serve on 8788.

On Linux, `brew services` uses systemd and the two launchd recovery steps are
skipped; the upgrade, restart and health check work the same.

**Or use the in-app updater**, which handles all of this — see below. That is
the supported path; this section is for when you are already at a terminal, or
recovering a box whose app is not running.

## In-app updates

**Settings → Advanced → Updates** is the supported way to update a Homebrew
install, and it works unattended: the server comes back on the new version by
itself. Switching tracks works the same way. The app never writes into the keg —
it runs `brew update && brew upgrade` for you — so Homebrew stays the source of
truth and `brew info` keeps telling the truth.

A plain `brew upgrade` has four faults, two of them invisible, and the app works
around each:

| | |
|---|---|
| `brew upgrade` never restarts the service | the app restarts it explicitly |
| a stale launchd label refuses to bootstrap (`5: Input/output error`) | cleared with `bootout` first |
| launchd **parks** a start issued outside a foreground session — brew reports success, nothing runs | forced with `kickstart -k -p` |
| `brew cleanup` deletes the keg the update script is *running from*, after which every `brew` command fails | the script runs from a directory the update cannot delete |

The restart does not depend on `brew upgrade`'s exit code either: brew stops
the service *before* it can fail, so a brew that swaps the keg and then exits
non-zero has already darkened the box and still owes the restart.
This is the one place that reliably can: on macOS the server itself runs as a
`gui/<uid>` launchd agent, so the updater it spawns is already inside that
session and may bootstrap into it. A `post_install` hook in the formula cannot —
it runs detached and launchd refuses with `5: Input/output error` — which is why
the terminal path needs the extra step and this one does not.

A Homebrew update checks the [update lock](updates-and-logs.md#the-update-lock)
when it starts. The restart at the end is not held, because brew has already
stopped the service and refusing would leave the server down, so if a service
starts while a Homebrew upgrade is running, the server still restarts at the end of the upgrade.

For the same reason a Homebrew install does not offer **Install** (apply the
update, restart when told) under Settings → Advanced → Updates: an update restarts
the server when it installs, so only **Manual** and **Install + restart** are
there, and the page says so. A saved **Install** reads as **Install + restart**
(logged once on `[updater]`; the saved file keeps **Install** until the update
schedule is next changed), and a request to set it is refused.

Switching tracks swaps which formula is installed, because brew has no notion of
a channel within one formula:

| Track | Formula |
|---|---|
| main | `stage-utility` |
| beta | `stage-utility-beta` |

The app resolves the target formula **before** uninstalling the current one, so a
formula that cannot be found fails while the machine still has a working install.
Uninstalling stops the background agent, so the switch finishes by starting the
new formula's service explicitly.

**Your data survives a switch.** Config, history and secrets live in
`$(brew --prefix)/var/stage-utility`, outside the keg, and `brew uninstall`
removes the keg only.

If a switch fails partway — after the uninstall but before the install — the
machine is left with nothing installed and one `brew install stage-utility`
puts it back. That window is the price of brew owning the keg; installing both
formulae at once is not an option, since they collide on the same binary name.

## The tap

The formula is generated from each release by
`scripts/update-homebrew-formula.ts` and published to
[`Cornerstone-Production/homebrew-stage-utility`](https://github.com/Cornerstone-Production/homebrew-stage-utility).
It is not in `homebrew-core`, which requires a level of general notability this
project does not have.

Edit `packaging/homebrew/stage-utility.rb` in this repository, never the copy in
the tap: every release renders the formula from it into the tap, with that release's
version and checksums, overwriting what is there. The one exception is a tap whose
stable formula is already at a higher stable version, which is left alone, so a
stopped stable release re-run after a newer one shipped never moves installs back.
