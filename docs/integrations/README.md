# Integrations

Every integration is optional and configured under **Settings → Integrations**,
where each shows its own connection state. Most also drive a custom-layout object
you can place on a screen.

![Settings → Integrations: the connected integrations above, the ones not set up below](../images/integrations-overview.png)

**Planning Center is the exception** — it supplies the plan, the people and the
countdown, so the app needs it.

An OSC, RossTalk or wireless target takes effect once it is saved, and a refused save leaves it
as it was. Removing an OSC or RossTalk target, or switching one off, applies at once and stays
that way if the save fails; the `[osc]` or `[rosstalk]` line says so ([When a target or rule will
not save](../ops/reliability.md#when-a-target-or-rule-will-not-save)).

| Integration | What it surfaces |
|---|---|
| [Planning Center](planning-center.md) | Service plans, live rundown, pre-service countdown, room and event calendar |
| [ProPresenter](propresenter.md) | Current/next slide, section, thumbnails |
| [ProdCom](prodcom.md) | Live production transcription strip |
| [Smaart](smaart.md) | FOH SPL meters (Smaart v8) |
| [Wireless](wireless.md) | Wireless mic RF/battery/charger status |
| [OBS Studio](obs.md) | Recording / streaming / virtual-cam state |
| [REAPER](reaper.md) | Recording state (Web Interface poll) |
| [ProVideoPlayer](provideoplayer.md) | What is on each PVP layer, and control of layers from rules |
| [OSC](osc.md) | Control buttons to LAN gear, and inbound feedback that can drive rules |
| [Resi](resi.md) | Whether Resi is streaming, and for how long |
| [YouTube](youtube.md) | Whether you are live on YouTube, and for how long |
| [Bitfocus Companion](companion.md) | Stream-deck control of Stage (reversed — module dials in) |
| [SenSource Vea](sensource.md) | People counts (attendance / occupancy) |
| [Ross MultiViewer (TSL)](ross-tsl.md) | Pushes a count onto a multiviewer tile |
| [RossTalk (Carbonite / Ultrix)](rosstalk.md) | Commands to Ross gear — custom controls, switching, routing, salvos |
| [Ross Ultritouch](ultritouch.md) | A console on a Ross touch panel, through DashBoard's Browser component |
| [Live scores](scores.md) | Followed teams' live scores (ESPN public scoreboard) |
| [Video feeds](video-feeds.md) | Live camera and program video in layouts and on Home |

## Closing a settings dialog with unsaved edits

Each integration's settings open in a dialog. Escape, the close button and a
click outside all ask before they discard: with unsaved edits you get **Keep
editing / Discard / Save & close**, and *Save & close* only closes if the save
was accepted — a credential the device refuses stays on screen.

That question covers the form and the repeater lists a dialog can hold — the
Ross TSL **multiviewer feeds** and the ProPresenter **additional instances**,
which each have their own Save button. Saving from the confirm writes those
lists as well as the form.

## Test

**Test** answers for the settings it ran against. Changing one of them takes the
answer down, and an answer that arrives after a change is dropped rather than
drawn against settings it was not about. OSC targets, RossTalk targets and
wireless connections say "Couldn’t load …" with **Retry** when their list cannot
be read, never an empty list. So do the Plan page's service type and plan pickers,
a plan import's service type picker, Saved layouts, Transcription colors and the
video relay ports card.

The answer always comes back to the dialog. A failure is also written to the
integration's card (its connection and message), switched on or not, so the reason
stays on the card and its badge after the dialog closes. A pass is written as
Connected only while the integration is switched on; switched off, nothing is
running, so a pass puts the card in the same plain state as switching it off
(disconnected, no message), clearing an earlier failure, and `/log` says so on a
`[integration-manager]` line.

## Credentials

Any field a card shows masked — a password, an API key, a token, SenSource's
SafeSpace space ID — is stored in the encrypted secret store, never in
`settings.json`, and is therefore **not carried in a config snapshot**. Restore a
snapshot onto another box and those fields come back empty for you to re-enter.

In the dialog a stored credential shows as grey bullets in an empty field: the
bullets are a placeholder, never the value, so what you type is the whole new
value. Three things you can do with it, and they mean different things:

| You do | What happens |
| --- | --- |
| Leave the field empty | The stored value is untouched, unless the save changes where it is sent (below) |
| Type a new value | It replaces the stored one |
| Press Backspace or Delete in the field (the bullets go), then save | The stored value is **deleted** |

Clearing is how you take a credential back off the box — there is no separate
button for it. It is recorded on `/log` as
`[integration-manager] cleared N stored credential(s) on <id>`, naming the fields
and never the values.

A save whose credential holds bullets with other text (`••••••••abc`) is refused
with `400` and changes nothing; the dialog says to clear the field and type the whole value, and
`/log` records `[integration-manager] refused a save on <id>: <field> held the
hidden placeholder with text added`.

A box upgrading from a build that kept a credential in `settings.json` moves it
into the secret store on the next start, and says how many it moved on `/log`.

A credential is only sent to the address it was entered for. ProdCom's API key and
the OBS, Smaart and ProVideoPlayer passwords go to the host and port on the card.
A save that changes where one would go, or turns ProVideoPlayer's HTTPS off, clears
it unless the same save types it again; so does a config restore that would send
one somewhere new. The dialog says so, and `/log` records
`[integration-manager] cleared the stored <field> on <id>: its address changed
from <old> to <new>`, never the value. A Spectera base station's API password and
a pulled camera's password follow the same rule: see [Wireless](wireless.md) and
[Video feeds](video-feeds.md).

A stored credential is only ever sent to its own vendor. Planning Center,
SenSource (its token host and its Vea API host separately), SafeSpace and
ProVideoPlayer each make credentialed requests through one function that fixes the
request onto the vendor's origin (for ProVideoPlayer, the host and port you
configured). Planning Center refuses a request URL it cannot place on its own host.
For the others, a URL that would have gone anywhere else is sent to the vendor's
origin instead, and a `BUG:` line on `/log` under the integration's tag
(`[sensource]`, `[safespace]`, `[pvp]`) names the origins, never a path. The
functions and their origins are listed in
[Code scanning](../reference/code-scanning.md#credentialed-requests).

## Adding a new integration

REAPER is the cleanest end-to-end template for a polling integration — see
[reaper.md](reaper.md) for the full file map. The pattern:

1. Service singleton in `main/services/<id>-service.ts` (`configure`, `getLatest`,
   `setConnectionListener`, change-driven `broadcast("<id>:status", …)`). Extend
   `StatusIntegration` and publish through its `emit()`; if you override `emit()`
   to throttle or de-duplicate, call `this.bumpRev()` and send
   `this.stamped(snapshot)` at your own broadcast — see the version contract below.
2. Descriptor + `apply<Id>()` + `get<Id>Target()` + `test()` in
   `integration-manager.ts`; secret keys in `SECRET_KEYS`. Every `password` field
   must appear there and every entry there must be a `password` field —
   `integration-secret-parity.test.ts` fails otherwise, because the two drifting
   apart is how a credential ends up in `settings.json` and in every backup. An
   integration with a `host` field and a `password` field also gets its target
   in `integration-targets.ts`, which the dialling code and the address check
   both read; `integration-credential-moves.test.ts` fails without it.
3. DTO in its own module under `main/types/` (`live.ts`, `pvp.ts`), re-exported
   from `main/types/stage.ts` (+ mirror in `renderer/types.d.ts`), extending
   `RevisionedStatus`.
4. SSE hydrate in `event-stream.ts` + `GET /api/<id>/status` in `remote-server.ts`; in `api.ts`, an
   `invoke` case and its `IpcChannel` member (skip either and `tsc` fails).
5. Live hook `renderer/main/use-<id>-state.ts`, built on `useStatusChannel`;
   layout object render case + inspector, with the object's `integration` field in
   `layout-objects.ts` (it dims the widget on the shelf until the integration is set up);
   a place in `CATEGORY_ORDER` in `integrations-panel.tsx`.

Settings → Integrations is a grid of cards, one per integration, showing its name,
what it is pointed at and its connection. All of them are on the page at all
times: the ones not set up sort below a "Not set up" heading and are drawn
quietly. Clicking a card opens its settings in a dialog — `?integration=<id>` on
the URL, so a link opens straight onto one and Back closes it. `CATEGORY_ORDER`
sets the order cards are laid out in; it draws no headings.

Most integrations describe their settings as `ConfigField`s and the dialog renders
them. Five do not: Live scores' only setting is WHICH TEAMS, and a two-step
sport-then-team picker over ~2,000 clubs is not a config field, so its descriptor
carries an empty schema and `integrations-panel.tsx` renders a panel of its own
for it — as it does for Wireless Gear, OSC and RossTalk. Video feeds is a fifth,
its own way: everything it would configure — feeds, ports, the relay's status —
already has a home elsewhere, so its panel is a line of text and a link to the
Video feeds page rather than any setting at all. Reach for a bespoke panel only
when the setting genuinely cannot be a field: it is a second place for a
settings page to drift.

Companion is different again: its host/port are ordinary `ConfigField`s, and
`integrations-panel.tsx` renders a separate panel *above* that form for the
inbound half (the connected-client count) rather than replacing it.

A panel holding a repeater row that cannot wrap marks its root with
`WIDE_PANEL_ATTR` (`integration-dialog-size.ts`), which puts its dialog in the
wide variant. A new one that forgets fails `integration-dialog-size.test.tsx`.

The panels that hold a list share their scaffold. The Ross TSL feeds and the
ProPresenter instances, which buffer their rows behind a Save button, use
`useRepeaterRows` (`integration-panel-helpers.ts`). The OSC targets, RossTalk
targets and wireless connections, which save each edit as it is made, draw their
list through `integration-row-list.tsx`, their badge through `TargetBadge` or
`ConnectionBadge`, and their Test through `useConnectionTest` and `TestResult`
(`test-result.tsx`). What a row holds stays in its panel.

A `type: "number"` field prefills when nothing is saved: its `default` if it
declares one, otherwise its `placeholder` when that parses as a number. A field
where BLANK is the setting — a port that is not configured yet, an interval
that means "same as" another — declares neither, and carries
`unsetHint` instead: the short string its empty box shows, and the opt-in to
being blankable at all. Two do (`ross-tsl.port`,
`sensource.attendancePollSeconds`). Their box opens empty, clearing one back to
blank is a save the operator can make, and a stepper pressed on a blank one
lands on the lowest value the field permits — its `min`, or zero where it
declares none. A number field with none of the three shows a bare 0 for a value
it does not have: a number the operator reads as a setting, and one a stepper
press turns into a real one. So a prefill is not optional for a setting that
must hold a number. `integration-number-fields.test.tsx` pins the count and the
biconditional.

`min` and `max` bound what can be TYPED into a field, not what may already be
stored in it. A value saved before the bound existed keeps its number and goes
on being displayed; only a value the operator enters in that edit is pulled
inside the bounds. Clamping a stored value on a click in and a click out was a
silent config change nobody asked for: a poll interval of 100 became 200, and
because the poller ignored anything under 200 that box went from falling back to
one request a second to making five. Bounds may therefore be added to an
existing field without rewriting anybody's setting.

Keep `unsetHint` short: the field is 176px, and "Same as poll interval" is
clipped where "Same as above" is not. The wireless connections panel renders
`ConfigField`s too and ignores it — it has no prefill ladder at all, so its
number fields show 0 until they are set.

Build integrations efficiency-first: change-driven broadcasts, reuse the shared
SSE stream, gate polling and broadcasting on demand, back off when unreachable.

Gate on `inDemand`, never on an SSE-subscriber check. A subscriber check answers
"is a BROWSER watching"; the automation engine reads these channels in-process,
where no such check can see it. Gates written against subscribers alone left
enabled rules that had simply never run on an unattended box, with no error
anywhere — the state an appliance is in for most of the week. `inDemand` (and the
`channelInDemand(channel)` behind it) counts both. A producer that is not an
integration asks `channelInDemand` directly; a consumer that is not a browser
declares itself with `addChannelDemandSource`.

### The snapshot version

A status channel broadcasts only when its value changes, and a display hydrates
with a one-shot read alongside it. If the push lands first, an older read must not
overwrite it: with no further broadcast until the next real change, the wrong value
would stand for as long as the building stayed quiet.

So every status snapshot carries `rev`, a counter the integration advances only
when a frame actually goes out. The hydrate read (`getLatest()`) and the pushed
frame carry the same counter, and `useStatusChannel` applies the read unless it is
strictly older than a push already applied. Pushes always apply, which is also how
a client recovers when the server restarts and the counter returns to 0.

`rev` is additive: a consumer that has never heard of it — the Bitfocus Companion
module reads several of these channels from its own repository — simply does not
read it, and nothing else about these payloads changed.

Change-driven channels that are not status integrations carry no `rev` and cannot
be given one: the OSC feedback map, the baptism timer, wireless telemetry, the
ProdCom transcript buffer, the integration list, the patch file and the calendar
grid are all pushed by other machinery, and the calendar's payload is by design
free of per-fetch values. The same race is the same bug there, so `useStatusChannel`
falls back to the one fact left — whether the frame is LIVE or a REPLAY of the
snapshot `api.ts` caches for late subscribers. A live frame is something the server
sent after the read went out, so it wins; a replayed frame can be hours old
(the server stops feeding that cache for a channel nobody is subscribed to), so it
is applied for the first paint but never vetoes the read.

## Automation

Rules that fire integrations from Stage's own state — see [Automation](../automation.md).
