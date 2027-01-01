# Widget reference

Every widget the app can draw, what it shows, and where that number comes from.

![A wall display built from widgets: mic slots, countdown, clock, messages, service order and status tiles](../images/wall-stage-wall.png)

Widgets are one registry used by every surface. The same **Clock** is a Home tile,
a stage-display readout and a console button — so anything here can go anywhere,
and a widget added to the app appears in all of them at once. Where a widget looks
different on Home than on a wall, it says so below.

- **Add one to a screen**: Screens → a view → **Edit** → **Add widget**.
- **Add one to Home**: the pencil in the Home header → **Add widget**.
- **Change one**: click it in the editor and use the inspector, or **right-click a
  Home tile** — or tap and hold it — for its size, when it shows, and the few
  settings it supports.

A widget whose integration is not set up draws a dash rather than disappearing, so
a screen does not silently lose a tile when a device goes offline. The widget shelf can
hide those: **Hide what is not set up**.

A status readout also draws that dash on a screen that has just loaded, until its
source answers for the first time. Offline, No recorder, No teams followed,
ProPresenter offline, No live service, No service plan, a Button's Unbound, a
baptism count of 0 and a screen tile's dark dot are each a claim, and none is
drawn before the answer that makes it true. A plan that could not be read says
**Couldn't load the plan** rather than that there is none.
A widget watching more than one source — **Record status** on any recorder,
**Streaming status** on every platform — waits for all of them, unless one is
already recording or live.

See also [Layout editor](layout-editor.md) for placement, sizing and styling, and
[Integrations](../integrations/README.md) for setting up the sources below.

---

## Text & time

| Widget | What it shows | Source |
|---|---|---|
| **Text** | Words you type, unchanged | You |
| **Clock** | The wall clock | The server's clock, in the app time zone |
| **Date** | Today's day and date | The server's clock, in the app time zone |
| **Timer** | A countdown or clock from the service, ProPresenter or a baptism | Planning Center Live · ProPresenter · the baptism recorder |

**Clock** follows the app-wide 12/24-hour setting unless you set one on the widget
itself — a clock deliberately put on a wall in 24-hour does not flip when someone
changes their preference in the app. **Seconds** (on by default) and **AM/PM** (on
by default, and only offered in 12-hour format) are separate switches.

**Date** draws two lines of one size, the weekday over the date: "Sunday" over
"Dec 27". **Lines** set to One writes it on one line, "Sunday, Dec 27". **Weekday**
is the full name, the short one or off, and off leaves the date alone on a single
line. **Month** is the full name, the short one or the number, and **Year** adds the
year. It changes at midnight in the app time zone with nothing to reload. A date too
wide for the widget shrinks to fit, both lines together.

**Timer** reads one of three sources, chosen at the top of its settings. A layout
saved with a PCO countdown, Service timer, ProPresenter timer or Baptism timer
opens as a Timer and draws the same. A saved source this version does not know
(a hand-edited or imported layout) reads as Service, and says so once on the log
under `[layout]`.

- **Service** — before the service, the time until it starts; while an item is
  live, that item's time left, counting up when the item has no length. The
  caption is the live item's name until you type one. The sub-line holds nothing
  until **Show the next item** is on, which adds a `Next · <title>` line. That
  is the service's only sub-line, so it has no separate sub-line switch.
- **ProPresenter** — one timer by name, or the first running one, with the time
  as ProPresenter reports it. The timer's name sits on the sub-line. Amber near the
  end reads that time, so it is meant for a timer counting down.
- **Baptism** — one of nine readouts of the baptism session: **The running
  clock** (the running testimony or baptism clock, `0:00 ready` when idle),
  **Testimony time** (this person's, once banked — frozen while their baptism
  itself is timed), **Session time** (wall clock since the session started, never
  paused), **Average per person**, **Last person**, **Phase** (the word — idle,
  armed, testimony or baptism), **Person** (`Person 3`, or `3 of 7` in grouped
  mode once the testimony pass has run — per-person mode never has a total),
  **Count** and **Total**. Armed reads as its own word rather than a running
  clock or a person number, on every readout. A baptism clock counts up from
  zero, so it has no amber or red. See
  [ServiceCue and Baptisms](../features/servicecue-and-baptisms.md).

A new Timer starts with its source's caption written in (`Stage timer`,
`Baptisms`; the service has none, so it shows the item's name). Changing the
source swaps the caption while it is still the old source's own, and clearing the
field means no caption. A Service or ProPresenter Timer turns **red** once its
time is over (**Red on overrun**, on) and **amber** from a number of seconds left
(**Amber near the end**, off; 60 when switched on).

Until a source has answered, a Timer reads a plain dash and says nothing. A
ProPresenter that has answered and reports not connected reads as a dash with
**ProPresenter isn't answering** on the sub-line, unless **Hide when idle** is on:
then the Timer draws nothing, down or idle, and stays hidden through the first
read. A ProPresenter that is not set up reads the plain dash, not the sentence.
On Home a Timer is the wall readout, except a Service Timer with **Show the next
item** on (how a new Timer starts), which is a stat card like the cards beside it.

## PCO / service

