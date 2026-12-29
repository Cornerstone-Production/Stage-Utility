# ProVideoPlayer integration

Shows what ProVideoPlayer has on each layer — the media, the last cue, how long is
left, and whether a layer is hidden, muted or faded — on a stage display, on Home,
and to automation rules. Rules can also drive PVP: fire a cue, clear a layer,
hide, unhide, mute, unmute, and set a layer's opacity.

**There is no preview image, and there cannot be one.** ProVideoPlayer's network
API exposes no thumbnail, preview, frame or screenshot endpoint of any kind, so
everything here is a name, a state or a time — never a picture of what is on
screen.

## How it works

PVP has no WebSocket, no SSE and no subscribe endpoint, so the integration polls
its **Network API** over HTTP:

- `GET http://<host>:<port>/api/0/transportState/workspace` returns every layer in
  one request (~11 KB for eleven layers).
- The poll runs ~1 s while a display or an automation rule is using the
  `pvp:status` channel, drops to ~5 s when nothing is, and backs off
  exponentially while PVP is unreachable. A display that opens during the 5 s
  wait is read for at once.
- Changing the host or port in Settings takes effect on the next poll, and a
  reply still arriving from the machine you switched away from is discarded —
  neither its layers nor a failure it reports reaches a display or the log. The
  new machine starts with its own playlist tree and its own log lines: a
  playlist failure or a duplicated layer name the old machine already reported
  is said again if the new one has it too.
- `pvp:status` is broadcast **on change**, not on poll: the time codes are excluded
  from the comparison. With a video rolling that is around five frames per thirty
  seconds rather than thirty.
- While a clip plays and a page is showing its countdown, each poll also sends
  that page the time PVP reported, on `pvp:time`. A page with no countdown, or a
  workspace with nothing playing, gets none of them.
- **A countdown shows the time PVP last reported**, counted down for no more than
  the wait until the next report. The display's own clock has no part in it. A
  clip whose time stands still, such as one held on its last frame, stands still
  on the display, and the number goes up only when PVP's own time does: a seek, a
  loop or a restart.
- When reports stop, the number holds and is marked **stale**: see
  [Stale](../reference/widgets.md#stale).
- The bar advances *smoothly* on one reading a second: it is drawn with a
  one-second CSS transition, so the browser fills in the frames between two
  values the app already had. It snaps instead of sliding whenever the change is
  not a tick — a cue change, a scrub, a restart, or a display that has been
  asleep — and holds still while a clip is paused.
- The API token, if you use one, is stored encrypted with the other secrets and
  never appears in a log line. **Test connection** and the poll send it the same
  way, trimmed of spaces and line breaks either side.

## Setup

**In ProVideoPlayer:** Preferences → Network → **Network API** → enable it and
note the **port shown there**. Leave *Use HTTPS Connection* off (see below). If
*Require Authentication* is on, copy the generated token.

**In Stage:** Settings → Integrations → **ProVideoPlayer** →
enter the **Host** and the **Network API Port** — prefilled with 50742, PVP's
usual port, so check it against what the preferences pane shows and change it if
yours differs — leave **Use HTTPS** off unless PVP's *Use HTTPS Connection* is on and its certificate is one this machine trusts (see below), paste the **API Token** if you use one, set **Image duration** to
match Preferences → Import → Image Duration, enable it, and **Test connection**. A
successful test names how many layers PVP has and how many are showing something.

**Image duration is a setting you enter, not a fact PVP reports.** Every still
image gets a Duration at import — 20 seconds by default — and PVP's own transport
API never exposes it: a still's `timeRemaining` and `timeElapsed` are both always
0, whether it is about to advance or sitting on screen indefinitely. This field is
the hold a widget counts a still down from when it opts in — see **Count down
stills** below — and it is only as accurate as it matches what Import actually
used. A value outside 1–3600 seconds is ignored and the default of 20 is used
instead.

**On a layout:** add object → **ProVideoPlayer**, which offers two widgets and a
Home card for each.

**ProVideoPlayer layers** is the list — one row per layer, with the file it is
holding and how long is left. Options: which layers to show (all, only the ones
holding something, or one by name, picked from a dropdown of PVP's own live
layers or typed by hand), a hairline progress bar, and hide when nothing is on
screen. **ProVideoPlayer** is its Home card, showing up to three layers with
content.

**ProVideoPlayer now** answers the other question: what is up right now, on one
layer, leading with the countdown while there is one and a state word beside the
caption. Options: which layer (the same picker the layer list uses — naming one
also puts its name in the caption, in every state), the progress bar, the next
cue, a **Layout** — Full, Compact (two lines, caption plus value, whose Label
chooses what an UNPINNED caption names: the current cue, the file name with or
without its extension, or the layer name) or Countdown only (the time left and
nothing else, as large as the widget allows) — **Warn near the end**, which
turns the time amber and then red as a clip runs out, and **Count down stills**,
off by default, which counts a still down the same way a rolling clip already
counts down. See [Widgets](../reference/widgets.md) for what it uses as the hold and why
it defaults off. **On screen now** is its Home card.

Home's cards take their settings from a right-click on the card (or tap and
hold it). The one setting the menu leaves out is a number: the Warn near the
end thresholds, which are set in the layout editor's inspector. See [Widgets](../reference/widgets.md)
for what each line means.

