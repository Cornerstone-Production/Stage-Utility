# ServiceCue and Baptisms

Two operator surfaces built on the Planning Center plan.

# ServiceCue

A rundown dashboard at `/servicecue` — every plan item with the note columns your
department cares about, section headers, lengths, a clock and a live countdown.
The current item highlights while a service is running, and the rundown scrolls to
keep it centred, through the rundown loading and its columns arriving. Someone who
scrolls it by hand (a wheel, a touch drag, the scrollbar or a scrolling key) is left
where they are until the live item moves on, the text size changes, or a read of the
rundown succeeds: about once a minute in the building, and on the public page when the
plan changes, after the page reconnects, and on its slow periodic read while it has no
connection. While reads fail the rundown stays as the person left it. That address
and the rundowns under it render without the app's sidebar and header, for a stage
tablet; the same launcher with the chrome is **ServiceCue** in the sidebar, at
`/servicecue/manage`.

![The ServiceCue landing page: each service type with its layout, ready to open](../images/servicecue-picker.png)

Pick a service type from the landing page and it opens at a readable, shareable
URL (`/servicecue/weekend/audio`) you can pin in its own tab. The clock follows
the plan's timezone.

A rundown's **All services** arrow returns to the launcher it was opened from: the
sidebar's `/servicecue/manage` or the tablet's `/servicecue`. The launcher records
itself in the address as `?from=`, so this holds across a reload and a change of
layout or plan, and an address copied from the browser's bar carries it along. A
rundown opened without `?from=` (a typed address, a QR code, a kiosk), or with
any other page in it, goes to `/servicecue`.

`?transport=poll` and `?text=` stay with a screen: the launcher's link to a rundown
and the rundown's back arrow both carry them (and nothing else of the query). A panel
whose browser buffers the live stream, opened as `/servicecue?transport=poll`, therefore
keeps polling from the launcher to the rundown and back, and keeps its text size.

An empty launcher says why and links to the fix: **Connect Planning Center** goes to
Integrations, and with no service types enabled the message goes to the layouts page with
Landing page open. A launcher that could not read its service types or layouts says so, and
tries again every minute until the read succeeds (in the building; the public page reads
again when the Worker says a document changed), so a tablet opened while Planning Center was
still waking needs no reload.

The tablet's `/servicecue` and the public page draw a brand image centred above the list:
the Branding page's **Empty slot image**, recolored to the theme, else the **Logo** as it is
set to draw. With an image shown it stands in for the page's heading. With neither set, or
an image that cannot load, the heading **ServiceCue** and its line sit at the top instead.
The sidebar's `/servicecue/manage` shows neither, since the shell already titles it.

Configure it on the **ServiceCue layouts** page (`/servicecue/presets`, **Edit layouts** on the
launcher), with a live preview. The layouts and category roles are this app's own and can be edited before Planning Center
is connected; the preview, which reads a plan, says to connect it. So do the
landing page, a ServiceCue page and a ServiceCue display, which ask Planning Center
for nothing until it is connected. A ServiceCue display with no service type
selected says that instead.

## Where the rundown can appear

The same table renders in three places, from one implementation — so a layout you
define once looks identical wherever it shows up:

![A ServiceCue rundown on a screen with the live item highlighted and Audio and Band note columns](../images/wall-servicecue.png)

| | Follows | Layout from |
|---|---|---|
| **The `/servicecue` pages** | the service type in the URL, on the plan the app follows unless `?plan=` says otherwise | the layout in the URL |
| **A ServiceCue view** on a display | the app's active plan | its **Layout** setting |
| **An Embedded view object** inside a custom layout | the app's active plan | the ServiceCue view it points at |

The third is how you put the rundown under your own objects on one screen instead
of stacking two browser tabs. Add an **Embedded view** object to a custom layout
and point it at a ServiceCue view.

The picker names each view with its kind as New view does (`Stage left (ServiceCue)`) and
never offers the view being edited. Under it, **Shows the Band layout · Change** names the
layout the picked ServiceCue view uses, and **Change** opens that view's page at its
**Layout** setting.

The embed shows the rundown only — no back arrow and no layout switcher. Its
header (plan title, countdown, clock) is off by default, since a layout usually
has its own; turn it on per object. **Show the view's header** and **Follow the live
item** appear only when the picked view is a ServiceCue view, since they act on nothing
else; their saved values wait if it is switched to another kind and apply again if it
is switched back.

**Follow the live item** (on by default) scrolls the rundown to keep Planning
Center's live item centred, as the page does, so a plan longer than the box does not
need anyone to walk over and touch the display. It only ever scrolls the embed itself, never
the layout around it. Turn it off for a box deliberately parked on the top of the
plan — a pre-service checklist, or one only tall enough for a row or two.

**Font size** is the object's own, and starts at the size the ServiceCue page
renders at so the two match. Reach for it when a dense layout needs more rows
on screen: row height is driven mostly by how many columns are shown, because
notes wrap inside narrow ones. Choosing a smaller layout in the ServiceCue view's
**Layout** gains far more rows than shrinking the type does.

