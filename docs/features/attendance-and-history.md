# Attendance and service history

Every service is recorded automatically — attendance, sound levels and item
timing — and browsable afterwards under **History** in the sidebar.

## What gets recorded

Three recorders run while a service is live, keyed to the plan and the specific
service time so a 9am and an 11am stay separate. They finalise at the plan's
service-end marker and are reconciled on startup, so a restart mid-service does
not lose the record. A record a crash left open is closed at boot the way the
recorders close one, every item with an end and each rundown item with its
length, at the last moment the records show the service running: the last
in-service attendance sample, or the last time a recorder saw it live, which each
saves at least once a minute and on a normal stop. An item nothing saw past its
own start keeps no length.

If the service is still live, the next tick reopens the record. When the item that
was on air still is, it carries on as if nothing had happened. When Planning Center
has moved on, that item ends at the time Planning Center says the next one started.
If there is no such time to believe, the plan has other items between the two, or
nothing was live when the server came back, it ends at the last moment the server
saw it live, and the log says that end is an estimate. Items that came and went while the server was down are not recorded: the
log names the ones the plan has between the two. **Edit times** can correct either.

```
[service-recorder] service-timeline-recorder: "Songs" went off air while this server was not recording, so it ended at 2026-11-08T15:16:00.000Z, when Planning Center says "Message" went live
[service-recorder] service-timeline-recorder: "Songs" went off air while this server was not recording, so it ended at 2026-11-08T15:15:00.000Z, an ESTIMATE: the last moment this server saw it live; planned between the two, and not recorded if they ran: "Message"
```

Versions before 1.29.0 closed those records differently: an SPL record's item on
air was left running and the rundown's had no length, so the Actual total left it
out. The first start of a version with the repair puts such records right once, by
the same rule, on the one item that was on air when the record was closed (after a
step back, an earlier one): an open item gets the end above, a rundown item gets
its length when attendance counted people past its start, and the record's end
moves to match (never earlier, so an end set in Edit times stays). A rundown
nothing measured is left as it is, and so is a record holding more than one such
item, or an item with no length that was not on air at the end. While an
attendance record cannot be read, nothing is repaired and it waits for the next
start. Records that arrive later get the same repair: an archive import repairs
the services it brings in, and Rebuild from raw keeps an unknown length unknown
and then repairs it. Each record it changes is copied first, as it was, to a
`.before-repair` file beside it in `spl-history/` or `service-timeline/`, and each
record with the gap it changes or leaves is named on a `[reconcile]` line. Open
records are not touched.

While Planning Center reports a service live, **nothing time-based can stop it
being recorded** — no clock, calendar or time zone. A recording ends only when the
plan leaves item mode or reaches its service-end marker. Wall-clock checks apply
only to *starting* a record: a plan more than 12 hours from now is treated as
rehearsal and is not recorded, so stepping through next Sunday's plan during the
week creates nothing.

| | |
|---|---|
| **Attendance** | building occupancy, sampled every 30s |
| **SPL** | max and Leq per plan item, per metric |
| **Timeline** | when each item actually started and ended, against the plan |

An item's start in the timeline is the live-start time Planning Center sends, kept as
Planning Center spells it. One that cannot be read as a time is not stored: the item
is stamped with the moment it went live here instead, so its length can be measured,
and `[service-timeline]` says so once per record. The recording carries on.

Baptism sessions are stamped with the service that was open when they started, so
they land on the right occurrence.

### Back-to-back services on one plan

Two service times on the same plan are two records. Planning Center reports which
occurrence is current, and that id is part of the record's key, so the 9am and the
11am never share a record even though they share a rundown.

The occurrence Planning Center reports can also change *during* a service: a
service running past its planned end rolls on to the next occurrence, and so does
a momentary Planning Center cache miss. Neither may split a recording in progress.
So the change is judged by the new occurrence's own start time — the open record is
held only while that occurrence is still more than ten minutes away, and closed and
replaced once it has started or is about to. Where no start time is available the
decision falls back to the gap since the last live item of the running service,
the same for all three recorders: under ten minutes holds, longer splits. Time
parked on an item past SERVICE END does not count as the service running. A
record that has already closed is held only for a plan item coming back; the
next service's arrival ramp opens that service's own record.