## Four things that will otherwise surprise you

**The Network API port is not the documentation port.** PVP serves its API
reference on a different port, and every `/api/0/…` path on that one returns 404.
A 404 does not distinguish a wrong path from a disabled API, so probing the wrong
port looks exactly like "the API is off". The port in the Network API preferences
pane is the one to enter.

**The cue name is the last cue that TOUCHED the layer, not what is playing.** It
is the only thing PVP reports and it never clears — four idle layers were observed
simultaneously naming the same cue while displaying nothing, and it disagrees with
the file that is up even on a layer that is playing. The default view of every
widget does not draw it, which is why they look different from PVP's own UI —
**ProVideoPlayer now**'s Compact layout is the one place it can appear, as the
caption's Label, and only for a layer that HAS CONTENT, never an idle one. It is
kept because a rule that fires a cue verifies itself against it, and because it is
what anchors the next-cue lookup. "Has content" is decided by whether the layer
holds media, and by nothing else.

**"Next cue" is the next PLAYLIST ENTRY, not a prediction.** Stage finds the
current cue in the playlist tree and names the entry after it, which is what plays
next only while the playlist keeps auto-advancing. Fire a cue by hand and the line
is wrong until the next poll. It is drawn quietly, never without a current cue to
anchor it, never past the end of a playlist, and it can be switched off. The
playlist tree is read at most once every five minutes — and again within thirty
seconds if a layer plays a cue Stage has not seen — so it costs nothing per poll.
Saving the integration forgets the tree, so a new machine is never labelled from
the old one's playlists.
That read runs beside the layer poll rather than in front of it, so a playlist
endpoint that hangs cannot hold up the layer view; the cost is that a newly read
tree first shows on the following poll, a second later.

**HTTPS is not supported against a self-signed certificate.** PVP's own
documentation uses `curl -k` throughout, which implies one, and this app will not
accept it. Leave *Use HTTPS Connection* off unless you have installed a
certificate this machine trusts; if you turn it on and the connection fails, the
test says so explicitly rather than reporting PVP as down.

## Rules

Triggers: a cue starts on a layer, a layer clears, a clip stops rolling, a layer
is hidden or unhidden, a layer is muted or unmuted, and PVP connects or
disconnects. Conditions: a layer has content, is playing a video, is hidden or is
muted, PVP has something on screen at all, and PVP is connected.

A cue starting means the layer began showing **different** media. The same clip
looping round is not a new cue and does not fire.

Layers, playlists and cues are matched **by name, not by id** — an id is opaque
and changes when a workspace is rebuilt from a template. **Renaming a layer in
ProVideoPlayer stops the rule**, silently. Nothing else will tell you. A name that
is only digits cannot be used at all: PVP reads an all-digits value as a position
rather than a name, and Stage refuses it rather than firing at the wrong thing.

**Two layers with one name are neither.** PVP allows the duplicate, and Stage
never picks one of them: a command naming it fails with `2 layers are called
"<name>" in PVP`, a trigger on it does not fire, a condition on it does not hold,
a layer-state source reads unknown, and a widget set to it shows neither layer
and reads **duplicate**. The server log names each shared name once, on a
`[pvp] more than one layer is called …` line, and says again when every name is
unique. Rename one of the layers in PVP.

## Layer state on a command pair

A command pair can report a layer's own state instead of a Companion variable, so the
switch in Home Assistant says what ProVideoPlayer is doing rather than what the
command asked for. The two sources are `app:pvp.layer-hidden:<layer name>` and
`app:pvp.layer-muted:<layer name>`, picked under **ProVideoPlayer layers** in the
rule editor's **State variable** select, which lists every layer PVP currently
has. A pair whose ON half is **Hide a ProVideoPlayer layer** or **Mute a
ProVideoPlayer layer** is bound to the matching source for the layer it names
without anybody choosing it; Unhide and Unmute imply nothing, because their "on"
direction is the opposite one.

Layer names are matched here exactly as the actions match them, and break the
same way: rename the layer in PVP and the state reads unknown with `No PVP layer
called "<name>"`, beside an action that has stopped working. Two layers of that
name read unknown, beside an action that refuses (see above). A PVP that is not
connected reads unknown too — never "shown".