An **Embedded view** object can point at any view, including one holding a custom
layout of its own — nested up to three deep, and a view cannot embed itself; a
tile that would loop draws a notice instead. See
[Multiviews](../reference/layout-editor.md#multiviews) for building a wall of
such tiles. Within one layout, a **container** is still how you group objects so
they move and resize together — it has nothing to do with embedding another
view.

## Layouts

A layout is a set of columns — Audio, Video, Lighting, and so on. Layouts are
global: define one and it works across every service type.

They are edited on the **ServiceCue layouts** page (`/servicecue/presets`), reached
from **Edit layouts** on the launcher, with **ServiceCue** lit in the sidebar and a
link back to it above the title. The page holds, in order: **Landing page**, a row
saying what it holds (the service types it shows), open while no type is ticked and
shut once one is; a notice when some category is in no role (see
[Category roles](#category-roles)); **Layouts**; **Category roles**; and a line,
**Public link**, saying whether the page is publishing, with a **Settings in Advanced**
link to where it is set up. `/servicecue/presets#landing` opens the Landing page row,
and keeps opening it on reload.

A saved layout or role reaches every open ServiceCue screen, rundown page and launcher at
once, without a reload: the server announces the save on the shared event stream
(`servicecue:lists`, no contents on it) and each page reads both lists again. A read that
failed is retried every minute until it succeeds (in the building; the public page reads when
the Worker says a document changed), and a failure is a line on
[the log](../ops/updates-and-logs.md) tagged `[servicecue]`; the screen says so on itself
while it has no list to fall back on. The rundown itself is read every minute.

**Landing page** opens to a tick box per service type (without Planning Center it says only
to connect it, with a link to Integrations). Only the ticked types appear on
the landing page, each with the layouts in the page's order, then All columns; the first
layout is a type's default there. They are stored in Planning Center's order, whatever
order they were ticked in. A ticked type Planning Center no longer lists (deleted or hidden
there) stays saved and is listed last, ticked, by its id and "(not in Planning Center)"; unticking it
removes it. That is only said once Planning Center has answered with its list, never while it
is loading or when it could not be read. The preview starts on the first ticked type that is
listed, else Planning Center's first. If the list could not be read, it starts on
the first ticked type.

Each layout is a card, in the landing page's order. Shut, a card shows its name and
every column it draws, in order (`Clock · Time · Item · Audio · Band · Max SPL`); one
card is open at a time. Open, its header holds the name, **Duplicate**, **Delete** and a
button to shut it, and under that:

| Row | What it sets |
|---|---|
| **Columns** | Every column the layout draws, in rundown order: **Clock** and **Time**, pinned before Item; **Item**, always drawn and locked; the layout's roles; **Max SPL**, pinned last. Clock, Time, Max SPL and each role have an X, which moves the column to the row below |
| **Not in this layout** | Every role the layout does not show, and Clock, Time and Max SPL when they are off. Click a chip to add it: a role goes on the end, a fixed column goes to its place. Or drag it to a spot in the row. A role with no categories yet is listed greyed, marked **No categories yet**, and cannot be clicked or dragged: a column for it would draw nothing |
| **Under the title** | **Song key**, **BPM**, **Time signature**, **Arrangement** and **Item notes**, each a toggle saying whether it is on |
| **Footer** | **Total time** |
| **Row color** | See [Row colors](#row-colors) |

Below them is a preview of the layout against the plan of the service type picked in
**Preview with** (one choice for the whole page), at most 260px tall and scrolling inside.
It redraws as the rows change. A role with no category in the previewed type draws no
column there, and a line under the preview says which.

The card ends in its **Address**, `/servicecue/<service type>/<layout>`, with a **Copy**
button, and **Used by:** the ServiceCue views set to it, in the order Screens lists them
(the Delete confirm names the same ones), or "no views yet". The address uses the
service type in **Preview with**, and **Copy** puts the full address on the clipboard,
falling back to a hidden text field on plain HTTP. A copy that fails shows an error and writes a `[servicecue]` line. Like every screen link, it starts
with the Public address when one is set, and otherwise with the address this browser
is using. Without Planning Center
the address shows `<service type>` and **Copy** is off.

Clock, Time, Max SPL and Item keep their places; only roles move. Role columns move by
dragging their grip along the row; a role column dragged onto **Not in this layout**
leaves the layout. Layout cards move the same way, by the grip on their header, and so
do a role's categories (see below). Every drag works with a mouse, by touch, and from
the keyboard: focus a grip, press Space, move with the arrow keys, and press Space to
drop it there, or Escape to put it back. The keyboard redraws the list, the summary and
the preview at each step and saves once, on the drop. A pointer drag shows an accent
line where the item will land; Escape cancels it. Each move, add and delete is announced
to a screen reader.

**New layout** adds "Layout 1", "Layout 2" and so on (the first free number), open, with
its name selected: Clock, Time and Item, no roles, and Max SPL off. **Duplicate** adds a
copy right after the original, named "Audio copy" (then "Audio copy 2" and so on), with
every column and setting of the original and an address of its own. With no layouts at
all, the section says that every screen and the landing page show All columns until
there is one, beside **New layout**.

A layout's address is its **slug**, the last part of `/servicecue/weekend/audio`.
The slug is taken from the name when the layout is created and kept through a rename,
so a tablet or display pinned to the address keeps its page. A layout made with **New
layout** or **Duplicate** keeps the name the page gave it until it is renamed, and its
first rename moves its slug to the new name; after that the slug is fixed. An address
pinned to such a layout before that first rename therefore stops finding it and shows
the notice below.

A layout saved before slugs existed, when the rundown looked layouts up by name, keeps
the address that opened it then. Of two whose names give the same slug the first in
order kept it, so it keeps the bare slug, and the other gets a suffix no address used
(`audio-3`, when a layout called "Audio 2" holds `audio-2`). Two layouts never share a
slug. A name with no ASCII letter or digit ("Звук") is addressed as `x`, then `x-2`
and so on. An address that names no layout, because it was deleted or mistyped, shows
`Layout "name" not found. Showing All columns.` above the All columns it falls back to.

Layout names must differ, ignoring case and punctuation, in any script ("Звук" and
"Свет" are two names). The server refuses a save that adds or changes a name another
layout already has (and a blank name, and "All columns") with a 400 and the reason,
which the editor shows under the name field, and the old name stays; the refusal is on
a `[servicecue]` log line. An install that already holds two layouts with one name can
still be edited until one of them is renamed. A layout arriving in a view or plan export
whose name is taken here is imported as "Audio 2" (the first free number), and the
import report says so; it keeps its slug from the file unless a layout here already uses
it. An imported layout is held to the limits a save is: a name past 200 characters is
cut, an over-long slug or accent and any column past 500 characters are dropped, the
columns cut to 200, and a layout whose id is past 200 characters, or one past the 200
layouts the list holds, is left out. The import report names each, and so does one
`[servicecue]` log line; nothing else in the file is refused for it.

A name is saved when you leave the field or press Enter, not on each keystroke; Escape
puts the saved name back. Every other change saves when it is made. Saves go one at a
time, each applied to the list as the last one left it, so a change made while another
is still saving is not lost, and a refused change is dropped without undoing the ones
after it. Deleting a layout asks first and names the views whose **Layout** setting uses
it, which go back to All columns, or says no screen uses it. A tablet that opened the
layout's address directly is not a view, so the confirm cannot name it; it says such a
tablet shows All columns too.

![The ServiceCue page for a Weekend plan with the Audio layout](../images/servicecue-rundown.png)

**Max SPL** is off until it is added: a last column with each item's loudest reading
from Smaart (`98 dB`, or a dash where none was recorded), which only means something
while Smaart is connected. Clock, Time and the toggles under the title and in the footer
are on until switched off, so a layout saved before one of them existed shows it.

The Item column reads, under the title, `Key E · 128 BPM · 4/4 · Main Arrangement`:
the key chosen on the plan item, then the BPM, time signature and name of its song
arrangement in Planning Center. Anything the arrangement does not set is left out.
That line is drawn in the Branding accent lifted toward white, so it stays legible
on the dark display whatever accent is chosen. Item notes sit below it in the same
size and full white as the department note columns. The Clock and Time columns
draw at 82% white; column labels, section rows and the total-time footer stay
dimmer so the content is the brightest thing on screen.

A rundown whose layouts or category roles cannot be read says so above the
table: without the layouts it shows all columns, and without the roles it shows
no note columns, until they load. A display keeps the last layouts it read
through a later failure and says nothing, since what it shows is still right.
The plan works the same way: one that cannot be read says so while there is
nothing to show yet, and a later failure keeps the last plan on screen — as
long as it is still the plan being asked for. Switching service type or plan
drops the previous one immediately, so a failed read for the new one shows the
failure rather than the old plan under a title that no longer matches it. Each
failure is on a `[servicecue]` line on the server log.

## Category roles

Planning Center note categories are defined per service type, and the names drift
— one church might have `Audio` on some types and `Audio/Visual` on others, plus
case and spelling variants of the same department.

A **role** is a named, ordered set of those category names:

```
Audio    →  Audio, Audio/Visual
Guitars  →  AG, EG, EG 1 (Lead)
```

Layout columns reference roles rather than raw category names, so one layout
works everywhere.

**Resolution:** the role's non-empty members, joined in order. If the first member
has no note the next one shows; if several do, they merge. Member order is the
priority, and you can reorder it.

A role whose members a service type doesn't define is hidden rather than shown as
an empty column.

**All columns** is every role, then one column for each note category of that service
type that is in no role, named as Planning Center names it and in Planning Center's
order. A department whose category was added this week therefore shows without anyone
making a role first. No role is created for it; a named layout shows only the roles it
chose, so the category stays out of those until it is in a role and the layout picks it.
Until the roles have been read (or when they cannot be), nothing is appended, since no
category can be said to be in no role. The rundown pages, ServiceCue displays and the
public page all draw columns the same way. A rundown whose categories Planning Center
cannot be asked for still answers with its items and the columns they use, in the order
last read (after a restart, the order the items use them); the server says so once per
outage as `[pco]`, and holds a failed read 30 seconds before asking again.

**Managing them:** the **Category roles** section of the ServiceCue layouts page, which is
there whether or not a layout exists. Each role shows its name (saved when you leave the
field or press Enter), how many layouts use it, and its categories in priority order. Drag
a category's grip to reorder them, as with layouts; its X takes it out of the role.
A role with no categories carries a **Can't be added to a layout** tag until it has one. A
role already in a layout stays there if it later loses its categories; it draws nothing
until a category returns.
**+ Add category** lists every service type's categories, grouped by type, and says when
one is already in another role; the types off the landing page are read from Planning
Center the first time such a list is opened, one at a time, and one that cannot be read
is named. **+ New role** adds a role called "New role", with its name selected to
type over. Deleting a role asks first, naming the layouts it is a column in, which lose
that column, any that tint rows by it, which stop, and its categories, which go back to
being in no role.

Two diagnostics flag problems you would otherwise notice only by absence:

- **Categories in no role** lists every category on the landing page's service types that
  no role has, each with the types it comes from. No named layout can show one; All
  columns does. Each has a **+** that makes a role for it alone, and **Make a role for
  each** makes one for all of them. While any exist and at least one role does, a notice
  at the top of the page names them and their service types, and offers the same action.
  A landing-page type whose categories Planning Center cannot be asked for is named in a
  line there instead, saying the page can't tell which categories are in no role; it is
  never read as "none", and is logged as `[pco]` on the server and `[servicecue]` in the browser.
- Categories in more than one role are named under the roles: which column shows the
  note is ambiguous, since two would claim it.

**Make a role for each** asks the server once per landing-page service type, one type at a
time, to add a role for each of that type's categories that no role covers. Each new role
is named after its category and contains only it; a type that fails is named on the page,
and the others still go ahead. The server writes a `[servicecue]` log line for each type:
the roles it made, or why it made none (every category already in a role, or Planning
Center listing none for that type, which is what an install without Planning Center
connected sees), or that Planning Center could not be read.

On a first run, with no roles at all, the section lists the landing page's categories, each
with its service types, and **Make a role for each** is its main action, beside **+ New
role**. Merging is always your call — automatic keyword matching guesses badly, and a
wrong merge hides a department's notes with no visible cause — so rename the new roles and
move the categories that mean the same thing into one.

## Row colors

Each layout picks one source for its row color, under **Row color**:

| | Rows tinted by |
|---|---|
| **From PCO** (default) | Planning Center's own item colors — song, header, media, custom types |
| **By column** | a category role you choose, wherever it has a note on the item |
| **None** | nothing |

A running item always outranks the tint.

**From PCO** remaps rather than copying: PCO's swatches are pale pastels made for a
white table and would read as near-white on a dark panel, so each hue maps to a
color chosen for a dark surface. Add a color in PCO and rows follow within
fifteen minutes, including new custom item types.

**By column** picks from the category roles, not only the columns this layout
shows — "Lighting has a cue here" is useful to a stage manager without showing the
cue text. A role with no categories yet is listed but cannot be picked. Colors are
assigned from the role's name and are not configurable, since Planning Center has
no color for a note category.

## Plan switcher

A ServiceCue page opens on the plan the app follows for its service type: the
app's own plan when the page is for the type the app is on, otherwise the
nearest upcoming one. The header carries **‹ plan ▾ ›** after the plan's title to
look at another plan of the same type. The arrows step through that type's plans
in date order and stop at the ends; the menu lists them with their dates and
times, the one on screen selected and the followed one marked when that is known
(always on the plan being followed; otherwise only for the service type the app is
on). It is the same
list, and the same stepping, as the plan switcher on the Mic slots page, so it
covers the next two months and the last week.

It moves **this page only**. The Plan page, and so every display, stays on the
plan the app follows; nothing here changes it.

A badge says which you are looking at. **Following** (green) is the plan the page
would open on with no choice made. **Browsing** (amber) is any other plan, with a
**Back to live** button beside it. The live highlight, the Live badge and the
Remaining and Over timer belong to the app's own plan alone. Any other plan, one
you are browsing or the next plan of a service type the app is not on, shows its
own **Starts in** countdown instead, and none once it has started. Planning
Center's live position never moves a page that is browsing.

Live parked on an item past the plan's **SERVICE END** header is a service that
has ended, as it is to the recorders: the Live badge and the Remaining and Over
timer go, and the live highlight stays on the item Live sits on.

The top of the menu takes a pasted Planning Center plan link
(`…/plans/<id>`, with or without a trailing `/live` or `/edit`): Enter opens that
plan. A link to a plan of another service type opens that type's page on it.
Planning Center's plan address names no service type, so which type owns a plan is
found in the plan list above; a plan of another type that is older than a week, or
further out than the list reaches, is not found there and is reported as not being
one of this type's plans. The long form, `…/service_types/<id>/plans/<id>`, names
its type and always resolves.

The choice is kept in the address as `?plan=<id>`, so a refresh or a copied link
stays on the plan, and so does changing the layout; no `?plan=` means following. A plan the page cannot find
says so in place of the rundown, with Back to live in reach, and a
[servicecue] line on [`/log`](../ops/updates-and-logs.md) names it. A plan list that
could not be read says so under the header and leaves the arrows off; the page
keeps following its own plan. With Planning Center not connected the switcher is
absent.

## Text size

The ServiceCue page's header carries **A−**, a percentage and **A+**. The buttons
step the rundown's text in 5-point increments between 50% and 300%, the same step as a
screen's Text size; from a size that is not a multiple of five they land on the next one
in the direction pressed (137% goes to 140% with A+ and 135% with A−). A caption under the
control, **This browser only**, says where the size is kept. Click the percentage to type a size:
Enter or leaving the field applies it, Escape puts the old one back, a decimal is
rounded, a number outside 50–300 is held to the nearest end, and text that is not
a number changes nothing.

It scales the rundown — every column, the clock and the item details — and not the
header, which stays the size it is. A bigger size leaves the rundown less width to
work with, so it picks its shape from that width, as it does for a narrower screen:
a 1100px screen at 150% lays out as 733px and drops the Clock column, and at 200%
it becomes stacked blocks. Above 100% the rundown also stops shrinking its type to
fit a layout with many columns, since that would undo the size chosen; use fewer
columns or a smaller size for a dense layout. Browsers without CSS `zoom` (Firefox before 126)
ignore the setting.

The page remembers its own size in that browser. A display's size is kept by the
server, per display, so a booth laptop at 100% does not resize a display across
the room, the display's preview on the Screens page draws the same size the
display does, and a replacement device shows the size without being set up again.

A display's size is set on the Screens page, as the screen's **Text size** (50–300%,
in steps of 5), or from its link with `?text=<percent>`
(`/display-1?text=150`, held to the same 50–300 range): the size applies at once
and the server keeps it, so the link only has to be opened with it once, and a
link opened with the size the server already holds changes nothing. A display the
server holds no size for, whose device remembered one before the server did, hands
it over the first time it loads. If the server cannot save the size the display
still shows it until the next load, and the failure is on [`/log`](../ops/updates-and-logs.md)
as a `[servicecue]` line. `?text=` also
works on a ServiceCue page, and wins over what that page remembered; a size
then set with **A−** or **A+** is written back into the address's `?text=`
(replacing it, with no history entry, and leaving every other parameter alone),
so a refresh keeps it. An address with no `?text=` is left without one. An Embedded
view object inside a layout takes neither; it keeps its own font size.

## On the web

ServiceCue can be put on a public address for volunteers who are not on the building's
network: the same pages and links, no login, on a free Cloudflare Workers address you
[deploy yourself](../ops/servicecue-on-the-web.md). **Anyone with the link can read
everything it shows, plan notes included,** and running it is
[at your own risk](../ops/servicecue-on-the-web.md#at-your-own-risk). The page is ServiceCue with nothing to edit
(no **Edit layouts** link), a bar saying **Not updating** when the church has sent
nothing for two minutes, and a reload, once, of a page left open when the public page is
updated. Its link is the page's address with `/servicecue` on the end, and
`/servicecue/weekend/audio`, `?plan=` and `?text=` work on it as they do here.

The public page runs the copy of ServiceCue it was deployed with. One deployed before
layouts had stored slugs still finds a layout by its current name, so a renamed
layout's old address shows All columns there, and its All columns does not add the
categories in no role. Updating the page (**Keep the page up to date**, or a redeploy)
brings it in line.

The server sends; nothing on the internet connects to it. **Settings → Advanced → Public link**
(`/settings/advanced/public-link`) is where it is switched on: the page's address, the publishing token set on it, and the link
to hand out. Under **Cloudflare connection**, **Keep the page up to date** gives the server a
Cloudflare account ID and API token so it updates the public page itself after each update
([how](../ops/servicecue-on-the-web.md#keeping-it-up-to-date)). The page holds copies of what is sent and nothing else: no Planning Center
access, no settings, no network addresses. The card's **Setup guide** link opens the
[deploy guide](../ops/servicecue-on-the-web.md); what the server and the page say to each
other is in the [publishing protocol](../reference/servicecue-publishing.md).

The card opens with one line, above the switch and in every state: **Every note on these
plans is public to anyone with the link.** It has four states:

| | |
|---|---|
| **Off** | The page address and the publishing token, and a switch that stays off until both are filled in and the token is one the server will take: at least 32 characters once trimmed, printable ASCII with no spaces. A line under the fields counts what is typed ("The token needs at least 32 characters (12 so far).") and turns to "The token is long enough." at 32. Switching it on asks the page first, so a wrong address or token is said on the card and nothing is switched on. **Or make one here** takes the Cloudflare account ID and API token instead, and **Generate token** has the server make the token, set it on the page and save it, never showing it ([how](../ops/servicecue-on-the-web.md#set-it-up)) |
| **Publishing** | The link, with **Copy** and a **QR code** to print (dark on white in either theme), how long ago the page last accepted something, how many service types, layouts and upcoming plans (those dated today or later; last week's are on the page but not counted) it holds, and what the public sees. **Cloudflare connection** opens the address and token to change them, and **Generate new token**, which replaces the token on the page and here at once ([rotating it](../ops/servicecue-on-the-web.md#rotating-the-token-and-taking-it-down)) |
| **Not reaching the page** | The same, and why. The card names the cause: the token was refused, a rule on the Cloudflare account blocked this server, the page is limiting requests, the page has no token of its own, another server error, an address that is not the ServiceCue page, a redirect (never followed), no answer, something on the network intercepting the connection (a firewall or web filter presenting its own certificate), or a page that speaks another protocol version. The connection fields open themselves when the fix is in them |
| **Can't read Planning Center** | The page is reached, but a read of the service types, the plan list or a rundown failed, so the page gets no new rundowns and keeps what it last received. The card gives the reason the server logged and links to **Integrations**, where the credentials are. While the page is not reached either, the pill says that, and both notes show. A ticked service type Planning Center no longer lists, and answers 404 for, is not a failed read: a note names it and links to **Landing page** to untick it, and the other types publish as before |

What the public sees is what ServiceCue shows here:

- the service types ticked under **Landing page**, and no others, with every
  layout and **All columns**
- the rundown each of those types opens on, and every plan of theirs in the plan
  switcher, from the last 7 days through the next 60 days: last week's rundowns stay
  public for up to 7 days. A type that opens on a plan the switcher does not offer
  (its next plan is more than 60 days out) has no rundown on the page until it does:
  the page says the service has not been sent yet
- the live position and the SPL peaks, for the plan the page offers and only that one.
  Of the live position that is the current item's id, label and length, the countdown
  target, the mode, whether Live has passed the plan's **SERVICE END** header, and the
  clock; of the SPL recording, each item's id and peak. While
  nothing on the landing page is live or recording they are `null`
- the brand logo, the empty slot image and the accent color, the hour cycle and the time zone the app's clocks
  run in (the configured zone, or the server's own while none is set, so the page's
  clocks never fall back to the visitor's zone)

Editing stays in the building: **Edit layouts** and the operator's landing
page are not on the public page.

### How it sends

| What | How often |
|---|---|
| The layouts, category roles and landing page settings | Every minute, and an edit is sent within a second or so. A document is sent only when its text changed, or when a send of it got no answer |
| The service types, the plan list and the rundown each type opens on | Every minute from the app's own Planning Center cache while a [service window](../ops/reliability.md) is open or none is known; once an hour outside one, and at once after an edit to the landing page |
| The other plans in the switcher | One at a time, 2 seconds apart, each read again at most every 15 minutes in a window and every 4 hours outside one |
| The public state, the live position and the SPL peaks | As the app's own live updates happen, at most once a second each, and not again while only the clock moved. The page stores each as the document it belongs to, so none is sent twice |
| A heartbeat | On first contact, then every 30 seconds, so the page can tell a quiet service from a server that has stopped sending |
| What to keep | The server tells the page which documents and images it should hold, and the page deletes the rest: that is how a service type taken off the landing page, or a plan that has gone by, leaves the public page. It is sent once the landing page settings and the plan list have been read this run, and again only when the list changed, the last one got no answer, or the page holds, or may hold, something not on it. It also waits while a service type's plan list was read only in part and this run knows none of its plans (a restart during a partial Planning Center outage), so the plans the page holds for it stay |
| What the page holds | Every 5 minutes the page is asked, and anything it lost (a redeploy that changed its storage) is sent again |

Every Planning Center read goes through the same request gate and cache as the rest
of the app. While that gate reports tight rate-limit headroom the refresh waits.
The gate is first come, first served, so a live read that falls due during a refresh
waits behind its requests for a moment.

### When the page does not answer

Each request that fails waits 5 seconds before it is tried again, then 10, doubling
to 5 minutes, counted for that request alone: a heartbeat that gets through in
between does not reset it. The page keeps the last copy it was sent. The problem
ends when the request that failed goes through, or a full pass finds nothing
failing; the server then sends what changed meanwhile.

A request that got no answer (a timeout, a dropped connection) or a 5xx may have
been stored all the same, so the server takes it as neither sent nor not sent. A
document or a live update goes again whatever it says, the text it had before
included, and a rundown is read again at once rather than when it is next due; a
document or image the page may hold and no longer should is a reason to send the
list of what to keep; and a list of what to keep with no answer goes again, with
whatever it may have removed sent again if it is still wanted. A page that took a
change and lost its answer therefore never shows it after the source changes back.

| The page answered | The card says | Then |
|---|---|---|
| 401 | The token does not match the page's | Sending stops until the address or token changes |
| 403 | A rule on the Cloudflare account (a firewall or Access) blocked this server | Sending stops until the connection is saved again |
| 404 or another 4xx to the first request | The address is not the ServiceCue page | Sending stops until the address changes |
| 429, or a 5xx | The page is limiting requests, or had a problem of its own | Tried again, as above |
| 503 to the first request | The page has no token of its own, or one under 32 characters | Tried again, as above |
| A redirect, or no answer | The address redirects, or could not be reached | Tried again, as above |

A 4xx for one document, image or frame (too large, an unknown key) says nothing
against the page: that one thing is skipped until it changes, or until the page is
deployed from this server, which sends it again. One refused in the two minutes after
that deploy, while the old Worker may still answer, is tried again. A page that comes and
goes within two minutes is one outage in the log, not one per flap.

### The token and switching off

The publishing token is kept encrypted in `secrets.bin`, beside the address it was
saved for. It is never sent back to the browser, never logged, and not in a
[config backup](../ops/reliability.md#where-your-data-lives), which carries the
page's address and the switch only. It has to be at least 32 characters of printable
ASCII with no space: the page treats a shorter secret as not set and answers 503 to
every request, so a shorter one is refused where it is entered. It can be at most 512
characters, since it travels in a header on every push. Changing the address
needs a token for the new one, typed or made with **Generate token**, and a saved token is never sent to an address it was
not saved for.

The address has to start with `https://`. For development, `http://localhost` and
`http://127.0.0.1` are accepted when the server is started with
`STAGE_UTILITY_PUBLISH_ALLOW_LOCAL=1`, for a page run on this machine; without it an
address cannot name the server's own machine. A redirect from the page is never followed,
so the token cannot be sent to wherever one points.

Switching the card off, or moving it to another address, asks the page that was left
to drop what this server sent it. If it cannot be asked, or this server has no token
for it any more, the card says the page may still show the last rundown it was sent.
Restarting the server leaves the page's copy alone.

Published [stage plots](stageplots.md#publishing) are not part of that copy: they stay
on the page, each under its venue's link, until the venue is unpublished in the stage
plots editor, and switching the card off does not touch them. Moving the card to another
address moves them too, each under a new link, and removes them from the old page with
its token. Stage plots keep using the saved address and token whether or not the switch
is on.

Each of these is on [`/log`](../ops/updates-and-logs.md) as a `[publish]` line; making a new publishing token logs each step on `[servicecue]`.

## On different screens

ServiceCue renders on stage panels, laptops and phones, and changes shape rather
than centring a fixed column:

| Width | Shape |
|---|---|
| under 640 | stacked blocks, each column labelled |
| 640–1024 | table without the clock column |
| over 1024 | every column, full width |

The page's header makes room for the switcher and the text-size control on a
narrow screen: below 1100px the clock is dropped (the Remaining and Over timer
stays), the plan title shortens, and below what still fits the bar wraps onto a
second line.

# Baptisms

An operator page at `/baptism`. It opens in
**grouped** mode — every testimony first, then everyone baptized in turn across
the songs that follow — because that is how a baptism service runs here: the
testimonies happen inside one plan item (typically "Baptism Stories"), then
people are baptized one at a time while the room sings. **Per-person** (a
testimony immediately followed by that person's baptism, repeated for each
person) is still there, picked with the Workflow toggle on the page; the toggle
only responds while the session is idle, so a mode can't be changed out from
under a session already running — and the choice persists: it is part of the
idle state saved to disk, so the next launch reopens in whatever mode was last
left. Only a data directory with nothing saved yet — or a saved state old
enough to predate the mode field at all — has no such state to read, and opens
in **grouped**; that fallback (`baptismDefaultMode`) has no setting screen of
its own, so it changes only if someone edits the settings file directly.

Sessions are named by service and cross-linked into Service History with
per-person splits and averages. A **Timer** layout object set to the Baptism
source puts the live count and timer on a display ([Widgets](../reference/widgets.md#text--time)).

## Header and figures

The header stays visible while the page scrolls: the title **Baptisms**, a
green **recording** pill whenever the session isn't idle — running, paused, or
armed and waiting for the first person — and a line naming the service and
date, or "No session running" before a first session, or "Session finished"
once one has closed. **Copy report** copies a plain-text summary of the
current or just-finished session to the clipboard; **Export** downloads every
baptism ever recorded as an `.xlsx` workbook (the same multi-sheet export
History uses, scoped to the baptisms sheet).

Six figures sit under the title — **Baptized**, **Timed**, **Wall clock**,
**Not counted**, **Avg testimony**, **Avg baptism** — customizable like every
figure strip in the app, all six shown by default. Hovering a segment on the
Session chart below replaces them with that segment's own person, phase,
duration and boundary times until the pointer moves on.

A nav under the strip jumps to **Timer**, **Session**, **People**, **Past
sessions** and **Trends**, highlighting whichever one is on screen.

## The Session chart

Beneath the timer, a **Session** card draws the whole session as two lanes on
one time axis: the timer lane (every testimony and baptism, oldest first) over
the plan lane (the plan items live while it ran). Stretches the timer lane does
not cover — the armed wait for the first person, an explicit pause, the walk to
the water — are drawn as gaps reading "not counted", never hidden. Putting the
plan on the same axis is what answers *how much of the song set did the
baptisms take*: the dunks spread across several songs, and no single lane can
say that on its own. Hover a segment for its person, phase, duration and
boundary times on the header's stat strip.

The chart is live while a session is running, refetching only on the timer's
own presses rather than on a timer; a finished session's own recorded window
stands in for "now" at the right edge. Before a first session it says so
rather than drawing nothing unexplained; if the timer is running with no PCO
service open, it says that instead — this session's presses are not being
archived, so there is nothing for the chart to ever draw for it. One with no
raw rows recorded for it (an older session, or one the archive never saw)
says that instead of drawing an empty lane.

## People, Past sessions and Trends

Below the Session chart, a **People** card lists everyone timed in the current
(or just-finished) session — a number, testimony, baptism and total, plus a
split bar showing how much of each person's time was testimony versus baptism.
In grouped mode, someone who has testified but has not yet been baptized shows
a dash under Baptism rather than `0:00`, which would otherwise claim a baptism
that has not happened yet took no time.

![Baptisms: past sessions with their counts and times, and the trends across recent baptism services](../images/baptisms-sessions.png)

A **Past sessions** card lists every finished session, newest first: the
service and date, then how many were baptized, the average testimony and
baptism length, and the total. An average whose own group never happened at
all — a grouped Finish during the testimonies, before anyone reached the
water — shows a dash rather than "0:00", the same rule the People card and
Copy report apply. Each row with a known service links to that service's page
in Service History; a session recorded before that link existed has no
service key to link with, and renders without one rather than a broken link.
Delete removes a session after confirming — its raw rows in `baptism.csv` are
untouched, so **Rebuild from raw** can bring it back (see Recovery, below).

A **Trends** card averages the last eight services against the eight before
them, across four figures: baptized per service, average testimony, average
baptism, and the whole segment's wall-clock length — what a planner budgets
for next week, since it includes the walk to the water and every gap the
timer lane draws as "not counted". Sessions sharing the same service (a
reset-and-restart, or a kids' group and an adults' group both finished the
same Sunday) count as one service, not two, so a service's own total is never
split across two half-weighted points. Below three prior services to compare
against, a tile shows its figure with no change against it, rather than a
percentage or a delta computed from too little history to mean anything.

## Starting from the plan

The timer can start itself, since the two ends of a baptism differ:

- **Testimonies** happen during an item named the same thing every week, so a
  **keyword** finds it, matched on this same page. Off by default.
- **Baptisms** happen during whichever songs are on that week, so no keyword can
  find them. Bind that end **to an item on the plan**, on the same page.

Binding both ends is also more accurate than a manual button. Between testimonies
and baptisms there are usually several minutes of vows and prayer; started from the
item the baptisms actually happen during, that gap belongs to neither phase.

Auto-start only moves forward — idle → testimonies → baptisms. It never restarts
and never fires into a phase already running, so a re-fired item or a plan re-sync
cannot wipe a session underway. The operator page shows which item started it,
with reset one tap away.

It also reports only a transition that actually happened. Arming the baptisms
only means something in grouped mode; a baptism item going live while the timer
is in per-person mode — where there is no grouped baptism section to enter —
changes nothing, and says why (see Logging, below) rather than doing nothing
silently. An item whose trigger could not be honored is not treated as settled,
so a later tick tries it again once the operator switches the mode — PCO can sit
on one song for minutes, and only a retry lets the fix actually take.

**It leaves itself alone on ordinary weeks.** Neither trigger can fire without
something to fire on: the keyword only matches an item that exists, and per-plan
bindings only exist on plans you set them on. So the setting can stay on all year.

Keep the keyword specific — plain "baptism" would catch a "Baptism class signup"
announcement where "baptism stories" would not. The Baptisms page states, for the
plan currently loaded, which item will start each phase or that nothing will.

## Armed, then running

Grouped only. The baptism phase begins either by pressing **Start baptisms**,
once every testimony is in, or by the bound song going live — and neither one
starts a clock: the phase becomes `baptism`, but nobody's time is counting yet.
The band's intro before the first person steps up would otherwise land on
person 1 alone, every week. While armed, the readout says so directly — the
heading reads **Baptisms · armed**, the clock holds at `0:00`, and the line
under it reads "waiting for the first person to step in" — so a frozen clock
does not read as broken.

The operator's own press ("First person in") starts person 1 without banking
whatever the intro ran. Every person after that runs the same way, from their
own press ("Next person in", then "Last person out" for the last one) to the
next — the walk-up, the words spoken over them, the dunk, and getting out, never
the moment of submersion by itself. There is nothing to pause while armed, so
that button is hidden until the first press.

Every route that steps the timer forward while armed — the panel, a Companion
action, an automation command — starts "First person in" the same way; none of
them skips person 1. Finish while armed still ends the session with nobody
baptized, which is what it is for.

Undo takes back these presses one at a time, latest first. After "First person
in" it returns to armed: person 1's clock is thrown away and everyone who
testified is still waiting, so the next press starts person 1 over. While armed,
it returns to the testimonies, where the last testimony picks up from the time it
had already banked. Undoing "Next person in" or "Last person out" returns to the
person who was being baptized, with their clock starting over from the Undo
press.

## Pause

The clock can stop for the talking between people without that time landing on
anyone. A segment is time already banked plus time since it last resumed, and both
the operator page and the display object read the same fields, so a paused clock
shows the same everywhere.

## Undo

Undo takes back the last press. It never leaves the session broken — there is
always somewhere it can resume from — but the two phases differ in what
survives: a press that lands back in a testimony resumes it from the time
already banked, so it costs nothing; a press that lands back in a baptism, or
in the armed wait before one, discards whatever that segment had counted and
starts it clean — from the Undo press if a clock is now running, from a frozen
`0:00` if it lands in armed. After Finish it reopens the session where Finish
was pressed: the testimony that was running, the person mid-baptism (the same
clean restart), or — in a grouped baptism section nobody had stepped into yet
— the wait for the first person, with no clock running.

## Recovery

Every press on the timer appends a row to `baptism.csv`, the same append-only
file the rest of the archive uses. The in-progress state is saved to
`baptism.json` up to 800ms after a press, and a clean stop, an update's restart
included, saves it first. A session that `baptism.json` loses — a corrupt file,
or a crash between a press and its save — is not gone: **Rebuild from raw**, in
this page's own header or in History's, replays
it from those rows. The header targets the session it is showing, or the most
recent past one if none is; it is disabled, with a reason, while that service
is still recording. The derived record is a cache of what the presses already
said, not the only copy of it. Unlike an item's recorded timing, a baptism
rebuild never replaces what is already stored — see
[Baptisms are merged, never replaced](../data-archive.md#baptisms-are-merged-never-replaced)
for why. See [Data archive](../data-archive.md) for the column list, which
presses are recorded, and what the append-only rule buys the rest of the
archive.

A save that fails says so. If Finish cannot write a session to
`baptism.json`, the Timer card shows a line for it under the readout — that
session's own start time and why — and keeps showing it, through the next
Start and the Workflow toggle too, until that same session saves
successfully. A second session that also fails to save gets its own line
beside the first; a different session saving cleanly clears only its own
line, never another's. **Dismiss** on the note, or **Reset**, clears every
line at once. Past sessions does not list an unsaved session; its rows in
`baptism.csv` still hold it, if a service was open while it ran.

Each line also has its own **Rebuild from raw**, for that session's own
service — never whichever session the page is showing next, which by then may
be a different one. It is disabled, with a reason, while that service is
still recording, and when the session ran with no service open at all (no
raw rows exist to rebuild it from). A rebuild clears that line the moment it
actually writes that session, either by **adding** it — the ordinary case,
since Finish's own failure means the store never had a copy at all — or by
**updating** an existing one, which only happens when a LATER re-Finish (an
Undo followed by another Finish) is the one that failed to save: the store
already holds that session's earlier, now-stale Finish, so the rebuild can
only bring it up to date, never add a second copy. Either way, whichever
route actually wrote it — the note's own button, this page's header, or
History's whole-service Rebuild — clears the line. A rebuild that leaves the
session exactly as the store already had it — unchanged, or the store's own
copy is already newer, or the rows and the store disagree — never clears the
line, because nothing about the store's own record actually changed. A
rebuild that does not find it — the rows never reached a finish (a full or
read-only disk drops that row too, not only the store's own save), a row
could not be read, or the store is already full — says so plainly instead of
the ordinary success message, and the line stays.

## Logging

Failures and skipped auto-start actions are logged under `[baptism]`, so a
Sunday-morning check of the log names the actual problem instead of a blank
timer:

- `auto-start: started testimonies from "…"` / `armed baptisms from "…" — no
  clock runs until the first press` — a keyword or a bound item moved the timer,
  and to where.
- `auto-start: "…" is bound to the testimonies/baptisms but the timer is in
  <mode> mode and stayed in "…" — ignored` — the trigger fired but the timer's
  mode couldn't honor it (see Starting from the plan above); it is retried on
  the next tick rather than being marked done.
- `raw: no service open, session not archived` — an action ran with no service
  recording open, so nothing was written to `baptism.csv` and the action will
  not survive a restart.
- `raw: emit failed: <event> …` — the timer's own state updated, but writing its
  row failed; only the row is missing, not the action.
- `[baptism-timer] persist failed, trying again: …` — the debounced save of the
  in-progress state to `baptism.json` failed, and is tried again every 800 ms
  until `[baptism-timer] saved the timer state after failed writes`; nothing
  reaches the screen for it, since the state in memory is still correct — only
  a restart before a save lands would resume from an older point than the last
  press.
- `[baptism-timer] saving its state failed on the way out: …` or `[baptism-timer]
  saving its state did not finish within 1.5 s; exiting without it` — a stop or
  restart could not save the in-progress state first, so the next start resumes
  from the last save that succeeded.
- `[baptism-timer] session save failed: …` — Finish could not write the session
  to `baptism.json`. The Timer card says so as well (see Recovery, above).
- `[baptism-timer] save failure dismissed: …` — the operator dismissed that
  note, so it is no longer on screen.
- `next: ignored, the restored session has nobody at baptismIndex …` /
  `undo: ignored, the restored session has nobody at baptismIndex 0` /
  `finish: closing with nobody at baptismIndex … — no person-complete row
  recorded` — a press landed on a session that was restored into a shape it
  should never be in; the press did nothing (Finish still closes the session,
  just without a row for whoever was mid-baptism).
- `could not load past sessions: …` — the Past sessions and Trends cards'
  fetch failed; both say so on screen rather than reading as no history.
- `session lane fetch failed for <serviceKey>: …` — the Session chart's timer
  lane could not be fetched; the chart shows its own note rather than reading
  as a session that recorded nothing.
- `plan timeline fetch failed for <serviceKey>: …` — the Session chart's plan
  lane could not be fetched; the chart shows its own note rather than drawing
  an empty plan lane with no explanation.
- `delete session <id> failed: …` — a delete did not reach the server; the row
  is restored and the operator sees a toast rather than a change with no
  explanation.
