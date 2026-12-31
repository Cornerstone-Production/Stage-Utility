# Data model

The nouns the app is built from.

## Views and displays

A **view** is content you build. A **display** is a physical screen at its own URL,
routed to exactly one view. One view can drive many displays, so content changes in
one place.

View kinds:

| | |
|---|---|
| **Slots** | the mic channel grid — its own slot set per service type |
| **Dashboard** | clock, service countdown, ProPresenter now/next |
| **Stage** | confidence view — slide text, section, chords, thumbnail, timers |
| **Captions** | full-screen transcription that follows the newest line; scroll up to read back, and back to the bottom to follow again |
| **ServiceCue** | the full rundown with note columns, headers, lengths, live countdown |
| **SPL Rundown** | a compact item-plus-level list for the live service |
| **Calendar** | a month of [Planning Center Calendar](../integrations/planning-center.md#calendar) events, filtered by calendar and tag |
| **Custom** | a layout you design in the visual editor |

Every kind also renders inside a custom layout, through the **Embedded view**
widget — **Calendar** among them. None needs a screen behind the tile; the SPL
Rundown names the screen in its header only when there is no plan title and the
tile follows a screen (**Embedded screen**).

## Surfaces: displays and consoles

A view also declares what it is **for**, alongside its kind:

| | Display | Console |
|---|---|---|
| Where it renders | a screen at its own URL | the app, or a screen at its own URL as a control surface |
| Controls | do nothing, except on a Dashboard or Stage view (below) | live |
| Editing (notes, checklists) | read-only | live |
| Drill-down | no | in the app only |
| Audience | anyone walking past | the operator |

A screen has no role of its own: **the view decides.** A screen is a control
surface, whose buttons work for anyone at it, exactly when the view it shows is a
console, and a read-only wall display when it shows any other view or none. Either
kind of view can be shown on any screen; the server refuses nothing here, and the
Screens page asks before a screen goes live.

The exception is the built-in **Dashboard** and **Stage** views: their Previous,
Next and Reset pacing buttons work on a screen showing the view itself, for anyone
at it. Embedded in a wall layout, and in a preview, they do nothing.

Changing the surface of a view that screens are showing changes those screens, so
the plain `PATCH /api/views/:id` refuses it, naming the screens, and
`POST /api/views/:id/surface` is the call that does it, with the screens listed
first.

Only a view with something to operate can be a console: a **custom** view, and a
**calendar** (its month chevrons are live on a console and absent on a wall
display). The other kinds are finished pictures with nowhere to put a control. A
calendar console opens at `/consoles/<view id>` like any other and shows the
calendar.

A console can also ask the app to get out of its way. See
[Running a console without the app's chrome](../features/operator-app.md#running-a-console-without-the-apps-chrome).
The flag is stored on the view, so it follows the console to every phone that
opens it, and it is carried by a duplicate and by an exported view bundle. It is
a different thing from a screen's **Top bar** switch, which is per screen and hides
the *display's* bar in a different page altogether.

A console can also be kept out of the operator app's sidebar. The flag is
`showInSidebar`, absent meaning listed, and it changes only the list: the console
keeps its live controls, its page at `/consoles/<view id>` and its title, and the
**Open** link on a screen's card still opens that screen. It is stored on the view and travels the
same way the chrome flag does, in a duplicate and in an exported view bundle.

### Home

Home is a view too, but a deliberately odd one. It stores which widgets the front
page shows, each one's size and visibility, and — once you have moved one — which
grid cell it sits in. Every object's x/y/w/h is filler the type requires; Home has
no canvas, because a grid of tiles has no geometry to arrange.

**Placement.** A widget with no cell of its own flows: it falls into the first
gap that fits, which is how every Home behaved before this and how one that has
never been rearranged behaves still. Drag a widget and it takes a cell, and so
does everything else on the page at once — freezing what was on screen, so a
move stays local instead of rearranging the page behind it.

That is what makes a **gap** possible: nothing re-packs afterwards, so space you
leave between two widgets stays there. Dropping onto an occupied cell pushes what
was there downward, cascading, so a drop never covers a widget. The pencil's
neighbour in the header — **Pack tight** — throws every cell away and lets the
page flow again.

Cells are for the full-width page. Below about 520px the grid narrows to two
columns and then one, and placements are ignored: a column chosen on a
three-wide page is not a column on a phone, and honouring it there would leave
holes down a screen with no room for them.

A console is edited in place: **Edit** appears near its top-right corner when the
pointer comes within reach of it, and does nothing to the console until it does —
a button that appeared under the pointer wherever you happened to be working
would be in the way of the thing consoles are for. It carries its own ground
rather than the page's, because a console's canvas is dark whatever theme the app
is wearing.

Home is edited on Home itself, with the pencil in the header. In edit
mode each tile gains a size picker, a visibility select, a remove button and a
drag handle, and **Add widget** offers the whole object registry.

**Right-click a tile** — or tap and hold it — for its size, when it shows,
remove, and the few settings that widget supports — seconds and the hour cycle
on a clock, hide-when-idle and fill-when-recording on a status widget. No edit
mode needed. Ticking one leaves the menu open, so several can be changed at
once. Home's own cards
(`home-screens`, `home-recording` and the rest) carry no settings on purpose;
their menu is size, visibility and remove.

Everything else stays in the layout editor. Which widgets offer which setting is
derived from the config type by the type checker, so a widget that gains a
setting cannot be silently left out of the menu.

Values on Home are sized as though every tile had a caption and a sub-line, even
where one has neither. A grid of same-height tiles reads as a grid when the
values share a size; on a wall, where a widget is placed alone at a size somebody
chose, a caption-less widget still fills its box.

The widgets come from the same registry every other surface uses, so a Home tile
and a stage-display widget are the same component — anything you can put on a
wall you can put on Home. Sizes are fixed shapes on a three-column grid:

| Size | Columns × rows |
|---|---|
| **S** | 1 × 1 |
| **M** | 2 × 1 |
| **L** | 2 × 2 |
| **XL** | 3 × 2 |
| **Tall** | 3 × 4 |

Each tile also carries when it should appear: always, only while a service is
running, or only the rest of the week.

On Home a widget wears Home's card — the app's radius, hairline and surface —
rather than the dark ground and canvas-relative geometry its styling carries for
a wall. Color that reports STATE still shows (a recorder's red while recording);
color that is decoration does not, so one grid of tiles reads in both themes.

A widget removed stays removed, including across a restart. A build that adds one
gives it to installs that have never edited Home, and leaves an edited Home
alone.

### Upgrading an existing install

Nothing has to be done by hand. On first start, any view containing a button
becomes a console, so the screens showing it are control surfaces and a control
surface that worked before still works. What moved is written to the log, so a
stray control left on a wall display years ago can be spotted and set back
deliberately.

An install that stored a role on each screen has it taken out on the first start
(or the first start after a restore of such a backup), without changing what any
screen does. A screen that was read-only never becomes live: one that was set to
a wall display but showed a console now shows a wall copy of it, named `<view>
(wall)`. A screen whose buttons worked keeps them: the view it showed (a custom view or a
calendar) becomes a console when only such screens showed it, and otherwise those
screens share a control-surface copy, `<view> (control surface)`. A view of any
other kind has no controls to keep, so only the role is dropped. A view the
upgrade makes a console, and each control-surface copy it makes, is kept out of
the [operator app's sidebar](../features/operator-app.md#consoles) (`showInSidebar:
false`; **Show in the sidebar** puts it back), and a layout with no fit of its
own gets `canvas.fit: "contain"`, the fit it had on a wall screen, so the panel
does not change shape. Each is a `[screens]` line in the log, saying so.

## What a display shows

A routed view isn't the only thing a display can render. In order of precedence:

- **Blackout** — a true black screen, commanded through
  [Companion](../integrations/companion.md). It overrides everything else and
  lifts instantly when turned off.
- **Unrouted** — the display's output has no view assigned.
- **View missing** — a live preview (`/preview-<id>`) whose view has since been
  deleted. Distinct from unrouted: a view WAS assigned here, and it's the view
  that's gone rather than the routing.
- **Not configured** — a **Slots** view on an install with no Planning Center
  credentials yet. Slots are the only kind whose content comes from Planning
  Center, so this gates that kind alone: a dashboard or clock wall renders
  without a PCO connection, and a custom view with nothing drawn on it resolves
  to Empty first.
- **Empty** — the routed view is a Slots view with no slots configured, or a
  Custom layout with nothing drawn on it.
- **Unknown kind** — the view is a kind this build has no way to draw. Not
  hypothetical: the app ships a [beta/main track switch](../ops/distribution.md),
  so a view created by a beta build can be read by a main build. The screen names
  the kind rather than blanking, and rather than quietly drawing mic slots the
  way it once did.

### The top bar

The strip across the top of a kiosk carries the brand, the plan context and the
QR link back. Not every view kind draws one: a full-bleed kind gives its content
the whole panel instead. `KIND_DRAWS_TOP_BAR` in `main/types/views.ts` is the
single declaration of which do — today slots, custom, dashboard, stage and transcription — and both
the kiosk and the Screens card read it, so the two cannot disagree. The
placeholder screens (loading, unrouted, empty, not configured, view missing)
draw a bar whatever the routing says, because there is no content yet to fill
the panel.

A **locked** display (set in its Screen settings) strips the escape hatches a kiosk
otherwise shows. Its only effect is on the bar, so the panel offers it
only where there is a bar to strip. A display with its **top bar hidden** (the
**Top bar** switch off, also in Screen settings) draws no top bar at all — no brand, plan context or QR — and its
content fills the strip instead; the two are independent, since a lock keeps the
bar and only removes its links.

A display's **Use HLS** switch (also in Screen settings,
`Output.allowHls`, on by default) is independent of both: it decides whether a
Video widget here may fall back to HLS at all. Off, a feed that needs HLS
(its device sends B-frames, or an unsupported codec) shows **This screen
can't play video** instead of falling back, while every other screen with the
switch on keeps playing it. See
[Video feeds](../integrations/video-feeds.md#the-device-pushes-to-stage-utility).

A display's **Video quality** (`Output.videoQuality`: `auto`, `full` or `720p`,
absent meaning `auto`) decides which stream its Video widgets play of a feed with a
[720p address](../integrations/video-feeds.md#a-720p-address).

A screen shown by the [Mac output helper](../kiosk-devices.md#mac-output-helper)
has two more fields, kept on the `Output` like the settings above and carried by
every config export and backup with the rest of `settings.json`:

| Field | Values | Absent means |
| --- | --- | --- |
| `rotation` | `0`, `90`, `180` or `270`: quarter turns the helper applies before the picture leaves, for a monitor mounted on its side | `0` |
| `videoMode` | A mode name from the list in `main/types/output-format.ts` (`1080p59.94`, `1080i50`, `720p60` and the like), what a DeckLink port sends | `1080p59.94` |

A browser showing the screen ignores both. The helper reads its output's record
from `GET /api/outputs`, and applies `rotation` to every output and `videoMode`
to DeckLink outputs, the ports it drives.

A **preview** — the live thumbnail on a Screens card, at `/preview-<viewId>` —
renders the previewed view directly, regardless of what is actually routed to
that output, and answers the four per-screen settings differently:

| Setting | In a preview | Why |
| --- | --- | --- |
| Blackout | Ignored | The Screens page would be a grid of black rectangles. |
| Lock | Ignored | The preview lives inside the console, whose navigation must keep working. |
| Hidden top bar | **Honoured** | Purely visual, and showing what the screen will look like is what the card is for. |
| Use HLS | Ignored (always on) | A settings-page card is not the real screen, and must not refuse to play a feed the wall it stands in for can play fine. |

The hidden top bar is honoured only when the preview knows which screen it
stands in for. The route names a *view*, and two screens can show one view with
the bar hidden on only one of them, so a Screens card appends the screen it
belongs to — `/preview-<viewId>?output=<outputId>`. A preview opened without it
(the View editor's own, and the "not on a screen" card) speaks for no screen and
keeps its bar.

## Object capabilities

Every layout object declares what it can do — render data, invoke an action,
open a route, or write back — and where it is rendering decides which of those
are live. That is what makes the same layout safe on a wall and useful on a
panel.

Control objects invoke an entry in the **automation action registry**, the same
one automation rules fire. One place to add a capability; a rule reaches it on a
trigger, an operator reaches it on a press.

**Notes** and **checklists** hold what an operator types. That content is stored
separately from the layout (in `notes.json`, keyed by object) so it survives
renaming or rearranging a view, and it is treated as configuration — it rides
along in every backup. A note is saved a moment after you stop typing, and at
once if you switch view, close the tab or reload the page.

## Slots

A slot is one channel strip. It carries a channel label and a link deciding who it
shows: a Planning Center position, a specific person, a static label, or empty.

A slot filled by a person also carries `prep`, their capsule and own-in-ears
facts from Planning Center [prep tags](../integrations/planning-center.md#prep-tags).
The resolver sets it on each resolve; it is never stored in `slots.json`.

A slot can bind to a wireless channel so the screen shows that pack's RF and
battery beside the person, and slots can stack into a shared column — mirroring two
people on a dual-bay charger.

Slots live on named **boards**. A slots view points at one board (its
`boardId`), and so does each slots-grid object on a custom layout
(`config.boardId`). Any number of screens and widgets can point at the same
board, so two screens over the same charger show one set of slots, not two
copies. A board with nothing pointing at it is kept until it is deleted on
purpose; deleting a view never deletes its board.

A board's layouts come in two halves. A **default** per service type is what
that type comes back to. An **override** is a layout saved against one Planning
Center plan, used only while that plan is the current one and deleted 30 days
after it. For a screen: its board's override for the current plan if it has
one, else the board's default for the service type, else nothing — and nothing
at all for a screen pointing at no board.

Charger alignment has two halves as well. The board holds the charger column
width (`columnWidthIn`, null when the board is not aligned); each screen keeps
its own active display width (`slotsLayout.displayWidthIn` on a view,
`displayWidthIn` on a slots-grid). A screen draws aligned when both are set. The
server joins the two for every screen and widget into the state's
`slotsLayoutByView` and `slotsLayoutByLayoutObject`.

`slots.json` (version 4):

```
{ version: 4,
  boards:    { <boardId>: { name, columnWidthIn, createdAt } },
  defaults:  { <boardId>: { <serviceTypeId>: Slot[] } },
  overrides: { <boardId>: { <planId>: { serviceTypeId, sortDate, slots } } } }
```

A board made by the app has an id of `b-<uuid>`. A file from before boards
(version 3) was keyed by the slots view's id or the inline slots-grid object's
id; the first start that reads one makes a board of each key under that same id,
so no slot data moves:

- each board is named after its view, or `<view name> · widget` for a grid;
- each slots view and grid is pointed at it, and a grid that showed another
  slots view's slots now shares that view's board; a grid that embedded a
  deleted view, or a view of another kind, shows none, as it did before;
- the column width moves from the view or grid onto its board;
- boards made this way that are identical in every service type's default,
  every override and their column width (slot ids aside) become one: a
  screen's board survives over a widget's, then the lowest id;
- a key with no view or widget to name it, and nothing showing it, is kept as
  "Unused board N"; a dormant view's board keeps the view's name.

A pointer at a board that does not exist (a deleted board, a restored backup) is
set to none on start, with a `[slots-store]` line, rather than given a new empty
board.

The files are written in an order where a crash after any write loses nothing:
`slots.json` first with every board and its column width, keeping the boards a
merge will remove (listed under `pendingMerges`); then `views.json` with the
pointers; then `slots.json` without the merged boards. The next start finishes
whatever a crash left, and a merge recorded in `pendingMerges` is finished only
if the two boards are still identical. A failed write is logged on a
`[slots-store]` line and the server runs on what it read. The step runs on every
start and does nothing once done.

Details in [slots](../slots.md).

## Custom layouts

A fixed design canvas (1920×1080 by default) of positioned objects. Positions and
sizes are stored as fractions of the canvas, so a layout renders identically at any
resolution.

Objects include the clock, countdown, slide text and notes, slide thumbnail,
section chip, mic-slot grid, transcript, SPL meter, charger battery, live plan
controls, logo, image, plan file, shapes, text, people counter and graph, OBS
status, OSC button, integration status, wireless summary, caption filter, baptism
timer and service order.

**Containers** are boxes that hold other objects. A child's position is a fraction
of its container, so moving or resizing the container moves and scales its contents
together, nesting up to two levels. Drop an object onto a container to nest it.

**Card presets** apply the built-in dashboards' rounded tile look — fill, border
and radius — to any object in one click, and **None** clears it. **Start from
Dashboard** builds the dashboard as editable tiles to work from.

**Plan file** shows a file attached to the current plan, such as the stage plot. It
matches by filename across everything on the plan, so it follows the live plan week
to week without re-pointing. PDFs and images both render. The rendered image can be
cropped, trimmed of its page margin, given a background treatment, or have the
object box fitted to its aspect ratio.

## Presets and templates

**Layout templates** are named custom layouts saved to a reusable library. **Slot
presets** (**Saved layouts** on the Mic slots page) snapshot one board's slots by
name, and remember the board they came from. Both are global and can be recalled
onto any view or service type.

## Stage messages

A producer sends a short message to one or more **groups** of screens, or to
**Everyone**. This is what is stored.

Two stores, split by whose work they are:

| File | Class | Holds |
|---|---|---|
| `messaging.json` | config | The groups (`{ id, name }`), the quick messages and the quick replies, and a `version` that goes up by one on every save (a file without one reads as 0). A save must carry the version it was built from, so a window that has not seen another window's change cannot overwrite it. Carried by every backup. |
| `messages.json` | runtime | The day's messages and `lastClearedDate`. Not restored from a backup: a message is an observation about one day. |

A screen is in any number of groups: `Output.groups` holds their ids, in the
groups' own order, and is empty or absent when the screen is in none. **Everyone** is
built in and is not stored; it reaches every screen whether the screen is in a
group or not. Deleting a group takes its id off every screen that held it.

A group's `id` is `g-` and eight hex characters, issued by the server and never
changed, so renaming a group moves nothing that points at it. A message's `id` is
sixteen hex characters. A message holds `to` (group ids, or `["everyone"]`), `text`,
`alert` and `alertUntil`, `clearedAt`, `from` and its `replies`.

## Stored data

Everything the app persists is a file in the data directory, and every file
declares itself as **config** (the operator's work: carried by a config snapshot
and every backup) or **runtime** (an observation of what happened on this machine:
never restored). Credentials, caches and logs are neither; they are listed in
[Reliability and data](../ops/reliability.md#where-your-data-lives), with what each
class means for backups.

| File | Class | Holds |
|---|---|---|
| `attendance-history.json` | runtime | Attendance recordings, one file per service in a folder of the same name |
| `automation-log.json` | runtime | The Activity log |
| `automation-once-per-service.json` | runtime | Which service occurrence each **Once per service** rule last ran in, kept across a restart; one entry per rule, dropped with the rule |
| `automation-rules.json` | config | [Automation](../automation.md) rules and commands |
| `automation-settings.json` | config | Simulate and disarm |
| `baptism-triggers.json` | config | Which plan items start the baptism timer's phases, per plan |
| `baptism.json` | runtime | The baptism timer's live state and its saved sessions |
| `bar-config.json` | config | The [context bar](../features/context-bar.md)'s desktop items and order, and the phone's own set (`mobileItems`; empty means the phone follows the desktop bar) |
| `checklist-ticks.json` | runtime | Which checklist rows are ticked, per plan |
| `history-milestones.json` | config | The dated marks on the Trends chart |
| `history-merges.json` | runtime | The History merges this server began and finished, one entry per merged-away recording, with `undone`, a time, once an import set the target's record to that of an archive from before the merge. While one is part-way both its recordings are [locked](../data-archive.md#a-merge-that-stopped-part-way) |
| `home-snoozes.json` | runtime | What is snoozed on Home's [Needs attention](../features/operator-app.md#needs-attention); cleared when a service starts |
| `host-names-seen.json` | runtime | Every host name the server has been reached by |
| `host-names.json` | config | The host names Settings > Advanced > Host names accepts or has dismissed |
| `kiosk-devices.json` | config | Which device drives which screen. Bindings are to this server's id: a restore writes a config's only when it takes the config's id, and one that keeps this server's id but brings the config's screens releases these (see [Restoring a config snapshot](../ops/reliability.md#restoring-a-config-snapshot)) |
| `last-roster.json` | runtime | The names the slots last showed, for one plan: shown after a restart until [Planning Center](../integrations/planning-center.md) answers |
| `layout-groups.json` | config | Reusable object groups for the layout editor |
| `layout-templates.json` | config | Saved custom layouts |
| `messages.json` | runtime | The day's [stage messages](#stage-messages) |
| `messaging.json` | config | Stage-message groups, quick messages and quick replies |
| `notes.json` | config | What was typed into notes and checklist objects, keyed by object |
| `osc-targets.json` | config | [OSC](../integrations/osc.md) targets |
| `patch.json` | config | The [patch sheet](../patch-sheet/README.md) |
| `presets.json` | config | Slot presets |
| `resi-history.json` | runtime | The [Resi history](../integrations/resi.md#history): only the folder `resi-history/` exists, a CSV file per UTC day, each removed 30 days after its last row |
| `rosstalk-settings.json` | config | The RossTalk simulate switch |
| `rosstalk-targets.json` | config | [RossTalk](../integrations/rosstalk.md) targets |
| `saved-colors.json` | config | Colors kept from the color picker |
| `scores-favourites.json` | config | Followed teams |
| `servicecue-config.json` | config | Which service types the ServiceCue landing shows |
| `servicecue-layouts.json` | config | ServiceCue layouts |
| `servicecue-publish.json` | config | Whether ServiceCue is [published to the web](../features/servicecue-and-baptisms.md#on-the-web), and the address of its page. The token is in `secrets.bin`, which a backup does not carry |
| `servicecue-roles.json` | config | ServiceCue category roles |
| `service-timeline.json` | runtime | Per-item timing recordings, one file per service in a folder of the same name |
| `settings.json` | config | Service type and plan mode, screens, integration settings (not credentials), branding, schedules, time zone, and `serverId`, the id kiosks and Mac outputs bind to, which a restore keeps unless told otherwise |
| `sidebar-config.json` | config | How the [sidebar](../features/operator-app.md#customizing-the-sidebar) is arranged: its sections, their order and names, and the pages hidden, by each page's stable id (`console:<view id>` for a console). Empty is the default. A file that breaks the rules at start-up is copied beside it as `sidebar-config.json.invalid-<time>` before the next save replaces it |
| `signals.json` | runtime | The values the Companion module reads |
| `slots.json` | config | [Slot](#slots) boards: their names and column widths, and each board's layouts by service type and plan |
| `spl-history.json` | runtime | Sound-level recordings, one file per service in a folder of the same name |
| `stageplot-drafts.json` | config | The [stage plot](../features/stageplots.md#save-and-discard) editor's unsaved drafts, one per plot |
| `stageplots.json` | config | [Stage plot](../features/stageplots.md) venues, plots, the backgrounds they draw on, each plan's plot overrides, each published venue's secret link and the old links waiting to be removed from the public page |
| `stream-starts.json` | runtime | When each streaming platform was first seen live |
| `trends-prefs.json` | config | Which Smaart metric the Trends card plots under Sound |
| `update-notices.json` | runtime | Which release has been announced, the after-update notice until it is dismissed, and the running release's notes kept for What's new |
| `video-feeds.json` | config | [Video feeds](../integrations/video-feeds.md) and the relay's ports |
| `video-ffmpeg.json` | runtime | The ffmpeg path set in Advanced; machine-specific, so never restored |
| `video-seen.json` | runtime | When each feed was last confirmed live |
| `views.json` | config | Views and their layouts |
| `wireless-connections.json` | config | Receiver and charger connections (not their passwords) |

The three service recordings are keyed stores: the name in the table is the legacy
single-document file a pre-split install may still hold, and the live data is the
folder beside it (`attendance-history/`, `service-timeline/`, `spl-history/`).
Uploaded logos, layout images and stage-plot backgrounds are files in
`branding-images/`, `layout-images/` and `stageplot-images/`, named by content hash
and carried by a config snapshot. Uploaded stage-plot PDFs are in
`stageplot-originals/`, carried by a snapshot and never served.

The custom tab and home-screen icon is ten `settings.json` fields: `appIcon`
(the square art the sizes are drawn from), `appIconOriginal` and `appIconCrop`
(the upload and its crop, which the crop editor reopens on), `appIconBackground`
(the home-screen background, `#rrggbb`, `#000000` by default), `appIconTabBackground`
(the tab's background: `#rrggbb`, or `none` for the logo alone, which is the default and
what a file without the field reads as), `appIconDrawnBackground` (the colour the four sizes were drawn in: it
differs from `appIconBackground` only after a colour was saved alone as a page closed, and a file without the
field reads as matching) and the four sizes served to browsers and phones, `appIconApple`
(180 px), `appIcon192`, `appIcon512` and `appIconMaskable` (512 px, art inside the
safe zone). The image fields are references into `branding-images/`. The icon is
set or removed as a whole (a background colour alone can be changed; the images are redrawn by the browser, never the server), so the seven image and crop fields are null until one is set; only
`appIconOriginal` and `appIconCrop` may stay null in a set icon (one made through
the API has no upload to adjust). The state carries `appIcon192`, `appIconMaskable`,
`appIconBackground`, `appIconTabBackground`, `appIconDrawnBackground` and `appIconArt` (the stored art, which the
browser tab is drawn from), and nothing else of it.

## How state reaches a screen

The base state is pushed over one event stream. High-frequency data — the
countdown, the current slide, transcripts, and per-slot telemetry — rides separate
channels so a screen renders and recovers from each independently.

The countdown matches Planning Center's own behaviour: it counts down to the
service start, then per item, going red and negative when an item runs over.