**Every layer already has three commands.** While ProVideoPlayer is switched on,
Stage Utility offers `pvp_<layer>_shown_on` / `_off`, `pvp_<layer>_muted_on` /
`_off` and `pvp_<layer>_clear` for each layer it reports, plus
`pvp_clear_workspace`, as [built-in commands](../automation.md#built-in-commands) with no
rule to write. `<layer>` is the layer's name in lower_snake_case — `Lower
Thirds` becomes `lower_thirds` — and **shown** is the operator's direction, so
the switch is on when the layer is on screen. Rename a layer in PVP and its commands
are renamed with it.

## What is verified, and what is not

**ProVideoPlayer answers every command with "OK" whether or not it acted on it,
and applies the change a moment later.** So every ProVideoPlayer action reads
PVP's state back to confirm what it did, retrying briefly. A command that was
accepted and ignored is recorded as a **failure** in the Activity log, not a
success — which is the opposite of what the log would otherwise show.

Confirmed working against a live instance: hide, unhide, mute, unmute, set
opacity, and clearing a layer that was already empty. Confirmed too that an
out-of-range opacity is silently clamped rather than rejected, which is why Stage
refuses one before sending it.

**Cues are addressed through a playlist.** `POST /trigger/playlist/{playlist}/cue/{cue}`
takes either names or positions and works with both. The bare
`POST /trigger/cue/{cue}` form takes a **position only** — a cue name there is
rejected outright with HTTP 400. PVP applies a command a moment after it answers, so the state is read back
only after a short wait; a read within the same second as the request shows the old
state.

**Firing a cue confirms that the cue MOVED, not just that it is named.** The cue
name PVP reports is residual, so a cue that has already played on a layer stays
named there forever — a check that only asked "is the cue there" would confirm a
repeat trigger instantly, against a PVP that did nothing, even on a layer since
cleared to black. Stage takes a reading before the command and requires something
to have changed: a different cue, different media, or the clip restarting. The one
case it cannot confirm is re-firing a still that is already the last cue on its
layer, and it says so in the failure rather than guessing.

**A cue always plays on its own layer, and nothing here can change that.**
ProVideoPlayer's layer-addressed trigger endpoint accepts a layer and ignores it:
three different empty layers were each sent a different cue and all three cues
appeared on the cue's own configured layer, leaving the named layers empty. Three
targets rather than one rules out the alternative that one layer happened to
refuse one piece of media. So Stage offers no "fire this cue onto that layer"
action — it would change what is on screen and then correctly report that it had
not done what was asked. Which layer a cue plays on is set in ProVideoPlayer.

Two more things ship unverified against a real instance, both safe because they
confirm themselves: clearing a layer that is holding content, and clearing the
whole workspace. So does reading a hidden, muted or part-faded layer back — every
layer observed live was visible, unmuted and fully opaque.

Clearing a layer that is already empty reports success. That is deliberate: the
action's promise is "this layer now holds nothing", not "I removed something".

**Test connection checks the SHAPE of the answer, not just that one came back.**
The documentation port answers 200 with JSON, so a check that only looked for a
200 would confirm the wrong port as working — the one control that exists to
catch that mistake. A response that is not a workspace is reported as such, and
names the likely cause.

One limit that cannot be closed through this API: on a layer whose playlist
auto-advances, the cue can change on its own between the command and the
read-back, so a trigger that did nothing could be confirmed by an advance that
would have happened anyway. The confirmation is strong on a layer that does not
auto-advance and only suggestive on one that does.

## What the log says

Under `[pvp]` on `/log`:

- `[pvp] polling <host>:<port>` when the integration starts (never the token)
- `[pvp] <host>:<port> unreachable (…) — backing off quietly`, once per outage; the card
  reads *Can't reach …* and every layer widget goes to its offline state until a poll
  answers. A clip that was playing is held, marked stale, until it would have ended
- `[pvp] no clip time has reached this page for 6 s: its countdown is held and marked
  stale`, from a display, and `[pvp] clip times are reaching this page again after N s
  without` when they return. ProVideoPlayer is answering or its outage has a line of its
  own, so look at the network between that display and the server. While that network is
  down the first line cannot arrive either, so the second may be the only one
- `[pvp] playlist tree unavailable (…) — the next-cue line will stay blank` and
  `[pvp] playlist refresh failed (…) — the next-cue line may be stale`, when the
  playlist read fails; layers keep updating
- `[pvp] image duration N ignored, using 20` when **Image duration** is outside 1–3600

Actions that drive PVP are recorded in the Activity log, a command PVP accepted and
ignored as a failure with the reason.
