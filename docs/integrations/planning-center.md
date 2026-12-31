# Planning Center Online integration

Pulls the live service plan, team roster, photos, and on-air countdown from
Planning Center Online (PCO) — the primary data source that most Stage layouts
and displays read from.

## How it works

Stage talks to PCO's Services v2 REST API
(`https://api.planningcenteronline.com/services/v2`) using **Basic Auth** — a
Personal Access Token's App ID + Secret. A [slot](../slots.md) linked to a person
who is not on any Services team also reads that person from the People API with the
same credentials, so the token needs People read access for those slots; without it
`/log` shows `[pco] could not read Planning Center person <id>; retrying in 10 min: People API: … 403`.
Every request pins the API version with
an `X-PCO-API-Version` header (see [API version](#api-version)). One transport
(`pco-http.ts`) carries every request — Services, Live, People and Calendar — with
the one concurrency gate, rate limit and retry budget. The Services reads
(`pco-services-api.ts`) flatten JSON:API responses into slim DTOs, and the Live
reading and plan times (`pco-live.ts`) read them in turn; both cache by
volatility, in one read cache (`pco-read-cache.ts`) that the calendar client and
the plan switcher's list also use, each with its own entries:

![The Plan page: plan selection, the active service types and the pre-service checklist settings](../images/plan-selection.png)

- **LONG (15 min):** near-static per service day — service types, note
  categories, team positions, plan service times.
- **MEDIUM (3 min, or 45 s inside a service window):** still-editable plan
  content — plan list, items, team members, attachments.
- **Uncached:** the live on-air timer (`getLive()`), so the countdown stays
  real-time.

A failed read is not cached, except where the read throws its failure rather than
answering empty (service types, note categories, team names, the organization's
time zone, plan times): that failure is held for 30 seconds, as is the plan
switcher's unavailable answer, so every caller during a 429 episode does not ask
again.

The live read is `GET …/live?include=current_item_time` and nothing more. The
include carries `live_start_at` and `length_offset`, which exist nowhere else,
plus the id of the item that is live. The live item's **title and length come
from the cached rundown**, not from the live request — they are the same two PCO
attributes, and asking for a whole plan's items once a second to read two fields
both cost a request's worth of payload every second and let `label` (fresh) and
`currentItemTitle` (cached) disagree after a rename.

The live item's length is its plan length plus Live's `length_offset`, the time
an operator adds or takes off an item while it runs. Planning Center sends that
offset in milliseconds and every other length in seconds. The countdown runs down from
it and past zero into over, red with a minus, as Planning Center's own timer does.
That includes an offset that takes the item to 0:00 or below: it reads as over
at once. Only an item with no length at all, and no offset, counts up the time
since it started instead. Each change to the length while the same item is live
is logged once, with both values it is made of: `[pco] live item "Announcements"
length 5:00 -> 0:00 (Item.length 5:00, Live offset 0:00 -> −5:00); pacing
−3:00; no length left, the timer reads as over`, where `pacing` is how far the
edit moves [Service pacing](../reference/widgets.md) (here, two minutes into the
item).

A **service window** is the same one the integration reconnect schedule uses:
PCO's rehearsal and service times widened by the lead and tail configured under
Settings → Advanced → Schedule (`service-window.ts`). It compares instants against plan
times, so there is no calendar-date or hour-of-day question in it. The MEDIUM TTL
is resolved when a cache entry is read rather than when it is written, so a window
opening shortens entries that are already cached.

The two PCO-freshness uses of the window — this TTL and the roster re-pull below —
deliberately ignore the reconnect schedule's **enabled** switch, which governs how
integrations back off when reconnecting rather than how fresh PCO data is. Turning
it off does not slow either of them down; the lead and tail under it still shape
the window.

`stage-controller.ts` owns the synced state and re-pulls the plan/roster/photos
on the configured **Refresh interval** (5 min–2 h in the menu; the API takes
1 to 1440 minutes and answers `400` outside that, and a value saved outside it
before then runs at the nearer end, with a `[timers]` line). Two things run faster than
that setting: the live countdown, which updates continuously, and the **team
roster**, which is re-pulled once a minute while a service window is open so a
last-minute substitution reaches a stage display in about a minute rather than
waiting up to two hours. Outside a window the roster makes no extra requests and
moves on the configured interval, except after a start that could not read it, below.

The names the slots show are saved with the plan they are for (`last-roster.json`): the
team's names, positions and photo addresses, their prep tags, and the people slots name
by hand. A team member's note is not saved, only which of the slots' own note prefixes it
starts with. The file holds people's names, so no backup or config export carries it.
After a restart the screens connect at once and show those names until
Planning Center answers, which takes a few seconds; Companion gets the same names, the ones
it had before the restart. An automation that reads the team finds nobody until then. A
`[last-roster]` line says how many names are shown and when they were saved.

The saved names are used only for the same plan, service type and Planning Center App ID,
until the plan's day is over in the app's time zone. Without them (a first start, another
plan's day, a file that cannot be read) the server reads Planning Center before it answers
any screen. Changing or disconnecting the Planning Center account removes them.

While Planning Center does not answer, a server that has started keeps the saved names, or
shows none if it has none. It asks again every minute,
whatever the interval, until the plan is chosen or held and its roster is read. Two
`[stage-controller]` lines say so: `the first Planning Center refresh failed; trying
again every minute until one succeeds: <why>`, then `Planning Center refreshed, <n>
min after the retries began`.

### Which plan the screens follow

In **Auto** plan mode the plan is chosen again on each refresh (the **Refresh
interval**, and **Refresh now**), at the rollover an hour after the followed plan's
service ends, and when the allowed service types or the plan mode change. Each
time it reads the upcoming plans of every allowed service type and follows the
nearest one, skipping a plan whose service ended more than an hour ago. The live
tick does not choose a plan: asking every other type whether it is live would be a
Planning Center read per type per second.

A scan takes seconds on a large account, so it can overlap an operator's choice or
another scan. The newest one decides, whichever answers last: a scan's answer is
applied only while Auto is on and nothing that started after it (a newer scan, a
plan or service type picked by hand, a plan mode change) has already been applied.
So a plan picked by hand is never replaced by a scan that started before the pick,
nor by the rollover when the pick was made just before it and landed while it scanned,
switching to **Manual** stops a scan already running, and a newer scan (Refresh
now, or the one an allowed-service-type change starts) supersedes an older one. A
newer scan that fails applies nothing and supersedes nothing, so an older scan's
answer still lands. A press of **Auto** or an allowed-service-type change made while
a scan started by either is running gets one more scan when that one ends, failed or
not. A failed read of the service types is held for 30 seconds: a scan inside that
time fails too, except **Refresh now**, which asks again. After it, press **Auto**
again or use **Refresh now**; otherwise a plan that is not over stays until the next
refresh. Picks follow the same rule among themselves: of two picks the later one
wins, and a later one that fails or changes nothing (a plan that is not there,
**Next plan** at the last plan) leaves the earlier one to apply. Each scan or pick
set aside this way says so on `/log` (see [Updates and
logs](../ops/updates-and-logs.md)). A plan picked by hand keeps its own service
type: if a scan moved to another type while the pick read Planning Center, the pick
brings its type back with its plan, in one step. A pick may follow a plan of a
service type that is not in the allowed list; Auto then moves on at its next scan.
When `settings.json` cannot record a pick, the screens still follow it, the pick
reports the failure, and a restart follows the choice the file holds.

A plan whose service Planning Center still reports running, in one of its items
and not parked past its SERVICE END header, is never treated as over: neither the
rollover nor a refresh moves off it, however far past its planned end the service
runs. That holds on a stale live reading too, while its service is within 12 hours
of now. It is the same test the recorders use. A tick with no reading of the
followed plan, because the operator switched plans while it was read, decides
nothing: the next tick reads the plan followed now. The rollover comes once Live leaves
the plan's items or reaches SERVICE END, with no time limit; while it waits, it
says so once per plan: `[stage-controller] auto rollover waits: plan <id> ended
<N> min ago, Planning Center still reports it live (item <title>)`, and Home's
**Needs attention** shows "Still following <plan>" with how long past its end and
**Pick a plan**, until the service ends or another plan is picked (see
[Needs attention](../features/operator-app.md#needs-attention)).

A read that fails does not move the plan:

- When no type can be read, or the types that answered have no plans while one
  failed, the plan stays and the refresh is logged as failed. A plan already over
  does not stay, below.
- When the followed plan's own service type cannot be read and another type
  answers with a plan, the plan still stays. It moves only to a plan another type
  reports live now: in one of its items in Planning Center Live, with its service
  within 12 hours of now. A plan merely coming up next does not displace it, and
  while the followed plan is itself live nothing does, including when its own live
  reading has stopped answering while its service is within those 12 hours. The
  hold is logged once, `[plans] holding the followed plan …`, with why, and its end
  once, `[plans] <type>'s plans can be read again`. **Refresh now** during a hold
  fails with the reason rather than reporting a refresh.
- A type that fails while the followed plan's type answers is passed over, and
  the plan follows the types that answered.
- A plan whose service end cannot be read is not treated as over, so it is
  kept; said once per outage of its type, `[plans] could not read when a plan's
  service ends …`, and `[plans] plan service ends can be read again` when it
  recovers.
- None of this keeps a plan whose service ended more than an hour ago: that one
  moves on as if every type had answered (`[plans] the followed plan … is over`).
  With no other plan found, the screens follow none, and the refresh has still
  failed: `no upcoming plans found` is logged only once every type has answered. A
  scan that ends with no plan followed and no such answer is tried again every
  minute, whatever the refresh interval (`[stage-controller] no plan is followed, as
  the scan for one did not finish; trying again every minute until one does`, then
  `Planning Center refreshed, <n> min after the retries began`), until a plan
  is found or every type answers. A plan picked by hand meanwhile stays, and
  switching to **Manual** ends it. A service type picked by hand whose plans cannot
  be read, or **Next plan** finding none, does not: the retry then follows the
  nearest plan of every allowed type.
  A rollover that cannot move anywhere is tried again after a minute, then after
  waits that double up to 15 minutes (`[stage-controller] auto rollover — still on
  plan …`), and on the next tick once Planning Center's live state answers again
  (`[pco] live state known again`).
- A service that began while the plans could not be read is followed once they read
  again, by the usual rule of the nearest plan. When only other types read, the nearest
  of their plans is followed, and the live one at the next refresh after its own reads.
  One already more than an hour past its planned end is passed over, live or not, as on
  any scan with no plan followed: pick it by hand.

In **Manual** plan mode the Plan page's picker lists the selected service type's
plans from the last 30 days, marked *past*, then every upcoming one, and any of
them can be chosen. Auto mode never chooses a past plan, so switching to Auto
moves off one. A list of service types or plans that cannot be read says so, with
the reason and **Retry**.

An active service type Planning Center no longer lists (deleted or hidden there) stays
saved. **Active Service Types** lists it, on, by its id and "(not in Planning Center)";
turning it off removes it, and if it was the only one on, every type is active again. The
Manual picker marks a chosen type the same way. Neither says so until Planning Center has
answered with its list. A chosen type that is only switched off under **Active Service
Types** stays in the picker by its name and "(inactive)", until another is picked.

The **Pre-service countdown** option picks what the countdown counts to: *Plan
start* (matches PCO's green timer, service time minus pre-service items above a
"service start" header) or *Service start time*. A header counts as the service start when its title contains "service start", "start of service" or "service begin", and as the service end when it contains "service end", "end of service" or "service dismiss"; a title where PRE, POST, BEFORE or COUNTDOWN TO comes directly before the phrase ("Pre-Service Start") does not. People's photos are proxied at
the size each screen draws them (see [Photos](#photos)), and plan attachments
(e.g. the stage plot) are proxied and cached so kiosk displays get a stable URL
that always tracks the current plan.

Testing the integration lists service types as a minimal auth check, asked of
Planning Center with the saved App ID and Secret every time: it never answers from
the read cache, and a refused check leaves nothing there for the account in use.
The Secret is stored encrypted (secret key `secret`).

## Photos

A person's photo is served through `/photos?u=<avatar url>`, so a display never
fetches from Planning Center itself. PCO resizes avatars on request through a
`g=WxH` parameter on the avatar URL: `g=256x256` fits the image inside that box,
and a trailing `#` (`%23`) crops to exactly that shape. Without it PCO sends the
original upload, which is about 1000px and, for a PNG, often over 1 MB. The
parameter is not in PCO's published API docs; the behaviour here was measured.

Two sides choose the size:

- **The server** picks the shape. A slots display gets a crop to its column; an
  inline slots-grid, or a grid embedding another view, gets the whole image,
  because only the browser knows the box it is drawn in.
- **The browser** picks the size. Each slot measures the device pixels its photo
  is actually drawn at, including the scale of a Screens-page preview, and adds
  `&s=` with the longest side, rounded up to 128, 192, 256, 384, 512 or 768. The
  proxy scales the geometry down to that and never up. A box that needs more than
  768 sends no `s` and gets the server's geometry unchanged, which is what a
  full-size display column usually is.

A slot's size only grows. It is measured again when its box resizes, and a photo
that loads stretched — a transform applied after the slot mounted, a landscape
photo in a tall box — asks for a size that covers its box. A letterboxed custom
layout draws no object until its canvas scale is known, so a photo on it measures
at the size it is shown.

Each size is its own cache entry, on disk and in the browser, and is served
`immutable` for a year. PCO gets 1.5 s to deliver a small copy. After that the
photo at its own geometry stands in, from disk at once or fetched alongside the
small copy, whichever arrives first, and is served `no-cache` so the next load
asks again; the small copy's fetch carries on behind it. A small copy PCO fails
is logged once on a `[photo-cache]` line and not asked for again for five
minutes.

A response that is a web page, JSON or XML rather than an image (a captive
portal, a proxy's error page) is refused on a `[photo-cache]` line and never
cached, so the next request asks again.

The proxy fetches and files one form of each URL: `https`, the host, the path,
and a `g` of 1 to 1000 pixels a side. Any other query parameter, a fragment, a
port or user info is dropped, and a geometry outside that range is dropped too,
which asks for the original. The cache holds at most 250 MB and 5,000 files at
the moment each photo is written, not only at the daily prune: a photo that
would pass either cap first removes the oldest files to 90% of it. Reaching a
cap is said once on a `[photo-cache]` line, with a reminder while it continues;
many new photos at once there can mean something on the network is asking
`/photos` for made-up URLs.

## Plan files

The Plan file widget and the editor's file picker read the plan's
`all_attachments`, which covers files on the plan, on the service type, and on
the plan's items and their songs and arrangements. A file is found by name, so
the same layout shows each week's file without being re-pointed.

Planning Center gives most attachments an id that is a run of digits; the plan's
own stage plot comes back with a word on the end (`50001234-stage`). This app
accepts an attachment id that is 1 to 20 digits, optionally followed by a hyphen
and a lowercase word of up to 20 letters (`50001234`, `50001234-stage`), and
nothing else. No other Planning Center id takes the suffix, and an id with
anything else in it is refused before a request is made.

Planning Center hands out short-lived download links, so each file is fetched
once and kept on disk (`cache/attachments/`), named by its attachment id and a
version taken from the file's `updated_at` (its size when that is missing). A file
replaced under the same id is a new version: it is downloaded again and the older
copies are removed. `/api/pco/attachment` sends the version as an `ETag`, and a
display that already has it is answered `304` without a download; the Plan file
widget asks every five minutes, and the file list it is answered from is read from
Planning Center at most every three minutes (45 seconds around a service). A
replacement is noticed only if the version changes: when Planning Center reports
neither `updated_at` nor a size, the id alone names the file and a replacement under
the same id is not noticed, and when only the size is known, a replacement of the
same size is not. A link that expires early is re-opened once. A download is
refused past 100 MB, counted from the bytes that arrive, and abandoned when the link
goes quiet for 30 seconds or takes longer than 10 minutes in all, so a stalled link
cannot hold a file's requests until a restart. A
file that will not download is logged once per outage with its name and the
reason, and one line says when it downloads again
([Plan file](../reference/widgets.md#pco--service)).

## API version

PCO versions each product by date. A request selects one with an
`X-PCO-API-Version: YYYY-MM-DD` header, and PCO resolves it to the newest
published version **at or before** that date — silently, with no error and no
warning. A request that sends no header is served whatever version is set as the
app's default in PCO's developer console — a setting outside this repository that
differs between installs.

**A version string is per product.** Each PCO product keeps its own independent
list of dates, so a date that is current for one is very likely unpublished on
another and is quietly downgraded to whatever that product shipped before it.
Take a pin from the product's own version list — for example
<https://api.planningcenteronline.com/calendar/v2/documentation>, which serves the
list as JSON without a credential — never from a sibling client.

Stage pins each product separately, and each list of published versions lives
beside its pin:

| Product | Constant | Pinned | File |
|---|---|---|---|
| Services | `PCO_API_VERSION` | `2018-11-01` | `pco-http.ts` |
| Calendar | `CALENDAR_API_VERSION` | `2026-06-22` | `pco-calendar-service.ts` |
| People | `PEOPLE_API_VERSION` | `2026-10-05` | `pco-http.ts` |

Always an exact date, never a "give me the newest" sentinel — a floating request
would let a PCO release change field names, defaults or pagination under a running
install with no code change here. Services publishes exactly two versions,
`2018-08-01` (deprecated, documented as identical) and `2018-11-01`, so its pin is
the newest. The single documented difference between them is that `2018-11-01`
makes the `/people` endpoint respect the "Can view people not on My Teams"
permission; Stage reads only one person by ID from it (`/people/:id`, for a
by-person slot), which is not affected. People publishes eighteen, newest
`2026-10-05`, and is reached only for that same read: Services answers 404 for a
person never added to Services, so the by-ID read then asks
`/people/v2/people/:id`. Calendar publishes five —
`2018-08-01`, `2020-04-08`, `2021-07-20`, `2022-07-07` and `2026-06-22` — and its
pin is the newest of those.

The pins are typed as a union of their own product's published versions, so
another product's date does not compile, and `pco-api-version.test.ts` runs PCO's
resolution rule over each list and fails when a pin does not resolve to itself.

To bump either: take the newest date from **that product's** version list, read
its changelog entry for field or pagination changes, add it to the published-list
constant, change the pin, and confirm against a real organisation that the plan,
roster, photos and calendar still render.

## Rate limits

Planning Center puts three headers on **every** response, success or failure:

```
X-PCO-API-Request-Rate-Limit     requests allowed in the window
X-PCO-API-Request-Rate-Period    the window, in seconds
X-PCO-API-Request-Rate-Count     requests used in it so far
```

Stage reads all three on every response and holds back **before** being refused.
The limit is deliberately not hard-coded anywhere: PCO documents it as dynamic and
per-endpoint, and endpoints have been reported answering with a limit of 10 where
the default is 100.

Past **75%** of whatever PCO reports, two things happen until consumption falls
back under **50%**:

- the concurrency gate drops from 4 in-flight requests to 1
- the live poller's cadence stretches by 4× (1 s → 4 s while an item is live)

The countdown itself ticks client-side from `liveStartAt`, so the slower poll
costs the freshness of an item **change**, not the smoothness of the clock. The
two thresholds are separate on purpose — a single line would flap on every request
that straddles it.

The current headroom is a chip on the **`/log` health strip** (`PCO quota 48/100
per 20s`, amber and "holding back" while the app is throttling). It is absent
until PCO has answered once. A 429 is still honoured with its `Retry-After`; that
is the last resort, not the first.

Every request has a time limit: **15 s** for headers and body, **30 s** for a
plan's items (the one read carrying every song's arrangement). A read past it is
abandoned and retried like a dropped connection, so a stalled connection frees its
place in the concurrency gate instead of queueing every other read, the live poll
included. For a read, a stall, a dropped connection, or a `200` whose body is not
JSON (a gateway's or a captive portal's page, not retried) is one outage on `/log`,
whichever read found it: `[pco] Planning Center unreachable: <url> timed out after
15 s` (or `failed: <reason>`), or `[pco] Planning Center answered <url> with
something that is not JSON: <start of the page>`, then `[pco] Planning Center reads
again` once answers have held for two minutes. The screen says `Planning Center did
not answer within 15 s`.

A read Planning Center answers with `403` (something this account may not see) or `404`
is said once per address, `[pco] 403 from <url>: <what it said>; the connected Planning
Center account may not read it`, again about every quarter hour while it lasts, and
`[pco] <url> reads again` when it is over. When it is a service type's plans, the
`[plans] could not read the upcoming plans of …` line beside it names the type.

A POST (Live next and previous, opening an attachment) is an operator's action: it
is never retried, and each failure is its own line, `[pco] POST <url> timed out
after 15 s` (or `failed: <reason>`). A Live step that timed out may still have been
applied, so its message says so: check Planning Center before pressing again.

Conditional requests (`ETag` / `If-Modified-Since`) are deliberately **not** used.
A 304 counts against the same quota, so they would spend the scarce thing to save
the plentiful one.

## Prep tags

Tag a person in Planning Center and their [slot](../slots.md) shows what they bring
to the mic. Stage reads the person tags named:

| Tag name | Shows |
|---|---|
| `Capsule: <model>` (e.g. `Capsule: KSM9`) | the capsule, on a plate over the photo |
| `IEMs: Own` | an in-ears badge: this person wears their own in-ears |

The names are matched case-insensitively and ignore spaces around the colon;
`IEM:` and `IEMs:` are the same. The tag can sit in **any person tag group**, and a
group that is not a person group is never read. Only a slot filled by a person
shows them; a spacer, an empty slot or a static label never does.

A capsule applies to a vocal mic, so it shows only when the person is on a vocal
position: the Planning Center position that slot matched has "vocal" in its name
(`Vocals`, `Vocals (BGVs)`, `Vocals / AG`). A guitarist who also sings shows no
capsule on their guitar slot. A slot matched by person, with no position of its own,
shows it when the person holds any vocal position. `IEMs: Own` is not affected and
shows on any slot.

Two cases are settled rather than guessed. A person with more than one capsule tag
shows the first alphabetically. An `IEMs:` value other than `Own` is ignored. Each
is logged once on the `[pco-tags]` tag.

When Planning Center lists prep tags but returns nobody on any of them (what an
account without Editor in Services gets, see [Setup](#setup)), Stage logs one
`[pco-tags] Planning Center lists N prep tags but nobody on them` warning naming
that cause, and says it again only if the tags have had people in between. The
Mic slots page's **This plan's check** shows the same sentence for as long as the
state lasts, since no capsule can be checked then.

The read is tag-first, because Planning Center ignores `include=person.tags` on team
members and `where[]` filters on people. It costs one request for the tag groups,
one per person group for its tags, and one per matching tag for the people holding
it (each paginated), whatever the plan's size. The tags belong to the account, not
to a plan, so the result is cached for 15 minutes and read again by the next
refresh after that, whichever plan is selected. The read runs beside the roster's,
never ahead of it. If a read fails the last good tags stay and no slot goes
blank; a failed read with no earlier result means no prep is shown. A failed read
is not retried for five minutes. Reading who carries a tag needs **Editor** in
Services (see [Setup](#setup)): with Viewer, Planning Center lists the tags but
nobody on them, and `/log` shows `[pco-tags] read 0 tagged people from N tags`.

## Item times

PCO publishes no scheduled time on a plan item — an Item carries a title, a type,
a length and a position, and its `item_times` stay empty until something actually
goes live. Stage therefore derives an item clock, exactly as the plan editor does:
the service time plus the running total of item lengths, anchored on the
`SERVICE START` header (any header whose title contains "service start", unless PRE, POST,
BEFORE or COUNTDOWN TO comes directly before it).

**Plan times override it.** A `plan_time` whose name matches an item's title pins
that item to a real clock instead. This is the way to make an item exact, and it
holds when the service runs long. Match is on the whole name, case-insensitively.
Where several plan times share a name, the one nearest the service start wins: the
latest at or before it, else the earliest after.

Automation reads this clock — see [Automation](../automation.md#firing-an-item-on-time).

## Plan notes as a checklist

A plan's **notes** — the ones a team lead writes at the top of a plan and files
under a note category — can be read as a pre-service checklist and ticked off on
Home. The list is authored in Planning Center; nothing is typed into Stage.

**Choosing what feeds it:** **Plan** → **Pre-service checklist**. Pick note
categories, teams, or both. A note matching *either* is included. Nothing chosen
means no checklist — it never fills itself with every note on the plan.

**How a note becomes rows:** if any line in the note starts with a bullet (`-`,
`*`, `•`, `·`, `[ ]`), the bulleted lines are the rows and the rest is context.
If no line is bulleted, every non-blank line is a row.

```
Doors at 8, band on stage 8:30.      <- context, not a row
- Wireless batteries fresh           <- row
- CO2 tank hooked up                 <- row
```

The same list appears in two places: the **Readiness** card on Home, and the
**Checklist** object on a custom layout. One source, one set of ticks — ticking in
one shows in the other. On a wall display the list shows but cannot be ticked.

**Ticks** are stored in Stage only; Planning Center never sees them. They are
keyed to the row's wording, so adding or reordering lines in the note leaves
existing ticks on their own rows, and rewording a row clears its tick. Each plan
gets its own ticks, so the next service starts with a clean list. **Plan** →
**Clear ticks** starts the current plan over.

Teams, not positions: `PlanNote` has no position relationship, so a note can be
narrowed to Production but not to a single position within it.

## Calendar

A second PCO product, read by a second client (`pco-calendar-service.ts`) against
`https://api.planningcenteronline.com/calendar/v2`, sharing the transport's
credentials, concurrency gate and retry budget. It pins
`X-PCO-API-Version: 2026-06-22`, Calendar's newest published version — taken from
Calendar's own list, not from the Services client beside it (see
[API version](#api-version)). That version's only behaviour change redacts event
data on the **booking and conflict** endpoints; the three collections read here —
`event_instances`, `calendars` and `tags` — are not among them and do not
traverse from them.

One request draws a month. `event_instances` is asked for the events
**overlapping** the visible six-week grid — `starts_at <= gridEnd` **and**
`ends_at >= gridStart` — not for the events starting inside it. A start-only
range drops a multi-day event that was already running on the first square.

**Filtering is by calendar and by tag, server-side.** Both are chosen per view
(Screens → the view → **What this calendar shows**) and both are optional;
choosing nothing draws everything. Tags are the useful filter: a room or vehicle
booked for an event appears on the main calendar too, so narrowing by calendar
alone thins very little. PCO matches several tags from one tag group as "any of
these" and tags from different groups as "all of these", so the picker names each
tag's group.

Colors come from the **tag**, not the calendar. A Calendar's own `color` is an
enum of names with no value behind it; a Tag's is a real hex string. A tag color
with too little contrast against the display's backdrop is lightened until it is
visible — the palette is the organisation's, and nothing else about it is
changed.

**There is no booking-versus-event distinction, because PCO does not model one.**
A resource reserved for an event is an event instance like any other and inherits
the tag of whoever reserved it, so no rule separates a meeting from the van
booked to get there. Filter by tag instead.

Times are bucketed into days on the **server**, in the app time zone. All-day
events arrive as local midnight expressed in UTC, and a browser — or a UTC-clocked
host — bucketing them by UTC date puts them on the wrong square.

The current month is **pushed**, not polled. The server re-reads Planning Center
every three minutes — once for the whole building, and a real read each time; the
client's own cache on event instances is deliberately shorter than the timer, so
a refresh is never served the answer it is trying to replace — and broadcasts on the
`calendar:grid` SSE channel only when the grid is not what it was, which for a
calendar is a couple of times a week. It skips the read entirely when no screen
is showing a calendar. The channel is hydrated on connect, so a display opened
mid-month is not blank until something happens to change.

**One read at a time.** Changing a view's filters asks for a refresh at once
rather than waiting for the timer, so several quick changes could otherwise put
several reads of Planning Center in the air together — and whichever finished
last decided what every wall showed, which is not the same as whichever started
last. Refreshes that arrive while one is running are folded into a single pass
that follows it, so the grid always ends on the newest filters, and the log says
when that happened.

**Month navigation** is a separate path. Chevrons in the header page back and
forward up to 36 months, and any month other than the current one is a one-shot
`?month=YYYY-MM` read that nothing subscribes to — a past month is not going to
change while it is being looked at. Returning to the current month drops back to
the live channel.

Paging is per screen and is not stored on the View: a View can be routed to
several screens at once, so a stored offset would page every wall in the building
because one operator looked at December. A **wall display has no chevrons at all**
— controls are live only where the operator made the surface operable — and a
console paged away resets to the current month after ten minutes and on reload.

Caching is separate from the Services client's: event instances for 3 minutes,
calendars and tags for 15.

## Controlling Live

`controlLive()` posts PCO's own `go_to_next_item` / `go_to_previous_item`. There is
**no jump action** in the API, so nothing in Stage can skip to an item. The
connected account must be permitted to control Live for that service type; Stage
never calls `toggle_control`, so it cannot take control from whoever is driving.

## Setup

**In Planning Center:** api.planningcenteronline.com → Developers → Personal
Access Tokens → create a token. Note the **App ID** and **Secret** shown there.

The token acts as the person who made it, with that person's permissions. Give
that account **Editor** in Services. With Viewer, Stage still sees service types,
plans and rosters, but the people carrying [prep tags](#prep-tags) come back
empty, and plan reads used for [ServiceCue](../features/servicecue-and-baptisms.md)
rundowns and Live state can answer 404 (`[publish] could not read the rundown`,
`[pco] live service read failed`). A [slot](../slots.md) linked to a person not on
any Services team also needs People read access.

**In Stage:** Settings → Integrations → **Planning Center** → enter the **App ID**
and **Secret**, pick a **Refresh interval** and **Pre-service countdown**, enable
it, and **Test connection** (should report the number of service types found).