Once Planning Center has left a service and nothing has run for ten minutes, a
plan item put live after that (a walk-in loop or a slide check half an hour
before the next service) belongs to the next service and opens its record, even
though that service is still more than ten minutes away. The finished service is
reopened only within those ten minutes, or by the item it stopped on coming back
on the same airing. Ticks that stop altogether, as in a Planning Center outage,
are not taken for the service ending. Attendance follows the same rule with no
item at all: after Planning Center leaves a service inside the next one's arrival
window, the finished record is held for ten minutes in case the service comes
back, then closed at the moment Planning Center left it, and the arrivals go to
the next service's record, including those counted while it was held. If Planning Center then comes back on the item it
stopped on while the next service is still more than ten minutes away,
attendance goes back to the finished service's record, with the counts taken
meanwhile, as the other two do. Counts are never moved out of a record joined
without aligning, by an archive import or a History **Merge** (see
[Export and import](../data-archive.md#export-and-import)): it can hold another
machine's counts too, which its start count does not describe, so they stay in
it, and an `[attendance-recorder]` line names both records. The next service,
if it resumes that record, counts from its start count, so it includes the
arrivals taken while the stopped service ran again. Counts moved into such a
record are counted from its start count, like the readings recorded into it
afterwards.

Each decision is logged once, whichever way it goes, and a hold that later
ends in a split logs the split too:

```
[service-recorder] service-timeline-recorder: service time 1001 → 1002, holding the open record (next occurrence starts in 25 min)
[service-recorder] service-timeline-recorder: service time 1001 → 1002 starts in 10 min, closing 100:200:1001 and opening a new record
[service-recorder] attendance-recorder: service time 1001 → 1002 began at 11:00:00, closing 100:200:1001 and opening a new record
[service-recorder] spl-recorder: "Walk-in loop" went live after the service in 100:200:1001 stopped, 40 min before service time 1002 — the next service's, closing 100:200:1001 and opening a new record
[service-recorder] attendance-recorder: the service in 100:200:1001 stopped 10 min ago, and service time 1002 starts in 40 min — its arrivals are the next service's, closing 100:200:1001 and opening a new record
```

Going back takes only the counts from the moment Planning Center left the
service. A next-service record that already held arrival counts of its own
before the split keeps them, and says so:

```
[attendance-recorder] 2 arrival count(s) 100:200:1002 held from before 100:200:1001 was stopped stay there: they are its own
```

A next-service record the split resumed is left closed where it was before
the split, with the day's total of its own last reading: the lull is the
stopped service's, so the end and total the lull's readings gave it go too. A
record that keeps the lull's counts, because it was joined without aligning,
keeps their end and total with them.

If Planning Center rolls on to a later service time while the next service's
record holds the lull, attendance splits again, onto that later service's
record. The airing that comes back is still the stopped service's, so going back
returns to the stopped service with the other two recorders, taking the counts
from the record it leaves. The counts the first ramp record took stay in it,
and the second split says so:

```
[service-recorder] attendance-recorder: 100:200:1002 split off while 100:200:1001 could still come back; if it does, the counts 100:200:1002 took stay in it
```

The clock is not the only thing that can end a hold. While held, the item the
open record OPENED with — its very first entry — going live again means the
next service has begun, whatever the ten-minute rule still says: an overrunning
service does not restart its own first item, but the next one always starts
with one. The hold closes right then, on that tick, rather than waiting out the
clock. A reprise of any OTHER item — a song, a step back — is not evidence of a
next service and keeps holding:

```
[service-recorder] service-timeline-recorder: "Doors" went live again during the hold — the next service has begun, closing 100:200:1001 and opening a new record
```

SPL and attendance keep no ordered list of items to read the opening one back
from, so the decision is made once, in the machinery all three recorders
share, and the item id travels on the record itself — surviving a restart mid-
hold the same way the rest of the record does.

The "opening item" is never one already on air before the record itself opened —
a rehearsal leftover still live in Planning Center, or this same service's own
overrun closing item, carried into the record the ten-minute rule just split to.
Either would otherwise be adopted as the opener and then split the hold at its
own later, genuine run. The next item to go live becomes the opener instead; if
none does before the hold ends, it falls back to the ten-minute rule alone.

Inside a record, a plan item that goes live again more than ten minutes after its
last run ended is recorded as a second entry rather than reopening the first, so a
re-run never rewrites what already happened. Both the timeline and the SPL
recorder do this, and each says so:

```
[service-timeline] "Doors" went live again 71 min after its last run ended — recording it as a new entry
[spl-recorder] "Doors" went live again 71 min after its last run ended — recording it as a new entry
```

So a re-run is its own row in the per-item SPL table, with its own max and Leq —
a reprise is not averaged into the earlier performance, and neither is a second
service's item where an occurrence split was missed. A rebuild from the raw
archive splits the same way, on the same ten-minute gap between one item's
samples, so a mid-service restart cannot merge two runs back together.

Stepping back to an item within that window still reopens it, which is what an
operator jumping to the previous song expects.

## Reading it back

The History page opens on **All services**: a Trends card, then a calendar beside
the day's services, or above them when the page is too narrow for both. Open a
service for its own page, described after it.

![The History page: the Trends chart, a month calendar and the recorded services](../images/history-overview.png)

### All services

**Trends** leads the page. One tile per service type, showing a sparkline of the
last eight **days** that type recorded, the figure for the latest of those days,
and how that figure compares against the days before it **within the selected
range** — the same 8 / 16 / 52 weeks or All that bounds the chart below, named
in the card's subtitle.

![The Trends card: attendance per service type over 16 weeks, with series milestones](../images/history-trends.png)

The unit is a **day**, never a recording. A church running a 9, an 11 and a 6
records three figures every Sunday and the tile shows one. The tile's first line
is the service type and the date of that day, so a type that has not recorded for
three weeks does not read as this week; the second says what the figure is,
*latest day total* or, under the sound measure, *latest day peak* and the metric
(*latest day peak LAeq 2*):

| | |
|---|---|
| **Attendance** | the day's services **added up**. The question a trend asks is "how many came", and the three services are three congregations |
| **Sound** | the day's **loudest single recording**. Decibels are logarithmic, so adding two services' peaks is not louder, it is meaningless |

#### What the tile means across a Sunday

The same tile means three different things through a morning, and the label
beside the figure always says which.

| | The figure | Compared against | Label reads |
|---|---|---|---|
| **More services still to come** | every service **started**, the finished ones plus the room right now | every prior day's **first N**, counting only days that ran N or more | *20 prior services* |
| **The last service is running** | the same — every service started | prior completed days' **full totals** | *30 prior services* |
| **The day is over** | the day's full total | prior completed days' **full totals** | *30 prior services* |

**N is services started, not services finished.** A service on air counts from
its first reading, wherever it sits in the day, so the figure climbs through the
morning rather than holding flat and stepping each time a service ends. Nothing
moves at the moment a service *ends*, either: the value simply stops changing.

The first two rows read as a deficit that closes as the room fills — a "how are
we tracking" number, and red for much of the hour on purpose. The last two share
a basis, so **the number does not jump when the last service ends**; only the
dashed line and its hollow node go away.

The first row is first-N because a full-day basis there shows a gap that
**cannot** close: the services that would close it have not run at all, so every
Sunday would read as the church halving until the evening service ended.
First-N closes honestly instead — today's part-filled service N climbs toward
the average of prior days' *complete* first N and lands near it. A prior day
only feeds that average if it ran at least N services: a Sunday that only ever
held two has no third to offer, and averaging its two in would drag the figure
down for a reason that is nothing to do with attendance.

A finished day is compared **whole against whole**, whatever each day ran. A
completed two-service summer Sunday is a two-service Sunday, not a partial three,
and comparing first-twos would hide exactly the seasonal change you are looking
for.

A morning falls back to the last day that had a figure only when it has none of
its own — a counter that has not reported yet, rather than a service that has
not finished. The date beside the figure says which day is being shown.

#### How a day is judged finished

In this order:

1. Something of that type is **still recording** — not finished.
2. The date is **not today** in the app's time zone — finished. The setting
   under Advanced → General, falling back to the **server's** clock when it is left on
   "follow server clock" — never the zone of the browser you happen to be
   looking from. Most Linux images run UTC, where the calendar date rolls at
   7pm in Chicago, and a laptop in Chicago reading a UTC server would otherwise
   end Sunday five hours before the server did.
3. It is today, and **no service time Planning Center lists for today has yet to
   start** — finished.

Where Planning Center has nothing to say — the integration is off, or no plan is
selected — the list is empty, so today is judged finished the moment its last
recording ends, and a running service is treated as the day's last. With three
services and no Planning Center that means the morning's first service is counted
live against whole days, which reads as a deficit until the day catches up.

Rehearsal times are not service times and never hold a day open.

#### The change figure

It is a **percentage** of the basis it is compared against — *+13% vs 12 prior
services*. Signed, green when it rises, red when it falls. Whole points for
attendance; tenths of a point for sound, where a real swing across a service is
usually a few percent or less and a whole point would round it away.

It is taken from the two figures the tile itself prints, both rounded to the
precision they show — whole people, tenths of a decibel — before the percentage
is taken, so it can never disagree with the numbers above it.

**The basis is counted in services, not days.** A first-N comparison and a
whole-day comparison can rest on the exact same prior days and still be worth a
different number: ten prior days is 20 services under a first-two basis, and
however many those ten days actually ran under a whole-day one. Counting
services carries that distinction on its own, with no separate word for which
basis produced it. The count is always the real one — taken only from services
that fed the average, never the day count times N — so a prior day a first-N
basis excludes for running too few services contributes nothing to it either.

**The range control governs it.** 8, 16 or 52 weeks, or All — the same buttons
that bound the chart, so a tile is compared against exactly the completed days
drawn underneath it. Below **three** qualifying days it reads *no prior window
yet* instead: one or two readings are not an average, and a change off them is
noise wearing a direction.

The tiles are ordered by the figure each one shows — the latest day, highest
first — so the order you read is the order of the numbers in it. The first type
seen in that order takes the first color in the palette, once, and the
assignment is then frozen.

The switch at the top right chooses what is plotted:

| | |
|---|---|
| **Attendance** | peak people in the room, the default |
| **Sound** | the loudest reading on one Smaart metric, which you choose (below) |

Everything below follows the switch: the tiles read decibels, the axis becomes a
dB band framed on the levels rather than anchored at 0, and a day is the loudest
recording on it rather than the sum. A service type that recorded attendance and
no sound keeps its tile and says so (*no LAeq 2 reading*) rather than
disappearing when you switch. The Attendance / Sound choice is remembered per
browser.

Under **Sound**, on `/history/manage`, a **metric** select appears between the switch and the range. It
lists every metric the loaded recordings carry, in one stable order (*LAeq 2*
before *LAeq 10*). A name the server would refuse as a choice is left out (see
`POST /api/history/trends-prefs` in the [API reference](../reference/api.md)). The
choice is an **organisation** setting, not a browser one: it is saved on the
server, shared by every browser, carried in a configuration backup, and a change
in one browser reaches the others without a reload. Until somebody chooses, the
card plots *LAeq 2* if any recording carries it, else *LAeq 1*, else the first
metric offered; choosing *LAeq 2* is choosing that default. Once a choice is
made it stays until somebody picks another: there is no option to go back to
"nobody has chosen", and a saved metric that the recordings stop carrying is
kept, not swapped for a neighbour. It still shows in the select, marked *not
found*.

The subtitle (*Peak LAeq 2 per service type*), each tile's second line, and the
chart's accessible label all name the metric. A recording that lacks the chosen
metric adds no point for it, rather than another metric's figure; a service type
none of whose recordings carry it keeps its tile and its legend entry, noted *no
LCeq 2 reading*. The shared read-only `/history` link plots the organisation's
choice and shows no select. The Sound card, the service header's peak figure
and the All services rows plot this metric by default too; a browser can
override it for itself (see Customize under the chart).

A recording with no figure under the current measure is skipped rather than
counted as zero, so a Sunday where two of three services had a counter running
is the total of those two.

Under the tiles, one chart of every service type across the chosen range — 8, 16
or 52 weeks, or **All**, defaulting to 16 and remembered per browser. The same
control governs what a tile's change is measured against. At long ranges the axis
steps in quarters and then half-years rather than crowding, and its labels carry
the year once the span crosses one. The **line** runs through the same daily
figures, one node per recorded day, and every line is the same
weight: they are peers, not a measurement and its references. The tile's headline
and the last node on its line are the same number. A recording with nothing under
the current measure is not plotted at all, because a service nobody counted is
not a service of nobody, and one with no meter running is not a silent one.

The segment running into a day that has **not finished** is drawn dashed, with a
hollow node on its end, and it **builds as the day does**. A solid line into a
Sunday with one of three services done plunges from three thousand to one,
drawing a collapse that the tile beside it spends its whole label denying;
dashed, the same node reads "not done yet".

Each reading **eases** into place over about half a second rather than jumping,
and the dashed segment grows with the node instead of arriving ahead of it, so
an hour of a service filling reads as a room filling rather than as a dozen
twitches. Under `prefers-reduced-motion` the reading lands immediately, the node
stops pulsing, and the dash stays: the dash is the information, the motion is
decoration.

Each service type keeps **one color**, everywhere: its tile, its sparkline, its
change figure, its line, its legend swatch and its milestones. The color is
assigned per service type the first time it is seen and then persisted, so it
does not follow the sort order — it does not change when you switch measure or
range, when a quiet type has a loud week, or when a type misses a week.

**Point at the chart** and the card's subtitle becomes the readout: the nearest
**recorded** day to the pointer, then each drawn service type's figure at its own
nearest day, in that type's own color. The crosshair snaps to the same day, so
the line, the date and the figures are one statement — a date on screen is never
one nothing was recorded on. Moving off puts the sentence back. It replaces a
line that is already there rather than being drawn over the plot, so nothing
covers the lines and the card does not change height.

**Right-click** a tile, a legend entry or the plot (or tap and hold it on a touch
screen) for a menu: *Hide <type>*, a
tick per service type, and *Show all*. A hidden type leaves the tiles, the chart
and the readout together; its legend entry stays, dimmed, and clicking it brings
the type back. The choice is remembered per browser.

The sound measure reads each recording's peak on the chosen metric from the **SPL summary**, which
this page already loads — not from the per-item records. Recordings made before
per-metric stats existed are included: the summary reports them under the metric
name the record itself carries. The chart plots one
point per recording across up to 52 weeks, and reading a full record for each
would be hundreds of files to answer one number apiece.

**Milestones** are marked under that chart: a small triangle, a dashed guide up
the plot, and the label where there is room for the whole of it. Where two marks
are close enough that their labels would touch, the **later** one keeps its
words and the earlier shows only its triangle — a truncated stub beside a full
label reads as one broken label and names neither mark. Hovering or tabbing to
any mark shows its label whatever it did at rest, so nothing is lost. They come
from two places, and draw alike:

- **Your own list**, in Settings → Advanced → Data → History milestones. A date,
  a label, and optionally one service type. "Moved to two services", "new
  building" — the reason a step in the line is there.
- **Series changes**, derived: wherever a plan's series title differs from the
  previous recording of the same type. The first series a type ever records is
  not a change, and a plan with no series title is stepped over rather than
  counted as leaving and rejoining one.

A milestone scoped to **one service type** draws only while that type's line is
on, in that line's color. One that applies to everything stays neutral — a
color would claim a series it has not got. Hiding a service type takes its
milestones with it. The legend names the triangles — *▲ milestone · hover for
the label* — so the marks under the axis are not an unexplained row.

Each mark is focusable as well as hoverable, and carries its full label as its
accessible name: the triangle is a few pixels of glyph holding the only copy of
a sentence.

Milestones never appear on a single service's chart. They are statements about
the history, and one drawn across a Sunday morning would read as something that
happened during that service.

A milestone is refused, with the reason, when its date is not a real calendar
day, when its label is blank or longer than 60 characters, or when it names a
service type nothing has ever recorded — each of those would store a row you can
see in Settings and a mark that never appears. One that reached the file another
way — a hand edit, a restored backup — is skipped rather than drawn at a date
nothing happened on, is **left in the file** rather than deleted by the next
save, and the server names it on a `[history]` line.

If the milestone list cannot be read at all, the card says *milestones
unavailable* and the reason is logged. The derived series-change marks still
draw.

The Settings list says the same rather than *No milestones yet*, and a save
shows the list the server answers with. When the service type names cannot be
read, it says so and offers only *Every service type*. Both are logged on
`[history]`.

The **calendar** shades a day **green** by how many services were recorded on it,
in four steps, with everything at four or more on the darkest. There is no dot
and no count in the cell: the day number sits alone and the shade carries the
rest, with the count on the cell's tooltip and its accessible name. Today is
outlined in the accent and the selected day carries a heavier accent ring;
neither fills the cell, so the shade still shows underneath — and neither shares
a color with the shade, so the accent means "the day you are looking at" and
nothing else. One sentence under the grid says what the shade is, in place of a
row of tinted swatches repeating the grid above it.

The **list** beside it is the **whole month the calendar is showing**, grouped by
day, newest first — paging the calendar pages the list. Clicking a day scrolls
to that day's group and rings it; it does not hide the rest of the month.

A column header is drawn once, under the first day's label, then a row per
service: the start time with the service type under it, the plan title with its
series and item count under that, and four figures. Each figure's caption sits
under its value. When the list is too narrow for the columns, each row wraps
instead: the start time, the plan title and the arrow on one line, the four
figures on the next, and no column header, since each caption names its figure.
While a recording is still open the row says so twice: the same green
**recording** pill the service's own page carries, after the plan title, and the
pill's dot on its own beside the start time. The dot is the one that survives a
long plan title — the Service column is the only one that can shrink, and the
pill goes with the plan title when it does.

A service a baptism session links to carries a small droplet beside the plan
title, with the count itself next to it — *2* beside the droplet, never a bare
icon — and an accessible name spelling out *2 baptized*. The subtitle under the
title never repeats the count in words: the badge is what survives when the
Service column has no room left, so the series title and item count keep
theirs instead. A service with no linked session carries neither.

A failed read of the baptism sessions is not a baptism-free month: rather than
guessing per row, the list shows *Baptism counts could not be loaded* once,
above the day groups, and the reason is on a `[history]` line on the server
log.

| | |
|---|---|
| In room | the most people in the room at once, captioned *peak in room*. Named for the figure rather than for the reduction, because the app also tracks the cumulative door count and "peak" alone names either |
| Ran | what the service ran; **Running**, counting up, while it is still recording |
| vs plan | its difference against the planned total — a dash while recording, where most of a plan not yet run reads as a service running short |
| Peak dB | the loudest reading on the plotted Smaart metric, captioned with the metric it read |

A figure a row has nothing for is a dash in its own column, never a closed gap:
the header is drawn once per group, and a row that slid its columns left would
misname every figure to the right of the missing one.

They are the service page's own figures, picked out of the same derivation, so a
row and the page it opens cannot quote different numbers for one recording. A
service whose attendance recorder opened before its first plan item went live —
the arrival ramp — is a simpler row saying how many are in the room so far.

Where there is no level, the row says **why** under the dash — *no sound
recorded*, *no metrics recorded*, or *sound unavailable* when the record
could not be read at all. The last one is its own case on purpose: a server that
was down is not a meter that was off, and the reason is logged on a `[history]`
line naming the service.

When any of these cannot be loaded at all, the page says so — "the recorded
history could not be read", or *sound unavailable* on the Trends card — rather
than showing the copy for a history that is genuinely empty. The reason is on a
`[history]` line on the server log, one per thing that failed.

A service's own page does the same card by card. An attendance, sound or
baptism record that cannot be read says so on its card, and the header's level
reads *sound unavailable*, never *no sound recorded*. The Baptisms card appears
for a failed read even on a service without baptisms, because the page cannot
tell the two apart. A read that has not answered yet is the same case: the card
shows the chart's shape while it loads and the level reads *loading*, never
*no attendance recorded* or *no sound recorded* before anything has been read.
A record that reads but holds an item that does not (an imported archive or a
hand-edited file can carry one) opens with the items that do, and its Rundown or
Sound card says how many could not be read and that they are kept in the file.
No total, average or export counts them. The log names each such record once, on a
`[service-timeline]` or `[spl-history]` line.
A service the list does not hold, whose record cannot be read, opens to a note
and a way back, not to nothing. Home's **Recent services** card, which stays hidden
until something is recorded, shows the same note instead of hiding.

**Export** is a button in the Recorded services header. It opens a date range —
blank for all dates — and a list of sheets, and downloads them as one `.xlsx`.
It reads only, so it is offered on the shared `/history` link too.

Figures belong to the service they were recorded in: average length, start
against schedule, per-item overrun, peak and level are on the service page's own
header row, not blended across a service type.

A row is a summary that opens the service page; Delete lives on that page's
header, not on the row. The shared `/history` link shows the same figures.

A record removed anywhere leaves every open History page and Home card at
once, without a reload: a Delete or a **Merge** on another screen, or a
next-service arrival record emptied when a service went back (see
[Back-to-back services on one plan](#back-to-back-services-on-one-plan)). A
service open on that record goes back to the list.

A service opens the moment its row is clicked. The header, the rundown and, for
the visible month, the sound come from the records the list already read, and
the page's own reads replace them as they land; only the attendance chart waits
on a read of its own. A link that names a service opens to that service's shape
while the page loads, never to the list.

Opening a service writes its key to the URL as `?service=`, so the address bar
names exactly which occurrence is open — reload, bookmark or share it and the
same one opens again, rather than landing back on the whole month. This is the
one URL that opens a specific service, and the only way in from outside the
page itself: a baptism session's own **Past sessions** card, on the Baptisms
page, links each row with a known service through this same address, so
opening one from there lands here rather than on a copy of this page.

### The service page

A sticky header, then three cards: **Rundown**, **Attendance** and **Sound**.
The two charts are the same chart, described below the header.

![A recorded service: each item's actual time against the plan, and the baptism figures](../images/history-service.png)

The header stays put while the page scrolls, so what you are looking at is
always labelled and every action is always one reach away. It carries, top to
bottom:

- a crumb back to **All services**;
- the plan title, and one muted line of series, service type, date and start
  time. While the recording is still open, a green **recording** pill sits
  beside it;
- one action group — **Edit times**, **Copy report**, **Merge**, **Rebuild from
  raw**, **Delete**, with Delete set apart as the one that cannot be undone.
  **Merge** appears only when there is another recording on the same day to
  merge into, and **Reset pacing** only while the service is live. The shared
  `/history` link carries Copy report alone;
- six figures, read left to right:

  | | |
  |---|---|
  | Started | when the first counted item went live, and how early or late that was against the scheduled time |
  | Planned | the counted items' planned total, and the time the service would end on it |
  | Actual | what it ran, its difference against the plan, and when it ended |
  | Avg overrun | the mean per-item difference, and how many items of how many ran over |
  | Peak in room | the most people in the room at once, and how many came in during the service — the same two figures the Attendance card calls Peak and Entries, and the same words the All services row uses |
  | Peak *metric* | the loudest reading on the plotted Smaart metric, named after the metric it read (*FS Peak*, not *Peak FS Peak*) |

  Started, Planned and Actual count up live while a service is recording. A
  record with no attendance or no sound shows a dash, not a zero;
- a nav over the three cards. The entries are ordinary links, so they work with
  the keyboard and with middle-click, and the one you are looking at is
  highlighted as you scroll.

When the page is too narrow for the title beside the actions, the header stacks
them, and the six figures scroll sideways in their own row; the page itself never
scrolls sideways.

On a weekend a baptism session links to, a fourth **Baptisms** card appears
between Rundown and Attendance, and the nav gains an entry for it in the same
position. Neither shows on an ordinary Sunday.

The card carries: a stat strip of its own six figures — Baptized; Segment,
the linked session's own wall-clock span with the clock time it ran, start to
finish; Testimony and Baptism total, each with its own per-person average;
Longest, the person whose testimony and baptism together ran longest, and who
it was; and Vs plan, that same segment against the *planned* length of
whichever plan items it spans — the
same items the chart below clips its own plan lane to, so the two can never
name a different plan. A plan recorded with no lengths at all has nothing for
Vs plan to compare against, and it says so rather than reporting a false
overrun. These are not the Baptisms page's own six (Timed, Wall clock, Not
counted and the two averages) — this card is about one recorded segment of a
finished service, not a running session, and the two answer different
questions. Two or more sessions linked to one occurrence sum into these same
six figures rather than each getting their own row.

Below the strip: a read-only two-lane chart per linked session — the same
timer-over-plan chart the live Baptisms page draws, showing that session's own
testimonies and baptisms against the plan items running at the time; and,
under each chart, that session's own per-person splits (testimony, baptism
and total time per person). A session with nothing in the shared timing rows
for it — recorded before that raw layer existed, or matched to this service
only by its start time rather than by a service key of its own — shows its
splits with a plain line in place of the chart rather than one reading as an
empty session. An **Open in Baptisms →** link beside the card's title returns
to the live page; the shared `/history` link never shows it, since it opens
into the operator app.

Two or more sessions recorded in one occurrence — an operator finishing,
resetting and running the whole thing again, or two people baptized in
genuinely separate sessions the same weekend — each draw their own chart and
their own splits, never merged into one. A reset on its own never stores
anything; it is the Finish on each side of it that does.

### The service chart

One chart serves attendance and sound. Three parts, top to bottom.

**The stat strip** is the section's heading and its readout. At rest it shows the
figures you chose in Customize — attendance defaults to peak, lowest, average and
samples; sound to peak, the loudest item and the message's Leq. Point at the plot
and it becomes the time under the cursor with each line's value there. Point at an
item's block and it adds that item's number, title, what it ran and what it was
planned for. While the service is still recording it reads `LIVE` with the current
values, and a pointer anywhere on the chart wins over that — you asked about that
instant.

A chart whose caller takes the readout itself carries no strip at all: the Trends
chart hands its hover to the card's subtitle line, so nothing sits over the plot.
The attendance and sound charts keep theirs, because they have figures to show at
rest.

**The plot** draws one line per series with no fill behind the plot area. The
time axis is ticked every thirty minutes — every ten on a service under ninety —
on the clock's own half hours, so a service starting at 19:47 is ticked at 20:00
and 20:30. An axis that would carry more than forty ticks that way is ticked every
hour, then at midnight every whole number of days, labelled with the date.

Time before and after the service proper is hatched at 45°, with a hairline at
each boundary, so the arrival ramp and the emptying-room taper are visibly not
the service. Both charts take that window from the same place: the first plan
item that is not pre-service, and the attendance record's own end (or, with no
attendance end, the last plan item to finish). While the service is live it has
no end yet, so nothing after the live edge is hatched: while an in-service plan
item is running on the service's timeline, no attendance end is drawn. A moment
when Planning Center has no item live is drawn as an end until the next item
goes live, when the hatch clears.

A line breaks wherever more than three minutes of **sampling** is missing, since
that means the counter was unreachable rather than that the room emptied. A line
with no sampling behind it — a reference line, a per-item step — is never broken
that way; it has no gap to have.

Attendance plots people in the room, in green, with a dashed reference line at the
service average.

Sound plots the **recorded samples**: `spl.csv` holds a reading per second, and
the chart reads them bucketed (see
[`/api/spl/history/:key/series`](../reference/api.md)). The solid line is each
bucket's loudest reading, with its gradient; the dashed line is that bucket's
**Leq** — its equivalent continuous level, energy-averaged across the bucket
rather than an arithmetic mean of decibels. It is named `Leq` in the legend, in
the strip and in Customize for that reason. Its y axis is chosen to frame the levels, never anchored at 0 dB.
While a service is recording the series follows the recorder's own broadcast
rather than a timer of its own: a re-read the moment a new item goes live, and
otherwise at most one every ten seconds. Between items the line grows by about a
third of a pixel on a two-hour plot, which is not worth re-reading the archive
for on every open tab.

A service with **no raw rows** — recorded before the raw layer existed, or with
its archive pruned — falls back to one step per plan item, each item's Leq held
flat across the time it ran. A read that FAILS is not that: the chart says
"Sound samples unavailable" and draws nothing rather than presenting a per-item
step as the whole answer, and the server logs the reason on a `[spl-series]`
line.

Each item's **peak** is a small downward triangle in a row above the plot, in the
primary line's color, at the loudest point of the line inside that item. Only
the triangle shows at rest. Hover it, the column of line down to the peak point,
or the item's block in the lane: a dotted line runs from the triangle to the peak
point, a dot marks the point, and the strip says what the item peaked at and
when. Within about 10 px either side of that line the peak readout takes
precedence over the plot's moment-under-the-pointer readout. Each triangle is a
tab stop and shows the same readout on focus. The number is the item's recorded
maximum; the position is the loudest point on the drawn line, which can read a
fraction lower than the recorded figure where samples are bucketed. An item the
line has no point inside gets no triangle, and so does every item on the per-item
step, which has no loudest instant. The row exists only on the sound chart and
only while a triangle is drawn. It is named **Item peak** in the legend, and
switched, along with the triangle, line and row, under Chart in Customize.

**The item lane** is two rows under the axis: pre-service items outlined above,
in-service items filled below, each spanning the time it actually ran. A block is
labelled with the item's full title when it fits, otherwise with its rundown number
— the same number the table above uses — otherwise with nothing. A title is never
clipped or shortened, because a half-title names a different item. Below 600px the
lane keeps only the in-service row and labels become numbers.

Items that **overlap** — a reopened item, or a service whose occurrence split was
missed — stack onto their own lines rather than hiding under one another, up to
two extra. Hovering picks the topmost.

**Customize** is the sliders button at the section's right. It holds which series
to draw and which figures the strip shows at rest. For sound it also holds two
separate choices about Smaart metrics.

**Plot** chooses the one metric the Sound card plots: one radio per metric the
service recorded, the organisation's Trends metric tagged *Trends*. The card
title names it (*Sound · LAeq 2*); the chart's line and Leq line, the peak
triangles, the strip's figures, the service header's peak figure and the All
services rows all follow it. Until a browser picks one the plot follows the
Trends metric. Picking another radio overrides it in that browser only, and a
line under Plot says what Trends plots for everyone, with **Use the Trends
metric** to go back; picking the Trends radio does the same. A service that
lacks the chosen metric plots the Trends metric, else the first it recorded, and
says so in one line under the title. The browser's choice is kept for the next
service that has it.

**Table columns** chooses which metrics the per-item table shows, and nothing
else: unticking one never changes the chart, and the plotted metric can be one
the table does not show.

On a service with no raw samples the chart draws the one plotted metric as a
step, and its legend names it without toggling anything.

The legend under the plot is the same choice as a row of buttons: clicking one
turns that series off and on, and it stays in step with Customize because both
write the same preference. A series that is off is still listed, struck through —
a legend that dropped what was off could never turn it back on. When every line
with readings is off, the plot says so and where to turn one on, rather than
claiming nothing was recorded: *Every line is hidden*, or the name of the one
hidden line when the lines still on have nothing to draw (a Trends service type
with no reading for its metric).

Every one of these is remembered **per browser** — they are view preferences,
not recording settings: `attendance:visibleMetrics`, `spl:visibleFigures`,
`spl:visibleSeries`, `spl:visibleMetrics` (the table columns) and `spl:plotMetric`
(the plotted metric). A browser that has never chosen table columns shows
each recording's own default: its *SPL* and *LAeq* metrics, whichever it
carries, or its first two when it carries neither. Once it chooses, that choice
is its own. A plotted metric picked in one tab reaches the browser's other open tabs; a
browser that will not store it (private mode, a full quota) plots it anyway
until the page is closed, and says it could not remember the choice.

While a service is recording, the chart grows with it: new samples extend the line
in place, the newest stretch draws in, the live edge carries a pulsing dot, the
current item's block grows, and the time axis widens in ten-minute steps rather
than sliding on every sample. All of that motion is off when the machine asks for
reduced motion; the live edge itself stays, because it is information. A chart is
live only while its recorder is writing that record: a record still open that no
recorder is writing (one a crash left open, until a start closes it and saves the
close, or one an archive import brought in open) ends at its last sample, not now.

### Recent services on Home

Home's **Recent services** widget is a glance with a way into History: four
headline figures for the active service type (average attendance with its trend,
peak, average length and average start), an attendance trend chart when the tile
is tall enough to hold one, and **Open History**, which goes to the operator's
History in the sidebar rather than the shared read-only `/history` link, so the app's
sidebar stays on screen. It stays hidden until something has been recorded, and says
so rather than hiding when the history cannot be read.

The chart can carry a second line, the **service SPL** for each date, drawn behind
the attendance curve on its own dB scale. Right-click the widget — or tap and hold
it, or tap the **⋯** in its corner on a touch device — and tick **SPL trend line**.
While it is on the menu also offers a **Metric** list: the metrics your history
actually holds, defaulting to the LAeq with the longest averaging window the meter
reports (LAeq 10 over LAeq 2 over LAeq 1), because that is the steadiest number for
"how loud was the service".

Hovering a point with a mouse shows its reading in a tooltip; on a touch device,
tapping a point pins that same reading in place — no hover needed — until another
tap elsewhere on the page clears it.

Each SPL point is the service's equivalent continuous level, energy-averaged across
its plan items and weighted by how long each ran, so a 30-second welcome does not
count as much as a 25-minute sermon. Several services on one date combine the same
way. A date with no recording breaks the line rather than dropping it to zero — a
missing reading is not a quiet service. The line is off by default.

A service's window is editable if a capture went wrong (**Edit times**),
individual items can be excluded from the timers, and the service report is
copyable (**Copy report**).

The Start and End fields, and each item's own, read in the app's
[time zone](../ops/install-and-config.md#time-zone) (the server's clock when
none is set), whatever zone the browser is in. When the two differ the form's
hint names the zone; the rundown's read-only times stay in the browser's. Save
sends only the fields that changed, so saving an untouched form changes
nothing. A time is put on the day nearest the one it replaces, and the End on
the first such time after the Start, so a service that ran past midnight keeps
its end on the next day.

Moving the window trims what falls outside it: timeline and SPL items that
start after the new end, and attendance samples beyond the ramp and taper
either side. A timeline or SPL item still running at the new end is cut off
there; its recorded sound levels are kept as they were. Rebuild from raw can
bring the items back from the raw rows, but not the samples: it re-derives
attendance from these same stored samples, so a dropped sample is gone for
good. So a window that would delete anything is not applied straight away:
History names what would go and asks, and only **Trim** applies it. The server
log carries a `[history]` line for each trim, with what it dropped, and for
each edit refused.

The rundown itself is a table of every item as it ran: number, title, planned
length, actual, the difference, and the times it started and ended. A table too
narrow for all of them keeps the title, actual and difference. An item excluded
from the timers is marked **not counted** and dimmed; one whose times were
corrected is marked **edited**.

**Edit times** also makes each item's own Started and Ended editable. An item
that recorded wrong — a pre-roll that reads eleven minutes because the plan was
still being shuffled in Planning Center — is corrected to what it actually ran,
and the row's Actual, its delta, and the header's Actual and Avg overrun figures
all follow. A corrected row is marked **edited**, with the recorded times in its
tooltip and a **Reset** beside it that puts them back. Each item saves with
its own **Save**; the form's Save, Cancel, Merge, a second Edit times or
**All services** with an item's times typed but not saved asks before dropping
them.

The correction is an overlay, not a rewrite. The recorded stamps stay exactly as
the recorder wrote them, so Reset always has something to restore. Neighbouring
items do not move: shortening an item leaves a gap before the next one, visible
in the table, rather than inventing a time for an item nobody asked about. A
correction has to fall inside the recording's own window and end after it starts
— if the window itself is wrong, fix that first with the Start and End fields at
the top.

**Rebuild from raw**, in the header's action group, discards a recording's stored
summaries and derives them again from the rows in the
[data archive](../data-archive.md): item timings from the plan-item event rows,
sound levels from the SPL samples, attendance from the record's own samples, and
baptism sessions from `baptism.csv`. For a capture the recorder got wrong — the
raw rows are append-only and keep the evening as it happened. Item time
corrections survive it: they are an overlay over the rebuilt run, not a change
to it. Baptisms are the one exception to "rebuild replaces": the sessions it
reconstructs are merged into what is already stored rather than replacing it,
so a session the rows cannot reproduce is left alone rather than deleted, and
one already stored that the rows have nothing to say about is kept exactly as
it is — a rebuild never deletes or evicts a baptism session to make room for
another. See
[Baptisms are merged, never replaced](../data-archive.md#baptisms-are-merged-never-replaced)
for the full rule.

The result says what was **rebuilt** — a count per leg, baptisms as "N added"
and "M updated" when the merge actually wrote something — then, separately,
what was **left alone** and why: for the other three legs, a leg the raw
layer had nothing for; for baptisms, sessions the merge matched but found
newer in the store already, disagreeing with the rows, unreadable, or not in
the raw rows at all. A session the rows reproduced exactly needed nothing
said about it, so **unchanged** is the one category never named in this
sentence — it counts toward neither what was rebuilt nor what was left alone.
If the store was already at its cap when new sessions were found, a closing
clause says how many could not be added. A leg that failed to save says so by
name rather than being folded into either list.

Rebuilding here also clears a save-failure line on the **Baptisms** tab, and
the Timer card's own note beside it, for any session the merge just added or
updated — the same clearing a rebuild started from either of those two places
already does. See [Recovery](servicecue-and-baptisms.md#recovery) for what
that note shows and exactly when a line clears.

While a service is recording, **Reset pacing** (in the live service's detail
here, and beside the Previous/Next controls wherever the console offers them)
stops items before now from counting toward the Service pacing widget: items
that started before the reset are excluded, and the readout's baseline moves
forward to the reset instant. It touches only that one widget's math — the
recorded rundown itself is untouched, so nothing is deleted or re-windowed.
Available only while a service is live; the server refuses otherwise.

Two recordings of the same service — a run that overran its planned end and
rolled its tail into the next occurrence — can be merged back together, in either
direction. Attendance is stored per-service, so the two curves are re-expressed
against a common start before they are joined; the merged trend reads as one
continuous service rather than restarting at the seam. Each merged record ends
at the later of the two recordings' ends. The baptism sessions of the recording
merged away move with it, the one the Baptisms timer is still running included:
it finishes under the recording it was merged into, and a save-failure note for
it offers Rebuild from raw for that one. The log says so on a `[baptism]` line.

A merge is refused while either recording is live, or still open with no update
from Planning Center (see
[Editing a recording in History](../data-archive.md#editing-a-recording-in-history)).
After a restart History allows the merge, and a service still running in
Planning Center then records as a new recording under its own key. If Planning Center brings
either occurrence live while a merge is running, the recorders wait for it to
finish and pick the service up on their next tick: the one merged away starts
as a new recording rather than resuming the one just removed. Each recorder
says so on its own line (`... was changed in History while it was being
resumed; read again on the next tick`).

A recording with no start count (one older than start counts) holds the raw
daily counts. Merged with a recording that has one, whichever way round, the
other recording is converted to raw counts too, so the merged record has no
start count, its figures read as the day's running total, and every count
either recording held can still be read off it. A recording already joined
without aligning (by an archive import or an earlier merge) holds counts from
more than one start, so a merge with it joins the two as each stored them,
keeps the target's start count and stays marked; the other recording's counts
are then not exactly recoverable. **Recalculate**, **Edit times** and
**Rebuild from raw** re-derive the peak, lowest and last of a record with no
start count, or one joined without aligning, leave its samples and start count
as stored, and say so on a `[history]` line:

```
[history] 100:200:1001: Recalculate re-derived the attendance figures; samples not re-based: it has no baseline, so its samples are raw counts
```

A merge or an archive import that converts a recording to raw counts says so
once the record is saved:

```
[history-edit] merge 100:200:1001 -> 100:200:1002: attendance converted to raw counts to join a recording with no start count; its figures now read as the day's running total.
[archive] import into 100:200:1002: attendance converted to raw counts to join a recording with no start count; its figures now read as the day's running total.
```

After such a merge or import, and after **Recalculate** on a recording with no
start count, these read as the day's running total rather than the service's
own count:

- the History service header's "N entries"
- the detail card's **Entries**
- the **Entries** line of the History summary
- the export's **Peak attendance** column and its **Attendance polls** sheet

Trends, Home, the in-room figures and the chart's entries curve are unchanged.
A recording with no start count that goes live again keeps counting in raw
counts, so its earlier readings stay exact.

## Attendance metrics

**Attendance** is people in the room. **Entries** is the door count, which
double-counts anyone who steps out and back — the two are kept separate.

A service's Entries is what the recorder counted **while the service was
running**, so the arrival ramp before it and the emptying-room taper after it
are not in it. History, the pasted report and the dashboard people widgets all
read that one figure.

Available on dashboards and custom layouts: in-room now, peak, low, per-service,
day total, percent of capacity, and versus average. The layout objects are a
people counter, a people summary with individually toggleable metrics, and a
people graph that shows either a live rolling window or a recorded service. A
recorded service whose samples cannot be read shows *couldn't load the recorded
service*, not *no recorded data*, with the reason on a `[history]` line.

A gap of more than three minutes in the samples renders as a break in the curve
rather than a straight line, since missing samples mean the counter was
unreachable, not that the room emptied.

### Ramp and taper

Recording covers more than the service proper. Sampling starts during the arrival
ramp — the lead window before the service time, default 60 minutes — and continues
through a taper after the last item, also 60 minutes by default, so the curve shows
the room emptying. Both windows are set in Advanced → Schedule. The taper ends
with its window even while Planning Center stays on an item past the plan's
SERVICE END header; at 0, nothing is sampled after the reading taken as the
service closes.

Only the service proper feeds peak, low, average and last; the ramp and taper
would otherwise drag those figures toward an empty room — far enough that an
average over the whole recording can come out below the recorded low. A record
with no in-service samples at all, one still arriving or one that never went
live, has no average rather than the ramp's.

Where two services are close enough that one's taper overlaps the next one's
ramp, the ramp wins — the room is filling for the next service, not emptying
from the last.

Editing a service in History during its taper does not end it. The recorder lets
go of its copy while the edit runs, so it cannot save an older one over the
change, then takes the edited record back and keeps sampling into it until the
taper's end, as it stood when the edit began. An edit that moves the service's
end earlier shortens the taper to the new end plus the window; a later end does
not lengthen it. Window, Recalculate, Rebuild from raw and the item edits all do
this, and so does an edit that is refused or fails. A taper already over when the
edit finishes, or a recorder holding another recording by then, is not picked back
up. Deleting the service or merging it ends the taper. Each says so on an
`[attendance-recorder]` line, a delete or merge and a taper carried on with the
minutes left, a taper not picked back up with the reason. If the edit saved but
the record could not be read back, its reply carries a `taperNotResumed` note
saying the change was saved and that the people count is not sampled for the rest
of the window.

A service shows up in History as soon as its attendance recording begins — up to
60 minutes before the scheduled start by default (the arrival-ramp window above)
— marked "arriving" with a running count of people in the room, and carrying the
same green **recording** pill a live service's page does. It shows the
Attendance and Sound cards and nothing else: there is no rundown, no KPI row and
no report until the first plan item goes live in Planning Center and the
timeline record opens, at which point the page becomes the full service page
without being reopened.

## Sound levels

Levels are energy-averaged (Leq), not arithmetically. Decibels are logarithmic, so
a plain mean understates a dynamic item by 8–15 dB.

Songs are identified from Planning Center's item type and prefixed `SONG: ` in
exports, so a filter isolates them.

## Excel export

**History → Export** writes one sheet per data set, each a real Excel table with
frozen headings and filter arrows. The filename covers the range you picked, not
the day you exported.

| Sheet | Shape |
|---|---|
| `Services` | one row per service: timing, items and attendance figures, in the order the services started |
| `PCO items` | one row per plan item: planned and actual length, in the order the services started, with a `Service time` column |
| `SPL` | one row per plan item, every metric side by side |
| `SPL data` | one row per item per metric — the shape a PivotTable wants |
| `Attendance` | per service |
| `Baptisms` | one row per person: testimony and baptism splits, whether they were baptized, the session's wall-clock length, and a link to that service's read-only History page |

Both SPL sheets are real tables, so *Insert → PivotTable* opens with the range
already filled in. A `Service time` column distinguishes a 9am from an 11am on the
same date; the `PCO items` sheet has one too, and it and `Services` list the day's
services in the order they started, each service's rows together.

The Baptisms sheet's `History` link is absolute — built from the host you exported
from — and always points at the read-only `/history` page, never
`/history/manage`, so a copy handed to someone outside Production never opens
into the operator app. It is blank on a session recorded before `serviceKey` was
captured.

A baptism session's `Date` — and the date range you picked — go by the linked
service's own date in the app time zone, not the session's raw UTC timestamp, so
a session recorded after 7pm still lands on the service's own day. A session with
no linked service falls back to its own start time, zoned the same way; one whose
start cannot be read has a blank `Date` and appears only in an export with no date
range; a ranged export counts the ones it left out in an `Undated baptisms left out`
row on the About sheet and says so on a `[history-export]` line in `/log`.

Blank metric cells are normal: columns are the union across everything exported,
so a service whose meter reported fewer metrics leaves the rest empty. Services
recorded before a given metric existed are blank for it.

For the raw samples behind these figures, see the
[data archive](../data-archive.md).
