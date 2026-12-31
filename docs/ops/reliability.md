# Reliability and data

How the app behaves over a long run, and where your data lives.

## Under load

Built for a room full of always-on screens.

- **One event stream per client**, filtered to the channels that screen renders,
  broadcast on change rather than on a timer, serialised once per push, with a
  heartbeat that reaps dead clients. See [network traffic](network-traffic.md).
- **Planning Center requests are pooled and cached** in tiers, with backoff on rate
  limits. The live countdown stays uncached.
- **Writes are atomic and durable** — temp file, flushed to disk, then rename,
  then the directory flushed — so a power cut leaves the old file or the new one,
  never an empty one. A store's readers see an edit only once it is on disk. A
  file that will not parse is backed up rather than overwritten, and the log says
  where it broke (its line and column, unless the text is too short to place
  the fault for certain) but never quotes it: a store, a snapshot or an integration's answer can hold a
  credential. One that cannot be read at all is never taken for empty: see
  [When a store file cannot be read](#when-a-store-file-cannot-be-read), and
  for recordings,
  [When a recorded file cannot be read](#when-a-recorded-file-cannot-be-read).
  Recorded services are one file each, so persisting a live service does not
  rewrite your whole history, and one that cannot be saved does not stop the next
  from recording: see
  [When a recorded service cannot be saved](#when-a-recorded-service-cannot-be-saved).
- **Disk caches are pruned.** Photos and plan attachments go by age and size, the
  photo cache's size and file count also as each photo is written, and
  the Mac output helper's downloads (`cache/output-helper/`) are cut back to the
  running version. The Resi history goes by age alone, 30 days. Images are served immutable so a screen fetches each one once.
- **Updates skip what they can** — no reinstall unless dependencies changed, no
  rebuild unless the interface did.

## Winding down between services

Integrations do not retry at full speed all week. Rehearsal and service windows are
derived from Planning Center — the earliest plan time minus a lead (**Lead time
before rehearsal**, default 120 minutes) through the last plus a tail (**Keep
active after service ends**, default 60 minutes) — and connections back off
toward a dormant ceiling outside them (**Idle retry interval**, default 30
minutes). The Planning Center poll stretches from 4 seconds to 5 minutes, and Resi's decoder list
is not [looked at for its history](../integrations/resi.md#history).

Windows are recomputed on boot, hourly with the plan refresh, and when the schedule
settings change. Two safeguards: nothing sleeps past the moment the next window
opens, and while no window is still to come — no credentials, a fetch that failed,
nothing planned — the schedule counts as unknown, so reconnects keep the 2-minute
cap and the Planning Center poll stays at 4 seconds rather than going quiet. The
switch into and out of that mode is logged on the `[reconnect]` tag.

A window, or a run of windows that overlap, is held to four days: a Thursday rehearsal
through Sunday's last service is about three, and anything longer is taken as wrong plan
times. It is cut back to its last four days, keeping the end, which is the service, and
dropping the early part, which is the earliest rehearsal's lead: a Tuesday rehearsal
before a Sunday service still holds the Sunday morning. The cut, and the part dropped, is
logged once on `[reconnect]`. What waits out a window (the scheduled auto-update, the Mac helpers'
updates and the public page's deploy) would otherwise wait for as long as the bad times
said. A plan whose times fail to read on a refresh keeps the window its last good read
gave, while that window is still to come.

Tunable under **Settings → Advanced → Schedule**, where switching **Wake around service
times** off gives every integration a fixed 2-minute retry instead.

## Reads that fail soft

Some reads decorate the screen rather than drive it, so a failure keeps what was
last good and says so once on `/log`:

- **Planning Center prep tags** (capsule and in-ears on a slot). A failed read
  keeps the last good tags, no slot goes blank, and the next attempt waits at
  least 5 minutes. One `[pco-tags] read failed: …` line per outage, and one when it
  reads again.
- **Companion variables in a key's text** (the Companion page picker). A variable
  Companion does not answer for within 3 seconds is drawn as written. One
  `[companion] page variable … not read` line per outage, with a reminder if it
  keeps failing, and one when it reads again.

## Stopping and restarting

A start reads its files, then answers screens. With the slots' names saved from before the
restart it answers at once and shows them while Planning Center is read. Without them it
reads Planning Center first: a few seconds, or about a minute for each read that is never
answered. The public ServiceCue page and published stage plots start once that read has
ended either way. A config restore meanwhile is refused (`409`, `The server has just
started and is still reading Planning Center`), and a stop is taken as at any other time.

The live state is read as soon as screens are answered. Until that read has an answer the
server says nothing of a live service, so a screen that was open through the restart keeps
its countdown running. A page loaded meanwhile (every screen reloads itself after an update)
asks for itself, and if Planning Center has not answered in 15 seconds shows no live service
until it does. If the read fails the countdown stays as it is in any outage, and a
`[live-poller]` line says so; a screen opened after that shows no live service until Planning
Center answers.

A stop (`SIGTERM` or `SIGINT`), a restart (an update, the Restart button, a config
import or recall) and a crash all leave the same way, each step with its own
bound, so a step that does not finish is named on `/log` and the next one runs:

1. The services stop. What stops at once (pollers, integrations) stops first;
   what then has to be waited for (closing the HTTP server, disconnecting
   devices) runs beside the next step rather than ahead of it.
2. The [data archive](../data-archive.md#what-it-keeps) writes what it still
   holds: up to 3 seconds for a History merge or archive import to let go of
   its folders, then for as long as rows keep landing, those recorded
   meanwhile included, until every write has answered, none has landed for 5
   seconds, or 12 seconds have passed.
3. The services are waited for until 14 seconds from the start
   (`[server] stopping the services did not finish within … s; exiting without
   it`).
4. The baptism timer's last save, up to 1.5 seconds.
5. Rows the archive still has not written are kept for the next start (below).

So the way out takes at most 15.5 seconds (`EXIT_BOUND_MS` in
`main/services/exit-bound.ts`), plus the 0.6 to 1.2 seconds a restart waits first
for its reply to reach the browser. `[server] shutdown complete in N s` ends it,
naming any step that did not finish. A step that throws is said and the rest
still run; rows not confirmed written are kept whatever threw. When recorded
rows were not confirmed written or a step of the archive's way out failed, a
`[server] exiting N: …` line says so, and a stop exits 1 rather than 0, so the
service manager's own log shows an unclean stop. A restart exits 0 and a crash
1 whatever the way out found: a restart that exited 1 would depend on every
service manager relaunching after a failure, which nothing here shows for the
Windows scheduled task, and the rows come back at the next start either way.
A stop arriving during a crash's way out, or a crash during a stop's, exits 1.
A stop arriving during a restart's way out makes it a stop: it exits 1 when
rows were not confirmed written or a step failed, 0 otherwise.
Rows not confirmed are kept in
`archive-exit-rows.jsonl` and written on the next start ([What it
keeps](../data-archive.md#what-it-keeps)).

A service manager that stops the server waits before it kills it: systemd 90
seconds by default (the unit `install.sh` writes sets no `TimeoutStopSec`),
launchd its default `ExitTimeOut` (the Homebrew service and the one-line macOS
install set none), which `man launchd.plist` calls system-defined and which is
usually given as 20 seconds. Both are longer than the way out.

What brings the server back, by how it was installed:

| Install | A stop | The Restart button, a config import or recall, a crash | An update |
|---|---|---|---|
| Linux, one-line install (systemd, `Restart=always`) | `SIGTERM`; systemd waits up to 90 s | the server exits after its way out (up to 16.7 s); systemd starts it again | the update script asks the server to stop ([Updates and logs](updates-and-logs.md)); it leaves through its way out and systemd starts it again. One still running 22 s after it was asked is killed (`SIGKILL`) |
| macOS, one-line install (launchd, `KeepAlive`) | `SIGTERM`; launchd waits its `ExitTimeOut` | the server exits after its way out; a helper it starts beforehand waits for the process to be gone, then 2 s (longer after repeated crashes, see [`[relaunch]`](updates-and-logs.md)), then runs `launchctl kickstart -p` | the installer asks the server to stop, and it leaves as a restart does, with the helper's kick after the exit. One still running 22 s after it was asked is killed (`SIGKILL`) |
| macOS, a git checkout run by launchd | as above | the server exits after its way out; no kick is arranged, since the job's label is not one of the installers', so coming back relies on launchd's `KeepAlive` respawn alone | `update.sh` asks the server to stop, as above; coming back relies on `KeepAlive` alone |
| Homebrew (launchd) | `brew services stop`: `SIGTERM`, as above | as the one-line macOS install | the update script boots the service out, waits up to 22 s for it to be gone, then `brew services restart` and `launchctl kickstart -k -p` |
| Windows (a scheduled task) | ending the task, or `Stop-Process`: no way out runs | the server exits after its way out; the task is expected to start it again (`RestartCount 255`, every minute), which has not been confirmed for a task whose program exits by itself | the update script asks the server to stop and waits up to 22 s for it to leave through its way out, then ends it with `Stop-Process -Force`; a server too old to be asked is ended at once. Once it has gone, the script waits up to 75 s for a new server to answer, and starts the task itself only if none does. Whether the task starts a server that exited cleanly by itself is not yet confirmed on a real machine; the script's wait makes the update come back either way |

The macOS helper waits at most 22 seconds for the process to go. One still
running after that is past every bound its way out has: the helper writes
`[relaunch] the server (pid N) was still running 22 s after it began to exit; …`
to `server.log`. When launchd runs the process as the job, and names its pid as
the job's, the helper kickstarts the job with `-k`, which ends it and starts it
again; otherwise it leaves the process running and kicks the job only if it is
not running, so a server started by hand never has the installed one ended in
its place. The way out hung somewhere, so the rows it would have kept for the
next start may not have been kept.

## Where your data lives

`$STAGE_UTILITY_DATA` if set. Otherwise it depends on how the app was installed —
the running server reports its own path as `dataDir` at `/api/version`:

| Install | Data directory |
|---|---|
| Linux (one-line installer) | `/var/lib/stage-utility` |
| macOS (one-line installer) | `/usr/local/var/stage-utility` |
| Windows | `%ProgramData%\stage-utility` |
| Homebrew | `$(brew --prefix)/var/stage-utility` |
| Checkout, or no installer | `~/.stage-utility` |

**Your configuration** — everything a config backup carries:

| | |
|---|---|
| `settings.json` | service type, plan mode, outputs, integration config, branding, backup schedule, time zone |
| `views.json`, `slots.json` | view definitions and slot sets |
| `presets.json`, `layout-templates.json`, `layout-groups.json` | saved slot presets and layout libraries |
| `notes.json` | what an operator typed into a notes object |
| `servicecue-config.json`, `servicecue-layouts.json`, `servicecue-roles.json` | ServiceCue layouts and category roles. An install that has them as `scriptview-*.json` has them renamed on the next start; a backup taken before that restores into the new names. A release older than 1.25.0 reads only the old names, so a server switched back to one (for example from the beta track to an older stable) shows ServiceCue with no layouts until it runs 1.25.0 or later again; the files are not touched |
| `servicecue-publish.json` | whether ServiceCue is published to the web, and the address of its page. Restored switched on, it has no token until one is entered again: the card then says so |
| `patch.json` | the stage patch sheet |
| `automation-rules.json`, `automation-settings.json` | rules, and simulate/disarm |
| `osc-targets.json`, `rosstalk-targets.json`, `rosstalk-settings.json` | control targets |
| `wireless-connections.json` | receivers and chargers (never their passwords), and the certificate each Spectera base station is [remembered by](../integrations/wireless.md#specteras-certificate) |
| `kiosk-devices.json` | which machine drives which screen |
| `bar-config.json`, `sidebar-config.json`, `saved-colors.json` | the context bar's and the sidebar's arrangements, and your colors |
| `baptism-triggers.json`, `scores-favourites.json` | per-plan baptism items, followed teams |
| `history-milestones.json` | the dates you marked on the History trend chart |
| `video-feeds.json` | the [video feeds](../integrations/video-feeds.md) and the relay's ports, never a camera or publish password |
| `messaging.json` | the stage-message groups, quick messages and quick replies |
| `host-names.json` | the host names the server has been told to accept or ignore, on the Host names card |
| `stageplots.json` | [stage plot](../features/stageplots.md) venues, plots, backgrounds, per-plan overrides, each published venue's secret link and the old links waiting to be removed. Anyone holding an export file can open the published stage plots: keep exports as private as the links |
| `stageplot-drafts.json` | the [stage plot](../features/stageplots.md#save-and-discard) editor's unsaved drafts |
| `branding-images/`, `layout-images/`, `stageplot-images/` | uploaded images, named by content hash |
| `stageplot-originals/` | uploaded stage-plot PDFs, kept but never served |

**What it observed** — deliberately not restored, because it describes this
machine's history rather than how you set it up:

| | |
|---|---|
| `spl-history/`, `attendance-history/`, `service-timeline/` | recorded services, one file each |
| `archive/` | the raw samples behind them — see [data archive](../data-archive.md) |
| `archive-exit-rows.jsonl` | raw samples a stop, restart or crash could not confirm written, there until the next start writes them into `archive/`; rows it could not write go to `archive-exit-rows.unreadable-<time>.jsonl` or `archive-exit-rows.no-folder-<time>.jsonl`, which the app never deletes and no backup or archive export carries ([What it keeps](../data-archive.md#what-it-keeps)) |
| `archive-set-aside/` | raw files an archive import took out of a service: a second copy of readings that are back in the service they were merged from, or, named `only-copy.…`, readings a deleted recording left that the archive lacks; the app never reads or deletes them, and no backup or archive export carries them ([Files set aside](../data-archive.md#files-set-aside)) |
| `resi-history/` | the last 30 days of [Resi device readings](../integrations/resi.md#history), a file a day |
| `baptism.json` | baptism sessions |
| `host-names-seen.json` | the host names requests have used, waiting to be accepted or dismissed |
| `home-snoozes.json` | the problems snoozed on Home's Needs attention; they lapse or clear when a service starts, so a restore would only bring back old ones |
| `last-roster.json` | the names the slots last showed, for one plan, shown after a restart until Planning Center answers ([Planning Center](../integrations/planning-center.md)) |
| `messages.json` | the day's stage messages: a message describes one day, and last winter's would only reappear on this Sunday's screens |
| `checklist-ticks.json` | which checklist rows are ticked, per plan |
| `automation-log.json` | the Activity log |
| `automation-once-per-service.json` | which service each **Once per service** rule has already run in |
| `signals.json` | the values Companion reads |
| `stream-starts.json` | when each platform was first seen live |
| `update-notices.json` | which release has been announced, the after-update notice until it is dismissed, and the running release's notes for What's new |
| `video-ffmpeg.json` | the ffmpeg path set in Advanced: it names a file on this machine, so a restore onto another one must not carry it |
| `video-seen.json` | when each video feed was last confirmed live |

**Neither** — never in a backup, and never restored:

| | |
|---|---|
| `cache/photos/`, `cache/attachments/` | cached Planning Center photos and plan files |
| `cache/output-helper/` | the Mac output helper's zips, one folder per release, downloaded again when missing |
| `video-relay/` | the video relay's pinned MediaMTX download and its generated config, fetched again on a fresh machine. See [Video feeds](../integrations/video-feeds.md#the-relay-and-its-switch) |
| `update-track`, `update-progress.json`, `update-result.json`, `update-live.log`, `update-restart-pending` | the updater's own state: the track this install follows, and the files an update in flight and one waiting for its restart leave |
| `server.log`, `update.log` | log history, replayed into `/log` on boot |
| `secrets.bin` | integration and wireless credentials and the ServiceCue publishing token, AES-256-GCM encrypted |
| `encryption.key` | 32-byte key, generated on a fresh install (no key and no `secrets.bin`), mode `600` |
| `snapshots/`, `backups/` | saved config snapshots, and what the scheduler wrote |

Which half a file lands in is declared where the file is defined and checked by
the test suite, so a new store cannot quietly miss a backup. The same files, one
row each, are in [Data model](../reference/data-model.md#stored-data).

A `*.json.migrated` file is an older store kept after its contents were split into
per-service files. Safe to delete.

### Backups only prune their own files

Automatic backups delete old copies to honour "keep N", and match only the names
they wrote themselves (`config-<stamp>.json`, `archive-<stamp>.zip`). Pointing
the destination at a folder that already holds other files is safe — anything
this app did not write is left alone.

Old copies are removed only after the new one is written and the run is saved in
`settings.json`. A run that cannot be saved there (a full data disk, with the
destination on a share) counts as failed: it removes nothing, is said on a
`[backup]` line, and is tried again as any failed run is. A destination the
service can write to but not list, or an old copy it cannot delete, leaves the
new backup recorded as written, keeps more than N, and says so on a `[backup]`
line each run.

### When a save fails after its file landed

A store file is written to a temp file, flushed, renamed into place, and then its
directory is flushed so the rename survives a power cut. If that last flush fails
with a real error (`EIO`: a failing card), the save is reported as failed although
the new file is already on disk: the running server keeps serving the value from
before, and a restart reads the new file. Treat it as a failing card. A filesystem
that does not flush directories (some network and FUSE mounts), or a data
directory the service can write but not read, is said once on `[atomic-write]` and
saves go on, without that last guarantee.

### When credentials all read as "not configured"

Usually the key, not the file. `secrets.bin` is only readable with the key that
wrote it, so a wrong one makes every integration look disconnected at once —
most often `$STAGE_UTILITY_KEY` set on a box that already has an
`encryption.key`.

The file is left untouched when it will not decrypt, so **restore the original key
and restart** and everything comes back in place. Until then, saving a credential
fails with the reason (`Saved secrets are unavailable: the encryption key does not
decrypt secrets.bin …`, a 503) and nothing is written: not `secrets.bin`, which is
never set aside or written under the wrong key, and not the rest of the save (a host
or port typed with the password stays as it was). To give up the stored credentials
instead, move `secrets.bin` aside and restart. `/log` says which on one
`[encryption]` line at startup.

A `secrets.bin` that cannot be opened at all (`EACCES` after a restore changed its
owner, `EIO` on a failing card) is handled the same way: secrets read as unset, one
`[encryption]` line says to fix its permissions or its mount and restart, and a
credential save answers 503 without touching the file. A config restore is refused
the same way (`The restore was refused: secrets.bin cannot be read … Fix
secrets.bin's permissions or the mount it is on and restart`).

A file that decrypts but holds something other than text where a credential
belongs (a hand edit, a damaged write) reads that one credential as not set, and
`/log` says so once under `[secrets]`, for example `[secrets] the planning-center
slot in secrets.bin has 1 field(s) that are not text (number)`. Only the slot is
named, and only when it is one the app writes: a wireless connection's or a video
feed's slot is named by its kind, any other as `a slot this version does not use`.
No field name and no value is logged, since a damaged file can hold credential
text in either place, and the file is left as it is until a save replaces the slot
it sits in. That save drops the entry and says so once the write lands (`[secrets]
replaced the planning-center slot, which has 1 field(s) that are not text
(number): the save wrote text over it in secrets.bin`); saving a different
integration's credential keeps it.

A file that decrypts with the right key to something that is not JSON, or not a
JSON object, is damaged, never a wrong key, and `/log` says so in a fixed sentence
under `[secrets]` that quotes nothing from the file. The next credential save sets it aside by
renaming it to `secrets.bin.unreadable-<time>`, names where it went on
`[encryption]`, and then writes the new file. If the rename fails, the save is
refused (503) and the file is not written over: move it aside by hand and save
again.

### When the encryption key cannot be used

With a `secrets.bin` in the data directory, the server never makes a new key: one
would make every stored credential unreadable. So when the key file is missing,
not 32 bytes or unreadable, `$STAGE_UTILITY_KEY` does not decode to 32 bytes, or
the key is 32 bytes but does not decrypt `secrets.bin` (a different key),
the server starts and runs as usual with saved secrets unset: integrations that
need a credential read as not configured, and saving a credential fails with the
reason (`Saved secrets are unavailable: the encryption key …`). Nothing is written
and `secrets.bin` is left exactly as it was. One `[encryption]` line at startup
names the key's file or variable and what to do.

Until then, anything that would leave a stored credential bound to an address it
was not entered for is refused the same way (503), before it writes: moving the
host or port of an integration that keeps a credential, moving a pull feed's
address, adding a pull or push feed (an earlier feed's password may sit in its
slot), deleting or importing feeds, and a config restore (`The restore was
refused: the encryption key cannot be read (encryption.key) … Fix the encryption
key and restart, then restore this backup again.`). Nothing is left to undo: once
the key is fixed and the server restarted, the same save or restore goes through.
A push feed with no publish password stored is not given to the relay until then,
said once on `[video]`.

What to do about the key:

- **missing** — often a key file on a mount that was not up at boot. Put the key
  file back and restart; to give up the stored credentials instead, move
  `secrets.bin` aside and restart.
- **not 32 bytes** — put the original back and restart.
- **unreadable** — fix its permissions (the service user must read it) or its
  mount, and restart.

With no `secrets.bin`, nothing was encrypted with the key, so a short or unreadable
key file is moved aside as `encryption.key.invalid-<time>` (kept, not deleted), a new
key is generated, and one `[encryption]` line names both. A `$STAGE_UTILITY_KEY` that
does not decode to 32 bytes is never replaced, `secrets.bin` or not: secrets stay
unavailable, as above, until the variable is fixed and the server restarted.

### When a credential will not save

A credential is held in memory only once it is on disk. If the write fails — a
read-only data directory, a full disk, a mount that went away — the save reports
the failure, nothing changes in memory, and the field goes on showing the value
the file still holds. There is no state where the app agrees a credential was
saved and a restart disagrees.

The reason is on `/log` under `[secrets]`, naming the errno:

```
[secrets] save FAILED (EACCES: permission denied, open '…/secrets.bin'). Nothing
was changed in memory either, so the value being read now is the one the file
still holds. Fix the permissions or the mount and save again.
```

Fix the cause and save again — the retry is an ordinary save, with nothing left
over from the attempt that failed.

### When a store file cannot be read

Every JSON store in the data directory (`settings.json`, `views.json`,
`kiosk-devices.json` and the rest) is read once and then served from memory. A
missing file is a first run and starts from defaults. A file that is there and
cannot be read — permissions after running the server as another user, a failing
card, a directory where the file should be — is never treated as empty:

- **The server keeps running.** That store is served as its defaults, in memory
  only, and every read retries the file. A store needed at startup does not stop
  the server starting, so `/log` stays reachable.
- **Nothing is saved to it** once a read has failed, until the server restarts.
  A save reports the failure, and the file is left exactly as it was. Not when
  the file reads again either: what the server built from the defaults at boot,
  the screens for one, would replace the real file on the next save.
- **Nothing is decided from the defaults.** Start-up migrations of views and
  screens are skipped, layout images are not pruned, kiosk discovery answers no
  probe while `kiosk-devices.json` cannot be read (a screen that hears no answer
  keeps its server and probes again), the device routes fail rather than
  answer from an empty list, `/enroll` answers a screen with a holding page that
  reloads itself until the list reads (`[kiosk]` on `/log`), and with `views.json`
  unreadable `GET /api/cues/usage` answers `503` rather than say no Button uses a
  command. With `automation-rules.json` unreadable the command
  manifest, states and YAML fail rather than list no commands, so Home Assistant
  marks the command entities unavailable instead of removing them, the app's own
  Buttons are gone, and rule edits are refused.
- **A backup** fails rather than leaving the file out, and the same goes for an
  uploaded image it cannot read.

Expect the pages backed by that store to look empty while it lasts. That is the
defaults, not your data, which is still on disk. With `settings.json` unreadable
the app also follows the host clock rather than its configured time zone, so
schedules and history days run in the host's zone, which is UTC on most servers.

The reason is on `/log` under `[data-store]`, once per file until it reads again:

```
[data-store] settings.json could not be read (EACCES): EACCES: permission denied,
open '…/settings.json'. Running on its defaults without saving them, and refusing
saves to it until the server restarts. Fix the permissions or the disk, then
restart.
```

Fix the cause, then restart the server. A read after the fix logs
`[data-store] … is readable again; restart the server to save to it`, and some
pages show the real data from then on, but saves stay refused until the restart.

A file that reads but will not parse, or holds valid JSON of a kind the store
does not keep (`null`, a number, a list where it keeps an object), is different:
it is moved aside whole as `<file>.corrupt-<time>` (or copied there, when
another program holds it and it will not move), named on a `[data-store]` line,
and the store starts from its defaults and takes saves at once. Recover what it
held from that copy.

Start-up never replaces screens or views it did not create. Only a server with
no views and no screens stored is set up as new (Display 1, or the screens of a
pre-views install). With `views.json` or `settings.json` set aside as corrupt,
the start-up passes over views and screens are skipped and say so; with screens
in `settings.json` and no views in `views.json` (a corrupt one set aside on an
earlier start, say), nothing is written and a `[stage-controller]` line says
what was found. The once-only passes that restyle views (card grounds, the 8% card
border) record that they ran in `settings.json`; with that file lost beside views
that exist, they are recorded as done without running, and a `[layout-defaults]`
line says so, rather than run again over what was chosen since. Restore a
backup, or put the copy back, to bring them back.

#### An entry a store cannot use

A list the server reads at start-up can hold one entry it cannot use beside
good ones: a hand edit, a file an older build wrote, a restored backup. An OSC,
RossTalk or wireless entry with no `id` or no `config`, a rule, view or screen
with no `id`, a video feed with no `id` or `source` (or an embed with no usable
player or reference, an external feed with no usable address, a Resi
stream with no usable device), a saved colour
that is not text, a followed team this build cannot poll, a saved layout or group
that is not an object, a stage-message group, quick message or quick reply that
breaks a rule `PUT /api/messaging` holds it to (a group id this app did not
issue, a name already taken, a text too long, a list past its cap), and `null` in
any of them. The server starts with
the good entries in use and the bad one:

- **left out** of the page, the panel and everything that sends,
- **named once** on `/log` under the store's tag, with the file, its place in the
  list, its id and name when it has them, and what is wrong with it (said again
  only when the file holds a different set). Its id and name are shown, when they
  are text, cut and with any user and password an address in them carries taken
  out, so you can tell which entry it is; the rest of what it holds is not,
- **kept in the file as it is**, at the place it held. Every save of that list
  writes it back, so nothing is lost until you fix or delete it by hand.

```
[osc] osc-targets.json: skipped 1 entry(s) no reader can use, and kept them in
the file as they are: entry 2 (id "…", "Lectern"): no config
```

A list whose every entry is kept aside is still a stored list: a `settings.json`
whose screens all lack an id, or a `views.json` whose views all do, is not taken
for a new install, and nothing is rebuilt over them.

Fix the entry in the file, or remove it, and restart.

A kept entry is left as it is on disk and in **Download config**, byte for
byte: if it holds a credential, the backup holds it too. Taking a backup says so
on a `[config-snapshot]` line (`this backup carries entries nothing reads …`,
naming each). A restore of it takes the entry as it is, in its place, and names
it on a notice that stays until it is read, apart from the red list of what a
restore left out (`osc-targets.json: kept as it is, and read by nothing until it
is fixed or removed: entry 2 …`): the restored server skips, names and keeps it
exactly as this one does.

Wireless connections and video feeds keep credentials out of their files, and a
restore cannot tell which fields of an entry it cannot read are credentials. A
kept entry in either is left out of the restore and named on the red list
(`wireless-connections.json: not restored, as this file never takes a credential
from a backup and an entry it cannot read may hold one: entry 2 …`); the rest of
the backup restores. A restore never fills in a missing `config`. An entry bad
in a way its store does not keep aside (a target whose name is not text, a rule
whose trigger is not an object) still refuses the restore, naming it.

In `automation-rules.json`, `bar-config.json`, `history-milestones.json`,
`host-names.json`, `layout-groups.json`, `layout-templates.json`,
`messaging.json`, `notes.json`, `osc-targets.json`, `rosstalk-targets.json`,
`saved-colors.json`, `scores-favourites.json`, `servicecue-layouts.json`,
`settings.json`, `video-feeds.json`, `views.json` and
`wireless-connections.json`, every line and reply about an entry no reader can
use, at a start, on a save, in a backup and on a restore, shows its place, id
and name and nothing else of it. That covers an entry, not a single setting: in
`settings.json` and `servicecue-layouts.json` a setting or layout field that
holds the wrong kind of value is still shown on the restore line that leaves it
out. Other files are not yet held to that. Not all
of them keep such an entry through a save: a context bar set you save replaces
whatever the file held for it.

### When an integration does not start

Each integration starts on its own at boot. One whose start throws (a bug, or
something it read that it cannot use) does not stop the server: the others
start, the server listens and `/log` stays reachable. Its row on the
Integrations page shows an error, `did not start: …`, whatever the row reports
in between, and `/log` carries the reason once:

```
[integration-manager] osc did not start: …
```

The error stays until that integration is applied again and starts (a change to
its settings, or switching it off and on), or the server restarts. OSC, RossTalk,
wireless and the video service start by reading what they run on, so for those
only a restart clears it. Until then a change to an OSC, RossTalk or wireless list
is refused with a 503 naming the file to fix: saving the empty list in memory
would replace every stored target.

Fix the cause the line names, then restart. What every page needs is not one of
these: a failure reading settings, or starting the stage controller, still stops
the start, and the supervisor restarts it.

### When a recorded file cannot be read

Recordings follow a different rule from the stores above, because nothing may
stop a live service recording. A recorded file that is there and cannot be read
is never written over, and recording carries on beside it:

- **A service record** (one file per service in `spl-history/`,
  `attendance-history/` and `service-timeline/`) that cannot be read or will not
  parse is left as it is. The service is missing from History, and opening it
  answers that its record could not be read rather than that it was never
  recorded. Saves for
  that service go to `<name>.json.held-<when the server started>` beside it until
  the server restarts, and History shows that copy. A record still unreadable
  after a restart starts another held file, each holding what its run recorded.
  A folder that cannot be listed holds every save the same way.
- **A raw CSV** (`archive/<date>_<service>/spl.csv` and the rest; see
  [Data archive](../data-archive.md)) that cannot be read, or stops taking rows
  mid-service, is passed over: rows go on into the next file of its roll
  (`spl.2.csv`), which every reader already reads, starting with the row that
  failed. A failure of the machine rather than the file (out of file handles,
  memory or space) passes nothing over: that row is lost, and the next one
  tries the same file again.
- **A raw CSV whose write never answers** holds up its own service and no
  other: every other service is recorded and closed as usual. Its own later rows
  for that file wait in memory. The server never opens the file a second time or
  gives up on the write, so two writes cannot mix in it. After 30 seconds an
  `[archive]` line names the service's folder and the file, and another says how
  long the write took once it answers, and the rows land then. Until it does,
  History changes and the data archive's import are refused, for every service
  ([Export and import](../data-archive.md#export-and-import)); an export and a
  backup are still written, without the rows in memory. Leave the
  server running meanwhile: the rows are kept over a restart ([Stopping and
  restarting](#stopping-and-restarting)), but the old server can fail to exit and
  the new one reads the same file before it opens its pages, so neither may be
  there. Four files stuck at once hold up every other file the server reads or
  writes, and so does a disk that answers nothing.
- **Nothing is decided from the gap.** While any service record cannot be read,
  the data archive's export, inspect and import refuse (an import took that
  service for new and replaced it), and so does the History workbook; a
  scheduled backup that includes the archive fails, writing nothing and keeping
  its older copies.
  That service cannot be edited in History (merge, delete, trim, rebuild,
  recalculate, item times); every other service can. A raw file that cannot be
  read refuses a merge with nothing moved, fails the SPL chart and the baptism
  lane for that service rather than drawing part of it, and resumes SPL from
  its stored record rather than rebuilding from the rows that did read. An
  import merging into one leaves it as it is and lists it as not written.

Each is on `/log`, once per file, or once per write for one that does not answer:

```
[attendance-history] st1-p1-t1.json in attendance-history could not be read
(EACCES): EACCES: permission denied, open '…/st1-p1-t1.json'. Left as it is,
missing from history, and a save for that service goes to a .held file beside it
until the server restarts. Fix the file, then restart.
[attendance-history] saving st1:p1:t1 to st1-p1-t1.json.held-2026-10-18T14-02-11-512Z
rather than over st1-p1-t1.json, because …
[archive] 2026-10-18_st1-p1-t1/spl.csv could not be read (EACCES). Recording spl
into the next file beside it, and leaving this one as it is.
[archive] 2026-10-18_st1-p1-t1: a write to spl.csv has not answered for 30 s. Its
rows wait in memory; nothing else writes that file. Check the disk, and do not
restart the server until it answers: a restart waits on the same file.
[archive] 2026-10-18_st1-p1-t1: the write to spl.csv answered after 47 s.
```

Fix the cause, then restart; for a write that has not answered, wait for its
second line first. A file passed over in the raw archive is read with the rest
once it reads again. A held record is not folded back in for you: it is
the part of that service recorded while the record could not be read, so compare
the two and keep what you want. For SPL and the rundown timing,
**Rebuild from raw** on the service page derives the record again from the raw
rows, which hold the whole service.

### When a recorded service cannot be saved

A save that fails outright — the record folder not writable, the disk full —
does not stop recording either. When a service closes, at the split to the next
service on the same plan or when the plan leaves item mode, the closed record is
published to History and the next service's record opens on that same tick,
whether or not the save landed. A record that did not save is held in memory and
saved again every few seconds (every minute for SPL) until it lands. Until then:

- Opening that service shows the held copy, and a service that comes back
  resumes from it. The History list, exports and backups read what is on disk,
  so they leave the service out, or show the copy from before the failure.
- History edits to it, delete included, and an archive import over it are
  refused with a 409 (`code: "unsaved"`): each would work from the copy on disk
  and drop the held one.

Held in memory only: a restart before the save lands loses that service's record.
For SPL and the rundown timing, **Rebuild from raw** recovers it from the raw
archive when an earlier copy of the record reached disk; a service with nothing
saved has no History row to rebuild. A write that hangs rather than fails, such as a
stalled network mount, still holds up the tick it is on.

```
[service-timeline-recorder] could not save st1:p1:t1 (EACCES: permission denied,
open '…'); recording carries on, and the save is retried every 4 s. A restart
before it lands loses that service.
[service-timeline-recorder] still could not save st1:p1:t1 (EACCES: …); still retrying
[service-timeline-recorder] saved st1:p1:t1 on retry
```

The "still could not save" line repeats every ten minutes while it fails.

The open record is saved a few seconds after each change while the service runs.
One of those saves that fails is tried again on the same delay until one lands,
so the disk catches up without waiting for the next item:

```
[service-timeline-recorder] persist failed for st1:p1:t1: EACCES: …; trying again every 4 s
[service-timeline-recorder] saved st1:p1:t1 after failed writes
```

The first line repeats every ten minutes while it fails.

### When a setting, view or screen will not save

A change to a setting, a view or a screen stays in memory only once it is on disk.
If the write fails (a read-only data directory, a full disk, a store refusing saves
after a failed read), the request fails, and the change is taken back out of
memory and sent to every page again, so one that loaded while the save was in
flight does not keep it. When saves of one field overlap (a second click before
the first save finished), the latest one decides: if it lands, the field keeps
its value, and if it fails too, the field goes back to whatever last landed on
disk.

The reason is on `/log`, naming the fields and the errno:

```
[stage-controller] a save failed, so views went back to what is saved: ENOSPC: no
space left on device, rename '…/.views.json.….tmp' -> '…/views.json'
```

A plan change is the exception: the screens follow the new service type and plan
even when `settings.json` could not record them, the request that made the change
fails with the reason, and a restart follows the whole pair the file still holds;
auto mode chooses again on its next refresh.

### When a target or rule will not save

An OSC, RossTalk or wireless target, or an automation rule, is added, changed or
removed in memory only once its save lands. If the write fails, the request fails
and the list stays as the file has it. Edits to one list are saved one at a time,
in the order they were made, so a second edit made before the first was saved
cannot write over it.

Taking something out of service is the exception: removing or switching off a
RossTalk target, an OSC target or a rule applies at once and stays applied if its
save fails. A full disk cannot keep a rule firing,
or a switcher reachable, after the operator stopped it. The change is saved with
the next edit to that list, or on its own as soon as any other store's save
lands, since that is the disk taking writes again. Until one lands, a
restart brings the target or rule back. RossTalk's simulate switch works the same
way: turning it on applies at once, turning it off waits for its save. Each says
so under its own tag:

```
[rosstalk] RossTalk target "Switcher" is removed but that was not saved, so it stays
removed until a restart, unless it is saved once the disk takes a write: ENOSPC: no space left on device
[rosstalk] RossTalk target(s) taken out of service earlier are saved now
```

If that later save fails as well, `… are still not saved: <reason>` is said once,
not again until a save lands.

A wireless connection's password is saved to `secrets.bin` along with the
connection. If the connection does not save, the password is put back as it was,
so the two never disagree about which address it belongs to. If that fails too,
`[wireless]` says so.

### When a credential could not be moved out of `settings.json`

A box upgrading from a build that stored a credential as ordinary config moves it
into `secrets.bin` on the next start. If that write cannot happen — a read-only
data directory, a full disk, `EACCES` after an install changed ownership — the box
**still starts**, and says so twice:

- an `[integration-manager]` line on `/log` naming how many credentials, why, and
  that they are still in every config snapshot;
- a note on each affected integration's row in Settings → Integrations, which
  stays there whatever the connection does.

Nothing is lost: the credentials are left exactly where they were, so fixing the
disk or the permissions and restarting completes the move. Until then they ride
into every config snapshot, and any of them that had not already reached
`secrets.bin` is not available to its integration.

## Backups

**Back up this directory.** Lose `encryption.key` and the encrypted credentials
cannot be recovered — you would re-enter every one.

Two backups exist in the app, and they cover different things:

- **Settings → Advanced → Data → Backups → Config snapshot** — a config snapshot, saved
  in-app or downloaded as a file, for moving a configuration between machines.
  Passwords and keys are deliberately excluded, but each published stage plot's secret link
  is included: anyone with the file can open those plots, so keep it as private as the links.
- **Settings → Advanced → Data → Data archive** — recorded services and their
  raw samples. See [data archive](../data-archive.md).

### Restoring a config snapshot

A restore restarts the server, so it takes the [update lock](updates-and-logs.md#the-update-lock):
while a service is under way, or its state is not known (for at most 30 minutes
from the start or the last time the service state was known; see
[The update lock](updates-and-logs.md#the-update-lock)), Advanced asks before it
goes ahead, and the API answers `409 locked` unless the request says
`override: true`.

A restore is checked the way a save is. Every file in the snapshot goes through
the rules its settings page applies — a video feed's address, a command's name, a
screen's address, a port range, a color. Where a save trims, lowercases, clamps
or leaves out a value rather than refusing it, the restore does the same to that
value. A restore does not refuse a backup for one bad value: it clamps, drops or
keeps that value, as fits it, says so on one `[config-snapshot]` line, and restores
the rest. Only a value of a type no settings page sends (text where a number
belongs, say), or a key that cannot be read, is refused. The size bounds a save
holds to follow this rule: a checklist list past 200 names or 100 characters a
name, and a context bar set past 100 items, are cut to the bounds; a backup
destination that is not a usable path is dropped, so backups go to the data
directory; a feed address over 2,048 characters, and more than 200 feeds, are
kept (no feed can be added until some are removed); a screen binding whose
device id is longer than a claim takes, or that repeats an earlier binding's
device id or screen, is left out, to be set up again from Screens; a sidebar section name holding a
line break, control or text-direction character has it taken out (an empty name
becomes *Section n*). Older rules still refuse where
a save refuses: a feed whose address is not one this build plays, for one. Every uploaded image in it must
have the name saving it would give it (its own content hash and a known image
extension) and be within 12 MB; a branding image must also be the type its name
says, as a branding upload is checked, while a layout image is held to only what
a layout upload checks, which has never included its contents. If any file or
image breaks a rule, the whole restore is refused with each one and the reason,
and nothing on the machine changes: nothing is written, no stored credential is
cleared, and nothing that runs in the background is paused.

The ServiceCue layouts, landing page settings, category roles and publishing settings, the mic slots
and saved layouts, the views, the screens' names, the settings lists of text, the
notes, the saved colors, the saved layout and group libraries and the context bar
are the exception: one bad field in them never refuses the restore.

- **Settings maps.** One bad entry in the icon colors, icon glyphs, caption
  channel colors, integration switches or integration configs is dropped, with one
  `[config-snapshot]` line naming the field and the stored value. Only a wrong
  type for the map itself refuses the restore.
- **Mic slots.** A slot, a slot list, a plan's slot exception or a board entry that
  no reader can use is kept as stored for the reader to skip. A slot board's blank
  name is restored as its id and any other cut to one line of 80 characters, and
  its column width held to 48 inches (none, if it is not more than 0). A pending
  board merge that names no board is dropped, as a load drops it.
- **Saved layouts.** One with no id is left out, a blank name is restored as
  `Saved layout <n>`, and slots that are not a list are kept, with that layout's
  recall refused until it is saved over.
- **Layout library.** A saved layout or group with no text id, or whose layout
  or object no reader can use, is left out. A name that is not one line of at
  most 80 characters is cut to one, and a name that is not text is restored as
  the id.
- **Views.** A view whose id is not allowed or listed twice, or whose kind this
  app does not have, is left out; any other field that fails its check (a flag
  that is not true or false, a surface, a layout, a board id) is dropped back to
  its default. A layout revision that is not a whole number is restored as the
  number it spells (`"3"` as `3`), else `0`, never dropped, since an unset one
  is what marks Home as never edited. A `views.json` already holding one is read
  the same way when it loads, and written so on the next save. A name that is not one line of at most 80 characters is cut to
  one, as a screen's is (a screen with no name at all is restored under its id).
  An entry that is not a view at all is kept for the reader to skip. A backup
  carries `views.json` as it is, so a view like this stays on the server it is
  on, and in its backups, and each of its fields is named at start-up on
  `[stage-controller] stored view …`; only a restore leaves it out or cleans it.
  Every backup (scheduled, **Back up now**, a saved snapshot, a download) also
  names each such view, by name and id, with the field and what a restore would
  do with it, on one line: `[config-snapshot] backup carries views.json as it
  is; a restore of it would clean or leave out: …`. A restore's reply names
  the views it left out in one sentence, and **Settings → Advanced → Data**
  shows it after Restore or Recall on a toast that stays until dismissed (its
  X, or F8 then Escape): `Left out view "<name>": this version does not know
  its kind. It is still in the backup file.` for one; for several, `Left out 7
  views this version does not know: "A", "B", "C", "D", "E" and 2 more. They
  are still in the backup file.` (the first five named, the rest counted, and
  `cannot use` in place of `does not know` when any was left out for another
  reason, such as an id twice).
  An import refuses such a view rather than storing it.
- **Settings lists of text.** The service-type allowlist, the sound-level
  metrics and the plan-note categories and teams are held to their save bounds
  (the allowlist to 500 ids of up to 64 characters): an entry that is not text, or
  not one line within the length, is dropped, and so is the tail past the count,
  all said on one line per list. An allowlist or metrics value that is not a list
  is left out, so it runs at its default. A service-type allowlist already on disk with such an
  entry is named at start-up on `[settings]` and read without it; the file loses
  it the next time the allowlist is saved.
- **Notes.** A note's text that is not text, or checklist rows that are not
  `{id, text, done}`, is dropped and the rest of that note kept; an entry whose
  key is not an object id is left out.
- **Saved colors.** An entry that is not a color the picker reads is dropped.
- **Baptism auto-start.** A rule that is not whole (a true or false `enabled` and a text
  keyword) is left out, so it runs at its default, off; a keyword is cut to 80 characters.
- **Layout library.** A saved custom layout whose layout is not one, or a saved
  group whose object is not an object, or either with no text id, is left out; a
  name that is not text is restored as the id.
- **Context bar.** An item set that is not a list is kept as stored and read as no
  items; in one that is, an item that is not text, or past the bar's bounds, is
  dropped.
- **ServiceCue.** A field that fails its check is dropped (a malformed layout
  address or `autoNamed`, a service type id or a role member that is not text, a
  role with no id or name), restored as empty (service type ids or members that are
  not a list), or kept as stored for the reader to skip (a layout whose columns are
  not a list).
- **ServiceCue publishing.** A page address a save would refuse, or one that is not
  text, restores as publishing off with no address; a switch that is not true or false
  restores as off, keeping a good address; on with no address restores as off. A
  restore never turns publishing on from a value it could not check.

Each is named, with the value it held, on a `[config-snapshot]` line, and every
other part of the backup restores. Only a file that is not that store's file at
all is refused: views, saved layouts, layouts or roles that are not a list,
settings that are not an object, a `slots.json` that is a number or text, or a
slot board, service type or plan key that reaches the prototype chain
(`__proto__`, `constructor`, `prototype`). A file listed with no contents (`null`)
is left as it is. Once the files pass, the
live poller, the stage controller's timers, the stage plots publisher, writes to the
screen bindings, the late save of a removed or switched-off target or rule
([When a target or rule will not save](#when-a-target-or-rule-will-not-save)) and
automatic backups are paused before anything is written; if any of them cannot be, the
restore is refused, the others are resumed, nothing is written, and `[config-snapshot]`
names which. A refresh of Planning Center already under way is not waited for: the
plan it chooses is not followed or saved, and the refresh is logged as failed
(`a config restore is landing, so no plan was chosen`). A restore that arrives while an automatic or **Back up now** backup is
being written is refused with `409` ("a backup is being written") before anything is
paused, and logged on `[config-snapshot]`: the backup's destination may be a share or
a stick whose write never returns, and the restore does not wait on it. Try it again
when the backup finishes; if it never does (the write has no time limit), check the
backup destination, or restart the server. A saved snapshot or a download being read finishes first.
No backup starts (automatic, **Back up now**, a saved snapshot or a download, each
answering `409`) until the restore is over, so no backup holds half of each config. One restore lands at a
time: a second, or a recall, while one is landing is refused with `409` and changes
nothing. A restore that lands holds both refusals until the server exits to restart,
about a second later, and the `409` then says a restart is pending: a second restore
in that window would be cut off part-way by the exit. The exit happens even when the
server cannot arrange its own relaunch, so nothing stays refused past the restart.

Saves made from the settings pages are not held. One that lands while a restore is
landing can write a store's settings from before the restore over a restored file;
a rollback leaves a file such a save changed as it is and names it.

A restore lands whole or not at all. A file or image that already holds what the
backup has for it is left alone, so recalling a snapshot needs disk only for what
changes. Every other one is written beside its place first, and only once all of
them are does any replace what is there. A write that fails before that point (a
full disk, a directory where a file belongs) changes nothing. Stored credentials
the restore would move are then cleared, in one write. Where they would go is read
from the config files on disk: one that is not there, or does not parse (named on
`[config-snapshot]`), places none, so each credential the backup names in it is
cleared. One that is there and cannot be read (its permissions, a failing disk)
fails the restore with `503` and changes nothing, no credential included, naming
the file and the error. A restore that lands names each credential it cleared that
can be entered again, and **Settings → Advanced → Data** shows them after Restore or
Recall on a toast that stays until dismissed, one sentence for each reason present,
each naming only its own. One whose address moved, or whose slot a new pull feed
took: `Enter the password or key for OBS Studio again. The restore cleared it so it
could not be sent to a different address.`, or for several `Enter the passwords or
keys for OBS Studio, Smaart (SPL) and Sennheiser Spectera connection "Base 1" again.
…`. One cleared because its live file did not parse: `The saved settings for OBS
Studio could not be read, so its password or key was cleared; enter it again.` One
whose base station's certificate changed at the same address: `The certificate for
Sennheiser Spectera connection "Base" changed, so its password was cleared; enter it
again.` Each sentence names the first five and counts the rest (`and 2 more`). One whose connection or feed the restore removed,
or turned into another kind (another receiver model, a pull feed into a push feed),
has nowhere to be entered again and is said on `[config-snapshot]` only, as every
clear is. One that fails while the
files are put in place puts back the exact bytes of every file already replaced,
removes every file the restore created, and puts back every credential it cleared;
the restore answers `503` saying so, and the server keeps running on the config
it had. A file that could not be put back is named in the answer and on
`[config-snapshot]` by what it holds: the backup's version (restore the backup
again to finish it, or an older one to go back), its own again but not confirmed
by the disk, or a save made while the restore ran, which is left as it is. A
credential whose file was not put back as it was stays cleared, as does one the
put-back itself could not write, and the answer names each to enter again. A
credential field saved again while the restore ran (a new password entered in
Settings before the put-back) is kept as saved, not put back over, and the answer
names it and the field as kept; the credential's other fields still go back. Screens released, the server id taken and stage
plots links unpublished are said on `[config-snapshot]` only once the restore has
landed.

- A restore never writes `secrets.bin` or `encryption.key`. A credential found
  inside a config file (a wireless password, an integration's API key) is dropped
  rather than stored, and a screen binding's token is restored empty, so the
  screen pins a new one when it next connects.
- **The server id.** Kiosks and Mac outputs bind to a server by its id
  (`serverId` in `settings.json`), and a config carries the id of the server it
  was saved on. When that is not this server's id, **Upload & restore** and
  **Recall** say "This config was saved on another server." and ask **Use the
  config's server id**, unticked. Unticked, this server keeps its own id, which
  is right for a second box, and the only safe answer while the original still
  runs: two servers with one id both answer the same screens, which then switch
  between them. Ticked, it takes the config's id and its screen bindings
  (`kiosk-devices.json`), so that server's screens and Mac outputs follow this
  one; use it only when this box replaces that one. A config whose server never
  set up a screen has no bindings to take, and this server's own are released
  instead, as below. A config that carries no id
  (absent or `null`), or this server's own, asks nothing, and this server keeps
  its id. Either decision is logged on `[config-snapshot]` when the two ids
  differ. A restore through the API keeps this server's id unless it says
  otherwise ([API](../reference/api.md)).
- **Screen bindings follow the id.** A config's bindings are written only when
  its id is taken (this server's own config, or ticked). Bindings it carries
  otherwise, including in a backup with no `settings.json`, are not restored, and
  `[config-snapshot]` says so and why. A restore that keeps
  this server's id but brings the config's screens (its `settings.json`), or
  takes another server's id from a config with no bindings in it, **releases**
  every screen set up on this server: screen ids are counters
  (`display-2`) that mean a different screen on every server, so a device left
  bound would show whatever the config calls `display-2`. Each released device is
  named on `[config-snapshot]`, shows under **Not set up yet**, and is set up again
  from Screens. Whenever a restore or recall will do this, and a screen is set up
  here, its dialog says "Screens set up on this server will be released and need
  setting up again.", including for a config with no server id, which asks
  nothing else; with the box ticked, only when the config brings no bindings. A bundle with no `settings.json` changes no screens, and leaves
  this server's bindings as they are. While a restore lands, nothing writes the
  bindings: a screen's probe, heartbeat or first enrolment skips its write (the enrolment still opens its display), and setting a screen up or
  releasing one is refused with a `503` until the server is back, so nothing puts the bindings from
  before the restore back over the restored file.
- **Stage plots links are merged, never lost.** A published venue's secret link is in
  `stageplots.json`, and a restore merges the bundle's with the live file's so that no
  link is left live on the page with nothing here that knows it, and none that was
  revoked comes back:
  - a link both files hold on a venue stays published, whatever the ids say;
  - otherwise a bundle's link comes back published only when the config's id is taken
    from another server (ticked), or onto a fresh install (no stage plots yet, or no
    venues). Restoring this server's own older config does not bring back a link revoked
    since: the venue comes back unpublished and the link is queued for removal;
  - another server's config, with this server's id kept, brings its venues back
    unpublished, and its links stay with that server;
  - every live link the result does not hold (one published after the backup, the newer
    one after a regenerate) is queued for removal, and removed when the server starts.
    Restoring an older backup therefore takes down links made since, even ones nobody
    revoked: publish those venues again for new links;
  - a live `stageplots.json` that does not parse is never taken for a fresh install: no
    bundle link comes back published, and each is queued for removal, since the live file
    may have revoked it. One that parses but fails its check is read for its links alone;
    a link in it whose secret or page address is malformed cannot be removed by any page
    and is dropped, counted on `[config-snapshot]`.

  The stage plots publisher is paused while a restore lands: every action, a venue delete
  and **Remove now** answer `503` until the server is back. Logged on
  `[config-snapshot]` with how many venues came back unpublished and links were queued.
- An automation rule with fields that need attention restores as it was saved,
  showing Needs setup, as it does after an upgrade; a command name that would clash
  or is not usable refuses the restore.
- A `settings.json` key no part of the app reads is dropped and logged. A field
  inside a setting that its page does not send (in the backup schedule, the
  update window, the reconnect and capture windows, the baptism auto-start) is
  dropped, as the page's own save would. A file
  this build does not keep, and an image outside the two image folders, is
  skipped and logged.
- A public URL that is not an http or https address, which builds before 1.27.0
  saved without checking, or that has an `@` in it (a user name or password), is
  restored as none and logged rather than refused. The line does not show an
  address with an `@` in it.
- A snapshot listing more than 500 files, or more than 2000 images, is refused
  outright. No backup the app writes comes near either.
- Ids are numbered (`view-3`, `display-4`), and the next one counts on from the
  highest. An id floor in `settings.json` that is not a whole number from 0 to
  1,000,000,000 is dropped and logged, and the floor is worked out from the ids in
  the backup. A view numbered past that is left out and logged, and does not count
  toward the floor; a screen, or a legacy display, numbered past it refuses the
  restore. No install the app has made comes near it. A floor already in
  `settings.json` that is not one (a hand edit, or a restore on an older build) is
  ignored and logged, and replaced by the next floor written.

Four things a save checks are not checked on a restore, because the snapshot
cannot answer them: whether a service type or plan still exists in Planning
Center, whether a milestone's service type has recorded history on this machine,
whether a branding image `settings.json` names is on this machine, and whether a
screen's message groups exist. A screen whose address has since become a
built-in page is restored, and the next start renames it and logs the change. A
screen whose address is another screen's id, which builds before 1.27.0 could
create, is restored as it is and logged on `[config-snapshot]`.

At start-up, before anything reads them, the server runs the same checks over the
config files on disk and names any that a save would refuse on
`[config-snapshot]`. Nothing is changed: the file stays in use as it is, so a hand
edit or an older build's file is reported, never taken out of service.

## Automatic backups

**Settings → Advanced → Data → Automatic backups.** Writes a config snapshot, and
optionally the data archive, on an interval you choose — keeping the most recent
few and deleting the rest. Switching the schedule on writes the first backup
straight away (or once the service it would run in is over), with the options and
destination set at that moment, so set the destination before switching it on.

Each scheduled backup is due a whole number of intervals after the first, at the
same time of day in the app's time zone, through a clock change and however late the
last one ran. **Back up now** runs at once whatever is live, and sets the time of day
from then on. The server goes on serving screens, pages and recording while it writes
one.

A scheduled backup that comes due during a service waits for it: while a service is
live or a recording is open, while the server has not yet read from Planning Center
whether one is (30 minutes at most), and while a
[planned service window](updates-and-logs.md#automatic-updates) is open. It does not wait for good.
Once it is a day late it runs in an open window, and once it is two days late it
runs even with a service live, since a service left live in Planning Center would
otherwise stop backups. Each wait, and a run that goes ahead late, is a `[backup]`
line.

Leaving the destination blank keeps them in the data directory, which does not
survive a disk failure. Point it at a mounted network share and the copies land
off the machine; the app only writes to a path, so anything the OS can mount
works — SMB, NFS, an external disk — with no credentials stored here. The
destination is an absolute path (`/mnt/nas/stage-backups`); a relative one is
refused, since it would resolve against wherever the service was started.

A failed run leaves the existing backups untouched and is tried again rather than
skipping an interval: after 15 minutes, then twice as long after each further
failure, to once a day. Saving a change to the schedule, or restarting the server,
tries it at once. A config file or uploaded image that is
there but cannot be read, or a config file that does not parse, fails the run
rather than being left out of it, and the run's error names the file. Saving a
snapshot or downloading one is refused the same way. A
machine that was switched off runs one backup when it returns rather than one per
interval it missed, and then keeps the day and time it had.

**Keeping the key out of a synced backup.** By default the key sits beside
`secrets.bin` so the service can decrypt unattended at boot, which means it travels
with any copy of the directory. To separate them, set `STAGE_UTILITY_KEY_FILE` to a
path you control, or `STAGE_UTILITY_KEY` to a raw 32-byte key in the environment
(`openssl rand -base64 32`), in which case no key file is written. On a box that
already has a `secrets.bin`, move the existing `encryption.key` to that path first
(or put its bytes in `STAGE_UTILITY_KEY`): a new key cannot read the stored
credentials, and until the key is where the setting points they stay unavailable
— see [When the encryption key cannot be used](#when-the-encryption-key-cannot-be-used).
Threat model is in [SECURITY.md](../../SECURITY.md).
