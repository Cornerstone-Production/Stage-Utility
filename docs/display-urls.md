# Display URLs

Every address the server answers on: the screens, and the operator pages they
must not collide with. What those operator pages do is
[The operator app](features/operator-app.md).

## Permanent addresses

A display is reached at `/<id>` — `/display-1`, `/display-2`. That id is assigned
once and never changes. Raspberry Pis, bookmarks and printed QR codes point at it,
so it stays stable.

Nor is an id ever handed out twice: deleting a display retires its id for good, so
a new one created afterwards cannot inherit the old one's settings or answer a
bookmark meant for it. View ids work the same way.

The root address also answers the legacy `/?display=<id>` query form. It still
selects the display; `/<id>` is the one to use.

A [kiosk device](kiosk-devices.md) does not open a display's address. It opens
`/enroll?device=<device id>&token=<secret>`, the one URL that never changes, and the
server redirects it to the screen it is bound to, or shows a holding screen until it
is set up. `enroll` is reserved for that reason.

## Friendly URLs

A display can also carry a **slug**: set `left-mic` on `display-1` and `/left-mic`
reaches the same screen. Both addresses work.

It is an alias, not a rename — the id keeps working, and clearing a slug only
removes the alias. Nothing is rekeyed, so nothing is lost.

The friendly link is set in the screen's **Screen settings** (or in the first of the
two steps when adding a screen). Slugs are rejected, with the reason shown
beside the field, if they are reserved, start
with `preview-`, collide with another display's id or slug, or contain anything
outside `a-z`, `0-9` and `-`.

Reserved: the empty path, `settings`, `log`, `logs`, `photos`, `enroll`, and every
operator page below — `history`, `baptism`, `patch`, `stageplots`, `servicecue`, `scriptview`, `automation`,
`plan`, `screens`, `mic-slots`, `video-feeds`, `consoles`, `views`, `displays` — plus the
`preview-` prefix.
These are pages in their own right: a display slugged `history` would render the
History page rather than the display.

The reserved list is derived from the app's own route table rather than written
out a second time, so a page added to the app is reserved the moment it is
routed.

Slugs are re-checked at every start, not only when they are saved. When an update
claims a path a display was already using — `/logs` became the log viewer's second
spelling — that display is moved aside rather than left shadowed: `logs` becomes
`logs-2`, and a `[slug-migration]` line on [`/log`](ops/updates-and-logs.md) names
the screen, the old URL and the new one. The `/<id>` address is untouched, so a Pi,
a bookmark or a printed QR pointed at it keeps working, and the new alias is what
the screen's card shows.

Where both exist, the id wins, so a display is always reachable at its permanent
address.

## Locking a display

Append `?kiosk=1` to any display's address and its top bar drops the escape
hatches — the QR/settings link and the clickable brand logo — while leaving
the rest of the bar alone. It is the same effect as the **Lock** switch in that screen's
**Screen settings** on Screens, as a link rather than a setting: use it for a
one-off address handed to someone outside Production, so opening it can't lead
to Settings or another display. Soft by design, like the toggle it matches —
editing the URL undoes it — a guardrail, not access control.

## Stage message alerts

A [stage message](features/stage-messages.md) sent as an alert draws over whatever
a display is showing, on every display address, as a red banner along the bottom
with a bar that runs down over its 30 seconds. It reaches a display that is in a
group the message went to, or any display when it went to Everyone. A blacked-out
display stays black, and a display's preview on the Screens page never shows one.

## Text size on a ServiceCue view

