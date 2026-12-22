# OBS Studio integration

Surfaces OBS's live output state (recording / streaming / virtual cam) on stage
displays via a custom-layout **OBS status** object — red while recording — and
starts and stops those outputs from a rule or a command.

## How it works

The integration talks to OBS's built-in **obs-websocket v5** server over a
WebSocket (JSON message protocol, default port `4455`, optional password):

- On connect it does the obs-websocket handshake, then seeds state with
  `GetRecordStatus`, `GetStreamStatus` and `GetVirtualCamStatus`. A read OBS
  refuses is logged on an `[obs] <state> (connect) failed` line and asked again
  on every keepalive until it is answered; until then that state reads as off.
- It then stays live on the `Outputs` event group: `RecordStateChanged`,
  `StreamStateChanged` and `VirtualcamStateChanged` fold into the status
  snapshot. `recording` stays true while a recording is paused. An event that
  arrives while the seed is still being read is folded in socket order with the
  reads, so the newer of the two wins.
- Every 30 seconds a keepalive reads `GetRecordStatus`, recording or not. OBS
  sends nothing on an idle link, so this read is what tells a live OBS from one
  that went away without closing (a power cut, a pulled cable). Two reads in a
  row that OBS does not answer within five seconds, with no event in between,
  drop the link, log `[obs] OBS did not answer two reads in a row (…) — the link
  is dead; reconnecting`, and redial. A single unanswered read is a busy OBS and
  is logged like any other failed read; a read OBS answers with a refusal leaves
  the link up. The handshake itself times out after six seconds.
The service broadcasts the snapshot on the `obs:status` channel on change. It
uses a configure/connect/reconnect loop with exponential backoff, and logs an
outage on the rule in [Connection outages](../ops/updates-and-logs.md#connection-outages). The password is stored as an encrypted secret.

### The record timecode

The snapshot carries an **anchor**, not a ticking string: `recordAnchorMs` is
OBS's `outputDuration` (milliseconds recorded) as it stood at `recordSampledAt`,
and each display reads it forward against the server's clock. So a recording
that is simply rolling costs no requests to OBS and no frames to any browser.

The anchor is re-read with `GetRecordStatus`:

- on every `RecordStateChanged`, which is how OBS reports a start, a stop, a
  pause and a resume alike, and
- on a 30-second keepalive, because `outputDuration` counts what was *recorded* —
  it falls behind wall-clock when frames drop or the disk stalls, and a wall
  counting seconds that were never written is worth correcting.

A paused recording holds at its anchor rather than creeping forward: OBS stops
advancing `outputDuration` while paused, so the keepalive's read changes nothing
and publishes nothing. An idle OBS is asked only the keepalive's one read, and
publishes nothing unless the answer differs.

A keepalive that cannot reach OBS logs one `[obs] record anchor` warning per
**outage**, reminds every fifteen minutes while it is still going, and writes one
line when it recovers that accounts for the whole run. A different kind of
failure inside the same run is always a new line, so one cannot mask another. An
OBS that answers every other read is one outage, not one line per miss — the same
rule every other poll in the app follows, described under [Logging an
outage](sensource.md#logging-an-outage).

The timecode keeps running from the last good anchor meanwhile, so it may drift
from OBS until the next successful read.

### When it stops trying

Three obs-websocket close codes end the connection for good rather than starting
a retry, because retrying cannot change the answer:

| | |
|---|---|
| `4011` | OBS ended the session — this is what the **Kick** button in OBS's session list sends, and obs-websocket documents it as "you must not automatically reconnect" |
| `4009` | the password was rejected |
| `4010` | OBS refused this obs-websocket RPC version |

Each is logged on a `[obs]` line and shown on the Integrations page. Everything
else — a network drop, OBS restarting, OBS not running yet — reconnects as
before. Saving the OBS integration starts it again, and so does a **Test
connection** that passes while the integration is switched on and not connected,
whether it stood down or is waiting out a reconnect back-off. Test and the
connection read the settings the same way, so a password saved with stray
spaces either side is sent trimmed by both.

Every recording, stream and virtual-camera start and stop leaves one `[obs]`
line on `/log`, whichever button, command or hand in OBS caused it, so "did the
recording run" has an answer on Monday.

## Driving OBS from a command

Three automation actions drive OBS over the connection this integration already
holds: **OBS recording**, **OBS streaming** and **OBS virtual camera**, each with
a Start and a Stop. Nothing else is set up, and no Companion button is involved.

Each is idempotent. Start while OBS is already recording answers `already
recording` and sends nothing; Stop while it is not answers `already stopped`.
The virtual camera answers `already running`.
That is not politeness — obs-websocket rejects a redundant `StartRecord` with a
request error, so without it a command called twice would be a red line in the
Activity log over a recording that is running perfectly well. With OBS
disconnected the action fails with `OBS is not connected` and sends nothing.

**Those three pairs are already built.** While OBS is switched on under Settings → Integrations,
Stage Utility offers `obs_record_on` / `obs_record_off`, `obs_stream_on` /
`obs_stream_off` and `obs_virtual_cam_on` / `obs_virtual_cam_off` as
[built-in commands](../automation.md#built-in-commands) — a switch in Home Assistant, a
Button on a panel, a name to call — with no rule to write and those names
reserved. Each reports what OBS is actually doing, from the
`RecordStateChanged` event OBS pushes the instant it changes, rather than what
the command asked for: the pair binds itself to `app:obs.recording`,
`app:obs.streaming` or `app:obs.virtualCam`, the last being the output a video
call picks up as a webcam, so a switch in the house says whether the call can
see anything.

Build your own pair from these actions under any other name and it binds itself
the same way. See [State from Stage
Utility](../automation.md#state-from-stage-utility) and [Calling a command by
name](companion.md#calling-a-command-by-name).

Each decision is logged on an `[obs]` line — `[obs] record start -> sent
StartRecord`, `[obs] record start -> already recording`, `[obs] record start
refused: OBS is not connected`.

## Setup

**In OBS:** Tools → **WebSocket Server Settings** → tick *Enable WebSocket
server* → note the **Server Port** (default `4455`) → copy the **Server
Password** (or turn authentication off and leave it blank).

**In Stage:** Settings → Integrations → **OBS Studio** →
enter the **Host** (the machine running OBS), **WebSocket Port** and **Server
Password**, enable it, and **Test connection**.

**On a layout:** the layout editor's widget shelf → **OBS** group → **OBS status**. Options: **mode**
(recording / streaming / virtualcam), recording/idle/offline text overrides,
show-timecode (recording mode only), fill-red-when-recording, hide-when-idle
(pure tally-light — nothing on screen unless the chosen output is active).