| Widget | What it shows | Source |
|---|---|---|
| **Current item** | What the plan is on right now | Planning Center Live |
| **Next item** | What comes after it | Planning Center Live |
| **PCO Prev/Next** | Buttons that move the service on | Planning Center Live (writes) |
| **Service pacing** | How far ahead or behind the whole plan the service is, or when it is projected to end | Recorded service timeline · Planning Center Live |
| **Next service** | The next plan, its series and when it starts | Planning Center |
| **Needs attention** | What is wrong right now, each problem with a Snooze and its fix, and one line naming everything healthy. See [Needs attention](../features/operator-app.md#needs-attention) | Readiness checks, wireless, screen presence, REAPER and OBS, integration states |
| **Readiness** | What still needs doing before the next service, including the plan's own checklist ([plan notes](../integrations/planning-center.md#plan-notes-as-a-checklist)) | Planning Center + integration states |
| **Recent services** | Attendance, length and start time, recently averaged | Recorded history |
| **Plan file** | A page from a file attached to the plan | Planning Center attachments |
| **Embedded view** | Another view, drawn inside this one | This app |
| **Embedded screen** | What another screen is showing, following its routing | This app |
| **Service order (legacy)** | The plan as a running list with the live item marked | Planning Center |

**Recent services**, **Screens**, the service **Timer** and **Current item** also expand on Home; see [Expanding a tile](../features/operator-app.md#expanding-a-tile).

**Recent services** shows the active service type's average attendance, peak,
length and start time, and — when its tile is tall enough — an attendance trend
like the Trends card on **History**. Right-click it — or tap and hold it — for **SPL trend line** — the service level
for each date, behind the attendance curve on its own dB scale — and **Metric**,
which picks the Smaart metric it plots. See
[Attendance and history](../features/attendance-and-history.md).

**Service pacing** carries slippage forward from earlier items and keeps growing
while the current item runs long, so it answers "are we going to finish on time",
not "was that item long". It needs a recorded service timeline; without one it
shows nothing.

A live cut or extension in Planning Center Live counts at once. Pacing projects
where the current item will now end: cut a 30:00 item to 27:00 a minute in and a
service 3:03 behind reads 0:03 behind straight away, holds there until 27:00,
and then grows as the item runs past it. Each item is still judged against the
length it had when it went live, so the figure does not jump when an edited item
ends at or after the later of its edited and planned lengths; one that ends
sooner moves pacing by the time it saved, as any item that ends early does. An
item cut below what it has already run reads as ended now.

An item Planning Center Live had already been sitting on before this recording
began — left running from an earlier session, e.g. an operator who forgot to
advance PCO Live after a previous service — does not count toward pacing: it is
carried into the record with its start clamped to the moment recording opened,
so it cannot backdate the readout by hours or days. An operator can also reset
pacing mid-service (on **History**, from the live service's page, or the console's live controls,
while a service is recording): items before the reset stop counting and the
baseline moves to the reset instant, which is the tool for "this item ran long,
stop holding it against the rest of the service" without touching the recording
itself. The item live through a reset is budgeted afresh from the reset, so a
Planning Center Live cut or extension to that item, before or after the reset,
does not move pacing; edits to later items do.

Turn on **Projected end time** and the same widget leads with the wall-clock time
the plan runs out instead of the drift figure. The drift moves under it when
**Show ahead/behind label** is on. The projection needs a live item with a planned
length, so it works with no recording running — but where it cannot answer it
shows a dash rather than a time: no service live, the service already past its
SERVICE END marker, or a plan whose lengths are not filled in. Items Planning
Center marks as post-service are left out. The live item's length includes any
time added or taken off in Planning Center Live; one cut to 0:00 or below counts as
over, so the rest of the plan runs from now. The time renders in the app's time zone
and 12/24-hour setting ([Settings → Advanced](../ops/install-and-config.md#time-zone)),
so a screen driven from a UTC server still reads the venue's clock.

**Plan file** picks its file by name: the first file on the current plan whose
name (or the item it hangs off) contains the **Match** text. It keeps checking
until it has one. A plan with no matching file shows a notice and is asked
again every two minutes, so a stage plot attached after the display loaded
appears by itself. A load that fails (Planning Center unreachable, a download
link that expired) is retried after 5, 15 and 45 seconds and then every two
minutes. Once the file is up it is checked every five minutes. The server reads
the plan's file list from Planning Center at most every three minutes (45 seconds
around a service), so a revised file on the same plan replaces it within about
eight minutes, and a page that has just loaded may show the browser's copy until its
first check. A check that finds the same file does nothing, and the old picture
stays until the new one is ready. A failed
check never swaps a picture, or the notice on screen, for another one. Switching
plans loads the new plan's file at once. A display whose file fails to load, or
whose check fails, logs a `[plan-file]` line the first time and again whenever the
reason changes (an HTTP status, a timeout, a decode error), never once per retry,
so `/log` says which page, which file and why, and one more when the file draws again.

**Embedded view** and **Embedded screen** can be expanded: on an operator
surface each tile carries a control in its bottom-right corner that grows it to
fill the window, and Escape or the panel's close button brings it back. Nothing
navigates, so there is no page to return from. A screen showing the same layout
gets no such control — an overlay opened by a passer-by would stay open until
somebody walked over to it.

A tile whose view holds embeds of its own carries **one** control, the outer
one: what is drawn inside it is that tile's content, not a tile in its own
right. Expand it and the tiles inside the panel get their own controls back, so
a multiview inside a multiview still drills down one level at a time; Escape
closes one level per press.

**Service order** is superseded by ServiceCue — see
[ServiceCue and Baptisms](../features/servicecue-and-baptisms.md). It is kept so
existing screens do not break.

**Embedded view** offers every view kind and draws every one of them, **Calendar**
included. Dashboard, Stage and SPL Rundown draw in an Embedded view like any
other kind, with no screen behind them — see
[Multiviews](layout-editor.md#multiviews).

A **Calendar** view draws the current month as six weeks, marks today, and
highlights the one timed event running right now. A day that will not fit shows
the first few events and then a `+N more` count. On a console — anywhere controls
are live — the header carries chevrons to page up to three years either way, and
a Today button back. A wall display has no chevrons and always shows the current
month; a console that was paged away returns to it after ten minutes. Which calendars and tags it
draws are set on the view, not globally, so two screens can show two departments
— see [Planning Center Calendar](../integrations/planning-center.md#calendar).
There is no booking-versus-event setting, because Planning Center does not model
the difference. Today and the running event are decided on the server's clock, in
the app time zone, rather than on the screen's own clock — so a display whose
clock has drifted still marks the right day.

## Status

| Widget | What it shows | Source |
|---|---|---|
| **Record status** | Red while ANY recorder is rolling | OBS + REAPER together |
| **Streaming status** | Whether anything is going out, and for how long | Resi + YouTube + OBS together |
| **Integration status** | Whether one integration is connected | That integration |
| **Screens online** | How many displays are connected, of how many | Live display presence |
| **Recording** *(Home)* | Is anything rolling — every recorder, or one you pick | OBS + REAPER |
| **Streaming** *(Home)* | Live or off air, across every platform or one you pick | Resi + YouTube + OBS |
| **Live scores** | Live score for a team you follow | ESPN public scoreboard |
| **Scores** *(Home)* | Followed teams' scores, on your own page | ESPN public scoreboard |

**Streaming status** and the Home **Streaming** object pick their platform with
**Source** at the top of their settings: **Any**, **Resi**, **YouTube** or **OBS**.
Any answers for whichever is live. OBS reports that it is streaming but not when it
started, so pinned to OBS the widget says **LIVE** with no elapsed clock. Where the platform reports one, it also shows the
live viewer count beside the elapsed clock, and turns amber when a scheduled
broadcast is past its start time with nothing going out — only YouTube reports
either, and only on its public path. See [YouTube](../integrations/youtube.md).

With **Source** on **Resi**, both also offer **Device** (one watched encoder or decoder)
and **Appearance**: **Status**, or **Compact metrics**, a tile with the device's site,
state, readings and problems. See
[One device, or its readings](../integrations/resi.md#one-device-or-its-readings).

**Live scores** shows one game: a team you follow, or **any followed team**, which
picks whichever of them is playing and prefers the one that scored most recently.
Nobody is standing at a wall display to choose, so that is the default. **Show
sport detail** draws the bases and count, the down and distance, or the game
clock; turning it off leaves the score and the status line. The teams themselves
are chosen in Settings, Integrations, Live scores — see
[Live scores](../integrations/scores.md).

The Home card is a quieter reading of the same thing: a chip in the team's color,
the name, the score, and the trailing side dimmed. It shows one matchup on a
Medium tile and up to three as you make the tile taller. It stays on the page
during a service by default — Sunday afternoon football overlaps the second
service in most churches, which is the day the card exists for — and its own
settings can hide it while a plan item is live.

### The four "is it happening" widgets behave alike

**Record status**, **OBS status**, **REAPER status** and **Streaming status** share
one composition — the source as a caption, the state as a word, and a ticking
number underneath — and all four **fill the whole widget while active**: red for a
recorder, green for a stream. They are usually side by side on the same wall, and
a widget answering the same kind of question in a different shape reads as a
different app.

Per widget you can turn that off (**Fill green when live** / **Fill when
recording**, which colors just the word instead), hide the number, or make it a
tally light with **Hide when idle** — nothing drawn at all until something is
going out.

On Home, the **Recording** tile carries **Start** and **Stop**, and a live service **Timer** carries **Prev** and **Next**; see [Actions on a tile](../features/operator-app.md#actions-on-a-tile). A wall draws neither.

The Home **Streaming** tile is one object in two presentations. On Home it is a
card in a row of cards; put one on a screen and it wears the composition above,
beside OBS status and REAPER status. So all of its settings are offered on Home,
and two of them describe what the tile does on a screen: **Elapsed time** applies
on both surfaces, while **Fill the card when live** and **Hide when idle** shape
the screen presentation, which is the only one that fills or hides.

Right-click a Home tile — or tap and hold it — to choose what it answers for:
**Platform** on **Streaming** (any, Resi, YouTube, OBS) and **Recorder** on
**Recording** (every recorder, OBS, REAPER). Both also offer **Elapsed time**.
**Streaming** on Resi also offers [**Device** and **Appearance**](../integrations/resi.md#one-device-or-its-readings). A
**Timer** offers **Red on overrun**, **Show the next item** (Service source) and
**Hide when idle**; a Baptism Timer offers only the last.

> Four Home cards are marked *replaced* below — **OBS recording**, **REAPER
> recording**, **Resi status** and **YouTube status**. Each was the general card
> with its source fixed, so the choice moved onto the card itself and the four left
> the palette. Cards already on a page keep working and keep drawing exactly what
> they drew; open the layout inspector on one to swap it for the card that
> replaced it.

## OBS

| Widget | What it shows | Source |
|---|---|---|
| **OBS status** | Red while OBS is recording, streaming or running a virtual camera | obs-websocket |
| **OBS recording** *(Home, replaced)* | Rolling or stopped, with the elapsed time | obs-websocket |

**OBS status** picks which output it watches — recording, streaming or virtual
camera — and can show the record timecode underneath. See
[OBS](../integrations/obs.md).

## REAPER

| Widget | What it shows | Source |
|---|---|---|
| **REAPER status** | Red while REAPER is recording | REAPER web interface |
| **REAPER recording** *(Home, replaced)* | Rolling or stopped, with the elapsed time | REAPER web interface |

**Show position** puts REAPER's transport position under the word, trimmed to
whole seconds. See [REAPER](../integrations/reaper.md).

## Resi

| Widget | What it shows | Source |
|---|---|---|
| **Resi status** *(Home, replaced)* | Live or off air, with the elapsed time | Resi encoder status |

Set the Home **Streaming** card's **Platform** to Resi for the same reading on your
own page. The elapsed time runs from the start of the broadcast Resi lists for the encoder,
or, when it lists none, from the moment the app watched the stream go live. A stream with
neither shows **Live** with no number — see [Resi](../integrations/resi.md#elapsed-time).

## YouTube

| Widget | What it shows | Source |
|---|---|---|
| **YouTube status** *(Home, replaced)* | Live or off air, with the elapsed time | YouTube Data API |

Set the Home **Streaming** card's **Platform** to YouTube for the same reading on
your own page. YouTube reports a real broadcast start, so its elapsed time is exact. See
[YouTube](../integrations/youtube.md).

## ProVideoPlayer

| Widget | What it shows | Source |
|---|---|---|
| **ProVideoPlayer layers** | What ProVideoPlayer has on each layer, and how long is left | PVP Network API |
| **ProVideoPlayer** *(Home)* | Every layer holding something, and how long is left | PVP Network API |
| **ProVideoPlayer now** | What is on screen right now, and how long is left | PVP Network API |
| **On screen now** *(Home)* | The one thing ProVideoPlayer has up, and how long is left | PVP Network API |

There is no preview image on any of them: ProVideoPlayer's network API offers no
thumbnail or frame of any kind, so these report names, states and times only.

**On screen now**'s right-click menu has the **Layout** choice (Full, Compact,
Countdown only), **Label** while the layout is Compact, and the **Progress bar**,
**Next command**, **Warn near the end** and **Count down stills** switches. Next command
is offered only while the layout is Full, the one layout that draws it.

### Stale

A countdown shows the time ProVideoPlayer last reported. When reports stop, the
number holds where it was, dimmed and out of any warning color, the state word
reads **stale**, and a dashed amber ring is drawn round the widget (the layer
lists have the word and the dimmed time, and no ring). Full names the cause under
the number:

- **No answer from PVP**: ProVideoPlayer stopped answering. The clip is held until
  it would have ended, and then the widget reads as offline. Turning the integration
  off while a clip plays reads the same way.
- **No server updates**: nothing has reached this display for 6 seconds, or 8 on the
  [polling transport](../display-urls.md#polling-transport). It clears with the next
  update.

Only a clip that was playing is held. A still, a paused clip and an empty layer go
to the offline state at once.

### The layer list

One row per layer: the layer's name on the left, then the file it is holding and
how much of it is left. A layer with nothing on it reads **empty**.

The word after the time says what is unusual — **still** for a graphic, which has
no duration to count and so shows no time at all; **paused** for a clip that has
stopped where it was; **ended** for a clip that ran out and is holding its last
frame; **stale** for a time that is held ([above](#stale)); **hidden** or **muted** for live
content nobody can see or hear; and a percentage for a layer that has been faded. A still also reads **on screen
m:ss**, counting UP from when its current file first appeared — there is no
per-layer hold to count DOWN against here; that lives on **ProVideoPlayer now**,
below.

**Show** chooses between every layer, only the layers holding something (the
default), and one layer by name. Naming one layer picks it from a dropdown of
PVP's own live layers, each with its current state word beside it, or **Type a
layer name…** to type one instead — kept visible whenever the typed name is not
(yet) one PVP is reporting, so a layout can be built on a laptop away from the
machine. Until a layer is chosen the widget shows nothing and says so. A name that does not match a live layer shows its own selected option,
labelled **not found**, rather than snapping back to a default. A name two PVP
layers share is one option, labelled **duplicate**, and the widget shows neither
layer and says so. **Progress bar**
adds a hairline rule under each rolling clip; it is off by default, because the
time remaining is always shown and four rules stacked in one tile is a lot of
chrome for a glance.

A layer list longer than its widget is clipped — a screen cannot scroll — so the
widget says **+N more** in the corner rather than dropping the tail silently. The
Home card shows up to three layers and does the same.

### ProVideoPlayer now

The same data as one reading rather than a list, leading with how long is left:
while a clip is rolling, the countdown IS the value, with the file it belongs to
and the file's total length underneath. A layer with nothing left to count —
still, ended, or nothing on it at all — falls back to the current command's name (or
the file name, without its extension, when there is no command to read), with a state
word — **playing**, **stale**, **paused**, **still**, **ended**, **empty**, **not
found** or **duplicate** — beside the caption.

**Layer** picks which layer it reads, from the same dropdown of live layers the
layer list's Show uses (see above), or Any layer with content to follow whichever
layer has something on it. Naming a layer changes the caption itself: it reads
`PVP · <layer name>` in every state, including empty and not found, so the tile
says which one it is without waiting for content. With no layer named the
caption is the fixed word "ProVideoPlayer" (Compact: bare "PVP"; Countdown only
draws no caption at all). A named layer
PVP is not currently reporting reads **not found**, with its own sentence — never
"empty", which is a different problem (the layer exists and has nothing on it).
A named layer two PVP layers share reads **duplicate** and shows neither of them.

**Progress bar** draws a hairline rule under the countdown. It advances smoothly
rather than a step a second, and snaps instead of sliding whenever the change is
not a tick — a command change, a scrub, or a display waking up. A paused clip holds
its bar where it stopped.

**Next command** names the entry after the current one in its playlist. Read the
caveat before you rely on it: **that is the next playlist entry, which is what
plays next only while the playlist keeps auto-advancing.** Fire a command by hand and
this line is wrong until the next poll. It is the quietest line on the widget for
that reason, it is never drawn without a current command to anchor it, and it can be
switched off.

**Layout** chooses how much the widget draws. **Full** is the composition above.
**Compact** trades it for two lines: the caption becomes
`PVP · <label>` (or `PVP · <layer name>` when a layer is pinned, in every state),
and the value is the countdown alone while there is one. With nothing to count —
a still, an ended clip, or an empty layer's dash — the value falls back to
whichever of the command name or the file name is NOT already the caption, so the
tile never repeats itself and never reads the literal "no duration". **Label**
chooses what the Compact caption names when no layer is pinned: the layer's
current command, the media file's name with or without its extension, or the
layer's own name. It falls back to the file name when there is no command name to
read, and it has no effect on a pinned tile, whose caption is always the layer's
own name. A widget saved before Layout existed with Compact switched on opens as
Compact.

**Countdown only** draws the time left and nothing else: no caption, no state
word, no command name, no sub-line, no next command. The number fills the widget — as
tall as 62% of its height allows, and never wider than its width allows for the
digits it is showing — and follows a resize. It reads `m:ss`, or `h:mm:ss` past
an hour. With nothing counting — nothing on the layer, a layer PVP does not
report, a still with **Count down stills** off — it shows a dim dash, so a blank
widget never looks like a frozen one. An ended clip holds **0:00**, with a full
bar and in red when **Warn near the end** is on, until the layer moves on. A paused clip is the
reverse: it draws its frozen time with no state word, since there is no room for
one here — switch to Full or Compact to see **paused**. **Progress bar**,
**Layer**, **Count down stills** and the **Align** pad still apply (the bar is a
hairline along the bottom edge). **Next command** and **Label** are not shown in
the inspector, since neither is drawn in it. (Next command is also unused by
Compact, and Label by Full, and they are not shown there either.)

**Warn near the end**, off by default so an existing widget is unchanged, turns
the time and the progress hairline amber at **Amber at** seconds left (default
30) and red at **Red at** (default 10), in every layout. Both are inclusive —
the time is amber from 0:30, red from 0:10 — and judged on the second the digits
show. **Red at** is never above **Amber at**: the field holds a higher number
at the amber value, and a stored red above the amber is read as the amber, so
the two colors arrive together. The thresholds are set in the layout editor's
inspector; the Home card's right-click menu has the on/off switch only. The
colors are the app's own caution and over tokens, the same ones a Home stat
takes when it earns a state color. A still counted down from a short hold
starts inside the amber threshold, so with Warn near the end on it reads amber
from its first frame; lower **Amber at** if that is not wanted.

**Count down stills**, off by default, counts a STILL down the way a rolling clip
already counts down — the value slot, the progress bar and (in the normal
composition) the sub line all read exactly as they do for a clip. PVP's API never
reports a still's duration, so the hold comes from **Still hold (seconds)**, a
per-widget number from 1 to 3600 that appears once this is on; left alone it follows the PVP
integration card's own Image Duration default, and editing it pins the widget to
its own number. It is off by default and
per-widget on purpose: a still's Duration is set at import and stored on every
image in the library, including ones whose Next Behavior is None and that never
advance — a countdown on a graphic that is not going anywhere would be a lie, so
this is the operator opting IN a specific widget, for a layer whose command actually
advances on the hold (a rotating pre-roll, say). Once the hold runs out the
countdown holds at 0:00 with a full bar rather than switching to another state.

With **Count down stills** off, a still still gets one line the countdown steals
otherwise: the normal composition's sub line gains **on screen**, counting UP
from when the file first appeared, on the same clock the layer list's own **on
screen** reads (Compact and Countdown only show nothing extra).

The **last cue** a layer played is deliberately not shown on any of these. PVP
reports it and it never clears, so four idle layers were observed all naming the
same command while showing nothing — and it disagrees with the file that is actually
up even on a layer that is playing. See
[ProVideoPlayer](../integrations/provideoplayer.md).

## ProPresenter

| Widget | What it shows | Source |
|---|---|---|
| **Current slide** | The words on the slide showing now | ProPresenter |
| **Next slide** | The words on the slide coming next | ProPresenter |
| **Lyrics** | The words on the slide, with its group as ProPresenter names it | ProPresenter |
| **Slide notes** | Speaker notes on the current slide | ProPresenter |
| **Slide image** | A picture of the slide showing now | ProPresenter thumbnails |
| **Slide progress** | How far through the presentation | ProPresenter |
| **Section chip** | The part of the service running now, as a label | ProPresenter |

**Slide progress** reads as a fraction, a count remaining, a percentage or a bar.

**Lyrics** draws the words on the current slide with the group the slide belongs to
(Verse 1, Chorus, Bridge) as a tag, in ProPresenter's group color, and what comes
next underneath. The group names and colors are ProPresenter's own, and the order
the groups play in follows the presentation's arrangement, so a chorus played three
times is three places in the strip. It has three layouts:

- **Above**: the tag over the words. The default.
- **Beside**: the tag in a column to the left of the words, so a run of slides lines
  up down the screen.
- **Arranged**: every group of the song in play order as a strip of short tags
  (V1, C, B), the current one lit and the ones already played dimmed, with the words
  under it.

A slide with no words (an Intro or an Outro) shows its tag alone, or nothing, as
set; a slide that belongs to no named group, such as a media slide, has no tag to
show. Nothing is drawn underneath on the last slide. **Next group** underneath is
the next group with a different name, so a chorus played twice in a row is skipped
to the group after it, while the Arranged strip shows both. The widget draws
nothing while ProPresenter has not answered yet, a dim dash when ProPresenter is
not connected or has no presentation open, and never the words of a slide that has
gone. **Short** tag text is derived: Verse 1 is V1, Chorus C, Pre-Chorus PC, Bridge
B, Tag T, Intro and Outro stay whole, and any other name is the initials of its
words or its first three letters, with a trailing number kept (Interlude 2 is IN2).
On Home it is a card in the theme's own colors, large and shown during a service
to start.

A **Timer** on the ProPresenter source finds its timer by name, so renaming it in
ProPresenter breaks the link. With more than one ProPresenter connected, these
widgets and the Timer pick which instance they follow. See
[ProPresenter](../integrations/propresenter.md).

## Mics & RF

| Widget | What it shows | Source |
|---|---|---|
| **Mic slots** | Who is on which mic, as a grid of cards with channel number, capsule and in-ears badges | Planning Center team and prep tags + wireless gear |
| **Wireless summary** | How many packs are online, and their batteries | Every wireless connection |
| **Mic channel** | RF, battery, runtime and frequency for one pack | One wireless channel |
| **Charger battery** | Battery levels in the charger bays, live as each bay reports | Shure SBC chargers |

**Wireless summary** can be expanded on Home to list every channel with its battery, time left, RF bars and whether it is muted or offline; see [Expanding a tile](../features/operator-app.md#expanding-a-tile).

**Wireless summary** leads with the online count and qualifies it underneath with
the lowest battery in the fleet, and — if you turn it on — the **shortest runtime
remaining**. Both are minimums: the pack that runs out first is the one that
decides whether somebody has to move mid-service.

**Mic channel** shows battery percentage as its headline figure with RF and
frequency underneath. Turn **Battery %** off and **Time remaining** on to make the
runtime the headline instead — the figure Wireless Workbench leads with, and the
one that answers "will it last the service". A percentage cannot: the same 60% is
three hours on one pack and forty minutes on another.

Runtime comes from the receiver, not from us, so it is only shown where the gear
computes one — Shure Axient Digital and ULX-D report it, and a dash means this
receiver does not.

Neither figure includes charger bays, and **Mic channel** does not offer them in
its channel picker either: a bay has no RF and no frequency, so a widget bound to
one could only ever draw a dash. **Charger battery** is the widget for bays. IEM
packs are offered, since those do have RF and a battery.

See [Wireless Gear](../integrations/wireless.md) and [Mic slots](../slots.md).

## Audio (SPL)

| Widget | What it shows | Source |
|---|---|---|
| **SPL meter** | The live sound level | Smaart |
| **Sound level** *(Home)* | The loudest level right now, its metric and meter | Smaart |

**SPL meter** picks its meter and which metric to read, and can color itself past
thresholds you set. See [Smaart](../integrations/smaart.md).

**Sound level** reads whichever meter is loudest. To watch one instead,
right-click the tile — or tap and hold it — and pick it under **Meter**; pick
which Smaart metric it reads under **Metric** (Automatic prefers the A-weighted
one). A pinned meter or metric that stops reporting says so rather than falling
back to another one, so the number on the tile is always the channel and metric
its caption names.

## People

| Widget | What it shows | Source |
|---|---|---|
| **People counter** | How many people are in the room | SenSource Vea |
| **People summary** | Several attendance numbers side by side | SenSource Vea |
| **People graph** | How the room has filled over time | SenSource Vea |

**People counter** reads either attendance (everyone who came in today) or
occupancy (how many are in the room now), for the building or one zone. Peak, min
and average are building-only — the zone endpoint does not report them. See
[SenSource](../integrations/sensource.md).

## Transcription

| Widget | What it shows | Source |
|---|---|---|
| **Transcription** | Live captions of what is being said | The transcription service |

**Mode** picks **Latest**, one line that replaces itself as new words arrive, or
**Rolling**, a multi-line feed like the Captions display: the newest line sits at
the bottom, and older lines are cut off at the top once the widget is full. It has
no scrollbar; the Captions display is the place to scroll back. In Rolling,
**Lines** caps how many show, 1 to 10; left blank it reads **Fit** and shows as
many as the widget holds. **Channels shown** hides any channel from this widget, and lists
the channels once captions have arrived.

## Control

These do something when pressed, so they only act on a surface that accepts
input — a console, or an operator's browser. On a wall display they draw and do
nothing.

| Widget | What it does | Target |
|---|---|---|
| **OSC button** | Sends an OSC message, and can reflect the device's state back | LAN gear over UDP |
| **RossTalk button** | Fires a RossTalk command | A Ross switcher |
| **Button** | Presses a Companion button, an app action or a command. Set under **Presses**: see [below](#control) | This app, via Companion for a Companion button |
| **Notes** | A note typed on a console and shown wherever the widget is | This app |
| **Checklist** | The plan's own checklist, ticked off here ([plan notes](../integrations/planning-center.md#plan-notes-as-a-checklist)) | Planning Center |
| **Message composer** | Where a producer sends [stage messages](../features/stage-messages.md): who it goes to, quick messages, the text, an alert switch, and the day's thread with its replies | This app |
| **Messages** | The newest three [stage messages](../features/stage-messages.md) sent to this screen's groups, each with its sender, its age and the latest reply under it | This app |

A **Notes** widget keeps its own text: everyone looking at that widget sees the
same words, but a second Notes widget, or a copy made by duplicating the view,
starts empty. It can be typed into on a console and is read-only on a wall
display. To write on a console and show the note on a wall, put the Notes widget
in a view of its own and add that view to both layouts with **Embedded view**:
both embeds are the same widget, so an edit on the console reaches the wall
within about a second.

Every **Checklist** reading the plan's checklist shows the same rows and ticks,
wherever it is placed.

See [OSC](../integrations/osc.md) and [RossTalk](../integrations/rosstalk.md).

A button's label is centered on it, in the middle both ways, and wraps inside it
with a margin on every side. A word longer than the button breaks, and text that
still does not fit is clipped at the button's edge rather than drawn over its
neighbours. The OSC button, the RossTalk button and the Button draw it the same way.

**Button** presses one thing, and every press is a command, so Simulate mode,
Disarm, the cooldown and the service guard apply to all of it. **Presses**, at the
top of its settings, has three choices:

- **Companion**: one Companion button, from the live export.
- **App action**: one of the app's own actions, with its fields.
- **A command**: a command that already exists.

**Companion** reads the connected Companion's own configuration. **Find a button
by label** searches every label on every page. The page dropdown, with ‹ and ›
arrows beside it, filters by number or name and leaves out pages with nothing on
them, so an install with a hundred pages stays usable. The page is drawn as
Companion draws it: its own colours, an icon above the label, at least 8 keys by 4,
and wider than that only as far as the page uses, its keys shrinking to fit the
panel so the page never scrolls sideways. A line under the grid names the hovered
or focused key in full, with its page, row and column, and the picked button at
rest. **Open large** shows the same page in a dialog with bigger keys and type;
picking a key there picks it on the Button and closes the dialog. A key's text is drawn as Companion draws it, with its line breaks, size and alignment, and its variables filled in with their current values. A page-number, page-up or page-down key is drawn blank and cannot be
picked. A reference key is drawn as the button it points at, marked **ref**, and
picking it presses that button. The picked button's page, row and column are shown
in that line. There are no typed coordinates: a button that is not in the export
cannot be pressed safely. With Companion unreachable the panel says so rather than
drawing an empty page.

**App action** lists every action in [Actions](../automation.md#actions), under the
same headings as the [automation rules editor](../automation.md), including
advancing or stepping back through the
[baptism timer](../features/servicecue-and-baptisms.md). Choosing one that takes
parameters shows the same fields the rule editor shows for it. A required field
left blank is marked, as in the rule editor ([Needs setup](../automation.md#needs-setup)),
and the Button keeps what it pressed before until every required field is filled in. A typed
field is saved a moment after you stop typing, at once if you switch pane, and at once if you
close the tab or reload the page. The command is made or rewritten in one request, so it can
leave with the closing page; a command made for a Button as the page closes is not bound to it (the reply
dies with the page, and the layout is saved separately), so it can be left unbound; the next pick on that Button reuses it. An action
that has since been removed or renamed still shows its stored id, marked as not
found, so the Button stays editable. **Press a Companion button** is not listed
here: it is the Companion choice.

**A command** binds the Button to a command that exists. The **Command** dropdown
lists **Your commands** first, including those hidden from Home Assistant, and then
**Built in**: the commands the app ships for OBS, REAPER, ProVideoPlayer and
itself, which need no rule behind them ([built-in commands](../automation.md#built-in-commands)).
A command that belongs to another Button is not offered. **+ New manual command…**
opens the [Automation](../automation.md#commands) page in a new tab, and a command made
there appears in the dropdown without reloading the editor. Two commands that would
read the same show their command name beside the entry. **Used on** lists the
screens that have a Button for the command, Home included.

A Companion or App action pick saves a command of its own for the Button, at once,
before the layout is saved. It is a **Called by name** rule named `btn_<label>`
(the picked button's or action's name when the label is blank), a `lower_snake_case`
name (accents folded to their letter, at most 60 characters) made unique against every command name and former name; one ending `_on` or
`_off` gets `_cue` added, because a lone one would read as half of an ON/OFF pair
and never appear in the list. It is enabled, hidden from Home Assistant, allowed
during a service, with no conditions and no cooldown, and it belongs to that
Button. Its spoken name is the picked button's or action's name, and it follows a re-pick:
it is what a Button with no label draws, so clearing the label later draws that name. The panel says *Saved as this Button's own command* with the name.
Picking again on the same Button rewrites that command's action in place: its name
does not change when the label or the pick does. The pick also points the Button at
the command in its saved layout, at once, so a pick made as the page closes or
reloads is kept whole. A pick is therefore not part of the layout's unsaved edits:
**Discard** and a Home sheet's **Cancel** leave the Button pressing what was picked.
**Undo** does not take a pick back either. A Button that is not saved yet is pointed
at its command in the editor, and is stored with the layout's **Save**. The bind changes
the saved layout, so a second editor already open on it is told *Someone else changed
this view* when it saves; the editor that made the pick is not. A Button duplicated with its command shares it until
one of the two is picked again: that pick leaves the shared command as it is for the
other and gives this Button a new one, which is made first. If the server refuses
the rule, the Button is left as it was and the reason is shown under the choice.

**List it with the other commands** releases the command from its Button. Nothing
else changes, and the Button keeps pressing it; it then shows in the Automation
page's list, where it can get a voice name, a Home Assistant entity and other
Buttons pointing at it. Choosing **A command** on a Button that had its own command
leaves that command in place; when its Button is removed or pointed elsewhere the
command is kept, never deleted.

The button shows the command's state: on, off, settling after a press, stale when
Companion has lost the device, dimmed when the command refuses.

A pair shows on or off from its state variable; a tap presses the opposite half,
and a pair whose reading is unknown presses ON. In the eight seconds after a
press it shows what was asked for and says it is settling. A dashed amber ring
means Companion has lost the device and the reading cannot be trusted. A command
that refuses — switched off, disarmed, not allowed during a service — says why on the
button. In Automation's Simulate mode a press is accepted and sends nothing, and
the button says *Simulated: nothing was sent*. One that needs a confirmation
cannot be fired from a panel; the rules page has the Test button for that. A press is recorded in the
[automation log](../automation.md) with the caller `console`.

Two color schemes, by what the switch means:

| Scheme | On | Off |
|---|---|---|
| Ordinary | green ring and dot | gray dot, no ring |
| Live — on air or recording | red ring and dot | green ring, meaning connected and standing by |

The live scheme is carried by the OBS recording, OBS stream and REAPER recording
built-ins. Everything else draws the ordinary way, and both draw an unreadable
state as the amber dashed ring.

**Label** is blank by default, which draws the name of what the Button presses.
**Show device** appears for a pair, or a command that has a room, and turns off the
line under the label.

On Home, a Button's right-click menu has **Presses…**, which opens the same
**Presses** choices and a **Label** in a sheet; **Save** stores them. A Button with
nothing chosen reads **Choose what it presses**, and tapping it opens that sheet.
A Button's own command made there belongs to Home.

A Button saved by an earlier version as **Run an action** is converted when the
server starts, when a view carrying one is imported, and when a layout carrying one
is saved (an older browser tab can send the old type back): it becomes a Button with
the same label, look and position, bound to a command of its own that runs the same
action with the same parameters, named `btn_<label>` as above. From then on the
Button obeys Simulate mode and Disarm, as every command does. The conversion runs at
every start, on import and on save, and logs one `[automation]` line, only when it
converted something, saying how many Buttons it converted and on which views. Until a
Button is converted (the rules could not be saved: the log says why) it draws **Needs
converting** and does nothing.

**Message composer** has no options. It draws, top to bottom: a header with the
name **Messages** and who a message from it is signed as, **To** (Everyone and
each group; Everyone stands alone, several groups can be picked, and the choice is
kept after a send), **Quick messages** (pressing one fills the box, it does not
send), the text box, **Alert: takes over the screen** beside **Send** (red, and
**Send alert**, while the alert switch is on), a line saying how many screens the
message reaches, and **Today**: the thread, newest first, each reply under its
message, with **Clear alert** on any alert still running. A message signs with the
screen's name on a screen, the console's name on a console in the app, and **Home**
on Home. A send that fails keeps the text and the choices and says why. Like every
control it does nothing on a wall display.

**Messages** shows the [stage messages](../features/stage-messages.md) that went
to Everyone or to a group it follows: up to three, newest first and largest, with
the sender and how long ago (against the server's clock) above each and the latest
reply in green below. Which groups it follows is its **Groups** setting. **Follow
screen**, the default, takes the groups of the screen drawing it, so one
layout shown in two rooms follows each. **Own groups** is its own list and
overrides the screen's; it is also the only way for a widget on a console in the
app to have any, since a console is not a screen. In the layout editor a widget with no groups of its own says **Follows the screen it
is on**; on a console in the app, which is no screen, it says **Choose groups for
this widget**; on a Screens-card preview it draws only its heading.
Before the server has answered it draws only its heading, never "No messages".

On a panel or a console in the app, **Messages** also draws the quick replies as
buttons under the newest message it shows, and the server checks the press against
the widget's groups ([Replies](../features/stage-messages.md#replies-and-who-may-answer)).
A wall display draws no buttons.

## Layout

| Widget | What it is |
|---|---|
| **Container** | Groups other widgets so they move and scale together |
| **Shape** | A rectangle or circle, for dividing up a screen |
| **Image** | A picture from a file or a URL |
| **Logo** | Your logo, from Branding |

**Logo** follows Branding rather than carrying its own file, so changing the logo
once changes every screen. See [Layout editor](layout-editor.md) for containers.

## Video

| Widget | What it shows | Source |
|---|---|---|
| **NDI video** | An NDI source from the network | NDI |
| **Video** | A live camera or program feed, chosen by id | The Video feeds page |

NDI needs the native client. The web build ignores this widget.

**Video** points at a feed set up once on the [Video feeds](../integrations/video-feeds.md)
page (under Screens by default) — renaming a feed there does not break a widget bound to it,
since the binding is the feed's id, not its name. Muted, with no controls
(except Listen, below), and it only opens a connection while it is actually on
screen and the tab is visible. **Feed** picks which one it plays. **Fit** chooses between
showing the whole picture (letterboxed) and filling the box (cropped). **Show
feed name** draws the feed's name over the picture. **When the feed is
offline** picks what shows in its place: a message, your Branding logo, or
nothing at all.

A feed with a [720p address](../integrations/video-feeds.md#a-720p-address) plays
that smaller stream on a tile drawn 720 pixels tall or less, and on a screen that
drops too many frames, unless the screen's **Video quality** says otherwise.

A YouTube or Resi feed plays in the platform's own player. A feed pointed at
another WebRTC or HLS address plays over HLS when the address ends in `.m3u8`,
or over WebRTC otherwise, and a [Resi
stream](../integrations/video-feeds.md#resi-stream) over HLS. Stage Utility cannot see whether
the picture of any of these is arriving, so a failed attempt retries the same method rather than
switching to the other, after a delay that starts at 1 second and doubles to
30, each wait shortened at random by up to half so that screens which dropped
together do not retry together; playback that holds for 10 seconds starts the
delay over. It never gives
up on such a feed.

**Listen.** On a Home card, the widget has a speaker button at the bottom right
of its picture, as the preview on the Video feeds page does. It is never drawn on
a wall, a kiosk, a console, the layout editor's preview or any other screen:
those stay silent. It is off whenever a page loads, because a browser only lets
sound start from a tap. Tapping it plays the feed's sound with its picture from
one session, so they stay together (see
[Listening to a feed's audio](../integrations/video-feeds.md#listening-to-a-feeds-audio));
tapping again, hiding the tab, scrolling the card away or leaving the page
stops it and returns the card to its picture-only session. One feed plays at a
time per page: tapping Listen on another card moves the sound there.

| Listen shows | When |
|---|---|
| Speaker, uncaptioned | The feed has audio and nobody is listening to it |
| "Starting audio…" | A tap, until the sound arrives |
| "Listening", a level meter and a volume slider | The sound is playing. The volume is kept per browser |
| "Waiting for the source" | Listening was asked for and the feed is not sending yet |
| "Audio stopped, retrying" | The listening session dropped; the picture shows Connecting meanwhile |
| "Audio could not start: *reason*" | The listening session dropped three times in a row (a refused or dropped connection, no picture within 5 seconds of connecting, ICE failing before it connected, or the video element erroring; a session that plays for 10 seconds starts the count over), or the relay refused it outright (400, 406, 415 or 422), which gives up at once. The page gives the sound up and plays the picture alone; the next tap tries again. The caption goes when another control takes the sound or the feed's listen path changes |
| "The browser would not play sound: *reason*" | The browser refused to start the element with sound after the tap |
| "This feed has no audio" | The feed's source has no audio track. The button is disabled |
| "Audio is not known until the feed has been seen" | The relay has not seen the feed yet. The button is disabled |
| "Audio isn't available on this server: *reason*" | The conversion cannot run (no usable ffmpeg, say). The button is disabled |
| "Audio needs WebRTC, and this feed is playing over HLS" | The picture is over HLS (B-frames, or WebRTC failed here), which carries no sound |
| "Audio needs WebRTC, which this browser cannot play for this feed" | This browser has no player for the feed at all |

A feed with no audio report (a YouTube, Resi or external-address feed) has no
Listen button.

| State | Shown as |
|---|---|
| No feed chosen | "Choose a feed" |
| Connecting | A pulsing dot and "Connecting to \<feed name\>" |
| Waiting | "Waiting for the source" and "Nothing is sending to this feed yet" — a push feed nothing has sent to yet, with the relay running |
| Video off | "Video is off" and "Turn video on to play this feed" — a pull or push feed while video is switched off |
| Waiting for the relay | "Waiting for the video relay" and "It is starting up" — a pull or push feed while the relay is starting, downloading, or failing and retrying |
| Live | The picture |
| Live, over HLS | The picture, with a badge counting how many seconds behind live it is |
| Offline | Your **When the feed is offline** setting |
| Off air, or no stream | Your **When the feed is offline** setting, whose message says why: a [Resi stream](../integrations/video-feeds.md#resi-stream) feed whose device is running nothing that can be played |
| Can't play here | "This screen can't play video" and "\<feed name\> plays on the other screens" |

A picture that stops moving is not left frozen on its last frame. Once a
playing widget has gone 5 seconds without a new frame (15 over HLS, whose
segments can pause that long and catch up), it closes the session, shows
**Offline**, and reconnects on the same delay as any other drop, whatever the
connection itself reports: a source that stops sending, or a decoder that
wedges, can leave a WebRTC connection reading "connected" for as long as it
lasts. A browser that does not count decoded frames at all is watched by its
playback position instead; one whose count never moves for a feed is not
watched this way. After WebRTC has shown a relay feed on a screen, a later
session that connects but shows no frame is taken to be a silent source and
retried over WebRTC rather than sent to HLS, up to 3 sessions in a row; a
fourth falls back to HLS as below.

A relay feed that falls back to HLS because WebRTC failed on this screen
tries WebRTC again every 2.5 to 5 minutes, beside the HLS picture rather than in its
place, and moves over only once WebRTC is carrying frames — the picture never
drops for the attempt.

An HLS picture keeps itself near live. A stall in the source or the network
resumes where it stopped, so the picture can fall behind. Slightly behind,
with enough buffered, it plays a little fast (at most 1.25×) until it is back.
More than 2 seconds past where it should sit, it jumps straight to live,
holding for a moment while the new position loads. A jump is logged, and
happens at most once every 10 seconds. iPhones before iOS 17.1 play HLS natively
and do neither.

A pull feed reading standby is connected to all the same: the relay dials a
pull feed's source only once something asks to watch it, so the widget's own
request is what brings it up.

**Offline** is what shows when a widget's feed has been deleted from the Video
feeds page while a layout still points at it, and while a feed that dropped
waits for its next attempt. **Can't play here** is this screen's browser
lacking WebRTC or HLS support for the feed's address, or this screen's own
**Use HLS** switch (its Screen settings, on Screens) turned off for a feed that
needs HLS to play at all.

## Settings reference

What the inspector's **Content** section offers for each widget, with the default
a new widget starts from. A widget with nothing to configure shows no Content
section at all. Any widget that carries a **Caption** (the line above its value)
lets you change it, and emptying it removes the caption. Where a widget follows a
ProPresenter machine and more than one is connected, a **ProPresenter** picker
chooses which; with one, it is not shown.

| Widget | Settings |
|---|---|
| **Text** | **Text** |
| **Clock** | **Format** 12h or 24h (follows the app setting until chosen), **Seconds**, **AM/PM** |
| **Date** | **Lines** Two or One (Two), **Weekday** Sunday, Sun or Off (Sunday), **Month** December, Dec or 12 (Dec), **Year** (off) |
| **Timer** | **Source** (Service, ProPresenter or Baptism). Service: **Show the next item** (on for a new Timer). ProPresenter: **Timer** (a name typed in, with the running timers suggested; empty follows the first running one). Baptism: **Shows** one of nine readouts and its **Label** (auto by default). All: **Caption**, one sub-line switch (**Show the sub-line**, **Show the timer's name** or **Show the label**, on), **Hide when idle** (off). Service and ProPresenter: **Amber near the end** (off; when on, **Warn at** 60 s by default, 0 to 3600 in steps of 5) and **Red on overrun** (on) |
| **Service pacing** | **Ahead color** and **Behind color** (green and red until changed, each with a Reset), **Projected end time** (off), **Show ahead/behind label** (off), **Show dash when idle** (on) |
| **Lyrics** | **Layout** (Above, Beside or Arranged; Above to start). **Group tag**: **Style** (Filled, Outline or Text), **Color** (ProPresenter's, or One, the app accent), **Text** (As named, Short or CAPS), **Width**, shown only when beside (Column, or Fit). **Lyrics**: **Size** (Fit, S, M or L; L to start. S, M and L are a share of the object's own height and come down when the words would not fit it; Fit is the largest size that does), **Weight** (Regular or Bold; Bold), **Align** (Left or Center; Left; not shown Beside, which is always left; Center also centers the Arranged strip), **No words** (Blank or Tag only; Tag only). **Underneath**: **Show what comes next** (on); while it is on, **Shows** the next slide or the next group (the next group), **Its lyrics** (off) and **Dimmed** (Less or More; Less). Switch it off and those three are not shown. **Song title** (off), the presentation's name in the corner. Its own Size, Weight and Align replace the Look section's type controls; the text color still applies |
| **Section chip** | **Which**: Current, Next, or Next section (skips arrangement breaks) |
| **Slide progress** | **Display**: fraction (`3 / 12`, the default), left, percent or bar; **Show 'slides' label** (off, not offered for the bar) |
| **Service order (legacy)** | **Scroll**: Follow live (the default) or Static, **Fit to height** (on), **Highlight live** (on), **Show length** (off), **Notes shown** (every note category, once a plan with notes is loaded) |
| **Embedded view** | **View** (any other view; a view cannot contain itself and nesting stops after three levels), **Show the view's header** (off), **Follow the live item** (on) |
| **Embedded screen** | **Screen**, **Show the screen's name** (on), **Show a status dot** (on, offered while the name shows) |
| **Plan file** | **Match** (a filename substring, `stage plot` by default), a picker of the files on the current plan, **PDF page** (1 to 99), **Trim white**, **Background** (keep, black or transparent) and **Crop %** for each edge (0 to 95) |
| **Mic slots** | **Board** (which [board](../slots.md) it shows, or *New board…*; boards are edited on the Mic slots page, which an **Edit in Mic slots** link opens on this one), **Display width** (this widget's active width in inches, for a board [aligned to chargers](../slots.md#aligning-to-chargers); blank leaves it unaligned) |
| **Wireless summary** | **Online count** (on), **Lowest battery** (on), **Time remaining** (off), **Show label** (off) and its **Label** (`Mics`) |
| **Mic channel** | **Channel** (Auto uses the first), **RF signal** (on), **Battery %** (on), **Time remaining** (off), **Frequency** (on), **Audio level** (off), **Show channel name** (on) |
| **Charger battery** | **Battery %** and **Charging** (on to start), **Cycles**, **Health**, **Temp** (off), and the **Bays** to list, each with an optional name |
| **SPL meter** | **Meter** (Auto uses the first), **Metric** (Auto uses the meter's default), **Show metric name** (off), **Peak hold** (off), **Color thresholds** (off; when on, **Amber ≥** 95 and **Red ≥** 100 dB, each 0 to 140) |
| **People counter** | **Count** (in room now, peak, lowest or average attendance today, peak in room or peak attendance or total entries this service, total entries for the day), **Zone** (only for *In room* and *Total entries (day)*; the building total by default), **Show label** (on) and **Label** |
| **People summary** | One switch per figure (in room, peak attendance, peak in room this service, peak attendance this service, entries this service, entries today, capacity, average, average service, versus average, lowest); In room, Peak att. and Entries (day) are on to start. **Layout**: Row or Stacked. **Show labels** (on) |
| **People graph** | **Count** (Attendance or In room), **Show value** (on) and **Label**, **Source** Live or Recorded (with **Service**, *Most recent* by default), **Plan-item markers** (on), **Hover tooltip** (on), **Kiosk live/recorded toggle** (off) |
| **Transcription** | **Mode**, **Lines**, **Channels shown**: see [Transcription](#transcription) |
| **Record status** | **Recorder** (any, OBS only or REAPER only), **Recording text**, **Idle text**, **Offline text** (blank uses `RECORDING`, `STANDBY` and `NO RECORDER`), **Fill red while recording** (on), **Hide when idle** (off) |
| **OBS status** | **Show** (Recording, Streaming or Virtual camera), **Active text**, **Idle text**, **Offline text**, **Fill red when active** (on), **Show timecode** (off; recording only), **Hide when idle** (off) |
| **REAPER status** | **Recording text**, **Idle text**, **Offline text**, **Fill red when recording** (on), **Show position** (off), **Hide when idle** (off) |
| **Streaming status** | **Source** (Any, Resi, YouTube or OBS), for Resi **Device** (Any) and **Appearance** (Status or Compact metrics), **Fill green when live** (on), **Show elapsed** (on), **Hide when idle** (off) |
| **Integration status** | **Integration** (First available, or one), **Show label** (on) and **Label** |
| **Live scores** | **Game** (any followed team, or one), **Show sport detail** (on) |
| **ProVideoPlayer layers**, **ProVideoPlayer now** | See [ProVideoPlayer](#provideoplayer) |
| **OSC button** | **Target**, **Label**, **Address**, **Arguments** (int, float, string, true or false, in order), **Feedback** (off; when on, **Watch address**, **Active when =** and **Active color**) |
| **RossTalk button** | **Target**, **Command** and its parameters, **Label** |
| **Button** | **Label** (blank draws the name of what it presses), **Presses** (Companion, App action or A command, each with its own picker), **Show device** (on, for a pair). See [Control](#control) |
| **Messages** | **Groups**: see [Control](#control) |
| **Checklist**, **Notes** | Nothing beyond the look; their content is typed into the widget |
| **Shape** | **Shape**: Rect or Ellipse |
| **Logo** | **Empty logo** (off): the empty-slot image from Branding instead of the logo |
| **Image** | A file, or a URL |
| **Video** | **Feed**, **Fit**, **Show feed name**, **When the feed is offline**: see [Video](#video) |

On Home, the settings a tile supports (a clock's seconds, how a date reads, a status tile's hide
and fill switches, a scores tile's game and the like) are also on its
right-click menu; see [Home tiles and wall widgets](#home-tiles-and-wall-widgets).
Home's own cards (Needs attention, Readiness, Next service, Screens online and the rest) carry no
settings: only a size, when they show, and remove.
---

## Home tiles and wall widgets

A few widgets exist as a Home tile and as a wall widget — **Streaming** and
**Streaming status**, for instance. They are not duplicates: one is Home's tile
and one is the wall's, and each is drawn the way its surface wants. Each palette
offers only the one that belongs to it.

- **On Home** they are three-line cards in a grid of equal tiles, with a
  connection line at the bottom ("YouTube not connected") and values sized as
  though every tile had a caption and a sub-line — which is what makes a grid read
  as a grid.
- **Anywhere else** the same widget wears the wall composition: one large word,
  the number underneath, filled with color while active.

Putting a Home tile on a wall gets you the wall version automatically. You do not
have to pick the right one.