Append `?text=<percent>` to the address of a display showing a ServiceCue view —
`/display-1?text=150` — and its rundown renders at that size, 50 to 300; a value
outside the range is held to the nearest end and one that is not a number is
ignored. The server keeps the size for that display, so it need only be opened
with the parameter once, it survives replacing the device, and the display's
preview on the Screens page draws the same size. It has no on-screen control, since a wall display has no keyboard;
on the `/servicecue/<service type>/<layout>` page the same size is set with the
A− and A+ buttons in its header. See
[Text size](features/servicecue-and-baptisms.md#text-size).

## Operator pages

These render in the operator app: one page with a sidebar and the live service
[context bar](features/context-bar.md), rather than separate chrome-free pages.
They follow the light/dark theme, unlike the always-dark display URLs above.

| URL | What it is |
| --- | --- |
| `/` | Home |
| `/screens` | Screens and the views they show |
| `/mic-slots` | Mic slots: every [slot board](slots.md#the-mic-slots-page) and its inspector; `?board=<id>` opens it on that board |
| `/video-feeds` | Video feeds: every feed, and the editor for each |
| `/servicecue/manage` | Rundown launcher |
| `/patch` | This week's stage patch, for volunteers |
| `/stageplots/manage` | Stage plots: every venue's plots, read-only, with **Edit** for the editor. The crew's copy is `/stageplots`, which renders without the app's sidebar and header |
| `/automation` | Automation rules |
| `/plan` | Which service and plan this machine follows |
| `/history` | Service history, timing and attendance — read-only |
| `/baptism` | Baptism operator |
| `/settings/integrations` | Connected devices and services |
| `/settings/messages` | Groups of screens, quick messages and quick replies |
| `/settings/branding` | App name, logos, accent color |
| `/settings/advanced` | Updates, network, backups, the public ServiceCue link, kiosk devices; one address per tab, `/settings/advanced/<tab>` |

Plus the pages reached from those: `/screens/<view id>/edit` (the layout
editor), `/consoles/<view id>` (a console you built), `/patch/edit`,
`/servicecue/presets`, `/servicecue/<service type>/<layout>`,
`/stageplots/edit` (the editor), `/stageplots/<venue address>` and
`/stageplots/manage/<venue address>`, and `/history/manage`.

Moving between them does not reload the page, so the event stream and cached
plan data survive a navigation.

`/log` is not one of them. It is a plain page the server renders itself — an
operator diagnostic rather than a destination, reachable from
**Settings → Advanced → Server log**, and gated behind a token when one is set. It
also answers on `/logs`, which redirects to `/log` with the query string intact;
both spellings are reserved, so neither can be taken as a display slug. `/log`
is canonical — it is what the app links to and what these docs quote.

`/settings` on its own lands on Integrations. `/views` and `/displays` redirect
to `/screens`, and the old `#hash` deep links into the settings window resolve
to their new routes — bookmarks and printed links keep working. Links to
`/scriptview…` redirect permanently to `/servicecue…`, keeping the rest of the path
and the whole query string (`?plan=`, `?text=`, `?transport=poll`).

`/history` is **read-only**: it is a link handed to people outside Production, so
it shows the record without the controls that change it. It also renders without
the app's sidebar and header — just the record and its own "History" heading — so
the link shows nothing else of the app. The operator's own history — edit
recorded times, merge a split service, delete one — is `/history/manage`, in the
sidebar (under Services by default), with the app's usual chrome.

Either one opens a single service directly at `?service=<serviceKey>` — a link
into a specific recording, rather than the day list. A reload or a copied link
lands on that same service, and an unknown or missing key falls back to the
list instead of an empty page.

`/servicecue` works the same way: the rundown launcher with its own "ServiceCue"
heading and no sidebar or header, for a stage tablet or a producer's second
screen, and each rundown under it, `/servicecue/<service type>/<layout>`, is the
whole window. The operator's copy of the launcher is `/servicecue/manage`, in the
sidebar (under Content by default), with the app's usual chrome; `/servicecue/presets`, which
edits layouts, keeps the chrome too. `?plan=<id>` on a rundown opens another plan
of that type without changing the one the app follows; see
[Plan switcher](features/servicecue-and-baptisms.md#plan-switcher). `?from=<path>`
names the launcher a rundown was opened from, `/servicecue` or
`/servicecue/manage`, which its back arrow returns to; without it, or with any
other path, the arrow goes to `/servicecue`. The launcher's link to a rundown and the
arrow back also carry `?transport=poll` and `?text=`, and nothing else of the query,
so a panel opened as `/servicecue?transport=poll` keeps [polling](#polling-transport)
from the launcher to the rundown and back.

## Polling transport

Append `?transport=poll` to any Stage Utility URL — a display, a console, an
operator page — and that page collects updates with one small request every two
seconds instead of holding the `/api/events` stream open. It receives the same
channels, in the same order, starting from the same connect-time snapshot, so
nothing renders differently.

Use it for an embedded browser that buffers or drops a long-lived response. The
Ross Ultritouch's fallback browser is the case it was built for: it holds the
event stream and releases a minute's worth of frames at once, so the panel shows
a minute-old service. See [Ultritouch](integrations/ultritouch.md).

A request that gets no answer within 15 seconds is abandoned and counts as a failed poll: the page
backs off and asks again, rather than waiting on a dropped connection for ever.

Clocks and countdowns stay right on this transport, and they settle faster than
on the stream. Each poll response carries the server's clock stamped as it is
sent, and the page places the server against its own monotonic clock using half
the round trip it just measured — so a frame that waited two seconds in the
buffer costs nothing, the first poll is enough, and the page never reads the
host's wall clock again.

A page on the **stream** has no round trip to measure, so it takes its reading
from two Planning Center frames rather than one: a single frame cannot be told
apart from a replayed one, and the connect-time burst carries whatever each
channel was last broadcast with. Until the second frame arrives — at most one
15-second keepalive — the page shows the machine's own clock. On a machine with
no NTP that is visible, and `?transport=poll` is the answer.

On either transport, once set, the page's clock follows the server's and never
runs backwards for one reading: a small correction is eased in, and a frame that
arrives more than five seconds late is set aside. If the readings keep putting
the server more than five seconds behind the page for five seconds, with none on
time between them, the page believes them and steps back once: about five
seconds after the first such reading during a service, or at the next keepalive
when frames come only every 15 seconds. `/log` says both, once each:
`[clock] a reading puts the server 17.0s slow of this display; set aside …` and
`[clock] stepped back to follow the server: …`. A reply whose round trip took
more than two seconds is not trusted to set the clock forward.

The cost is one HTTP request per client every two seconds — about 43,000 a day
against a stream's one connection — plus up to two seconds of latency on every
update. A held stream is cheaper and immediate, so this is opt-in per URL and
never sticky: drop the query string and the page is back on the stream.

A failing poll backs off, doubling to a 20 second ceiling, and returns to two
seconds on the first success. The ceiling is deliberately under the server's 30
second client expiry, so a backed-off client is not dropped from the registry
every cycle. A page brought back into view polls immediately rather than waiting
out the rest of its interval.

The server counts polling clients and open streams on
[`/log`](ops/updates-and-logs.md), at most one line every 10 seconds:

```
[events] 3 streams, 1 poll client (was 3 streams, 0 poll clients)
```

The server holds at most 64 polling clients (and 256 streams). A page past that
is refused, backs off as from any failed poll, and gets in once another client
has gone quiet for 30 seconds; the refusal is an `[events] poll clients: refused
one` line on `/log`.

A client that has not polled for 30 seconds is treated as gone, and any producer
that only runs while something is watching stands down with it — the same
accounting an open stream gets.

## QR codes

A QR encodes the `/<id>` address and never a slug, since a printed code outlives
the session it was made in. Codes are for screens you mount; the operator pages
above are links you send someone, so they have none.

Turning the connect QR on and off is **Settings → Branding → Show connect QR on
displays**, and it is global rather than per screen.

## Icon colors

Every display icon can be retinted by clicking it on the Screens page. The color
and the glyph are stored under one key, so a change made in one place shows
everywhere the same thing is drawn. That key is the **view id** for a screen
showing a control surface — the Screens card and the console's sidebar tab are one
icon between them — and the **display id** for every other screen.

A color or glyph set before that key moved is still read off the display id, and
moves onto the current key the next time you change it.

Untinted icons use the theme accent. Clearing a color returns it to that default.
