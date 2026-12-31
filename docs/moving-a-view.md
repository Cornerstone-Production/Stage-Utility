# Moving a view between installs

Take one layout from one Stage Utility and put it on another — a mobile rig that
needs three layouts from the main install, not a copy of the main install. Or
take a whole service type's setup at once: see [Moving a plan](#moving-a-plan).

For everything at once, use the config snapshot in Settings → Advanced → Data instead.
That replaces the destination's configuration; this adds to it.

## Doing it

**Export.** **Export** in the layout editor's toolbar, with the view open (**Edit
layout** on its card or in its settings). One file downloads.

**Import.** **Import…** beside *New view* on the Screens page, or drop the files on that
button. One file or several: you get one review of what is in them before anything is
written, then one report of what landed.

In the review, untick anything you do not want. A view that comes with something else, a
screen that shows it or a view that embeds it, stays ticked until that is unticked, and says
what it comes with. A view that only a screen brought stays once the screen is unticked, until
it is unticked too. Under the ticks are what else comes along (slot rows, notes, images,
targets), the video feeds with [their switch](#the-video-feeds-they-use), and a closed list of
objects that will need something picked here.

A file that cannot be used (a config snapshot, a [plan file](#moving-a-plan) among others, one
that is damaged) is a row saying why, and the rest import. The files are sent one at a time, in
order, and one that is refused does not stop the next: the report names it under *Not imported*.
When nothing at all comes in, the review stays with the reason. A file the server has not
answered about, in two minutes or because the connection dropped, may still have come in, so the
report heads it *May have come in,
check before importing again*, and the files after it are not sent: they are named under *Not
imported* too. If the running server cannot re-read the views
afterwards, the report says so and asks for a restart before editing them; `/log` has a
`[view-import]` line.

The report names each object that needs something by its own name or its kind, then the
view it is in (*Video, in Camera wall*), with the id it points at under it. It closes
itself: after 10 seconds when nothing is left to do, after 30 when an object needs
something, a video feed needs its login or a pushed one's device its new password, a
friendly link was left off or a message group is not here, and never when anything was
skipped, failed, did not come in or got no answer. It stays open while keyboard
focus is inside it or the pointer has moved on it, and counts on from where it was when
you leave; on a touch screen, a tap on it holds it until a tap elsewhere. **Close** closes
it at once, and so does leaving the Screens page. When it closed with work left or a failure in it,
**Last import**, beside **Import…**, brings the same report back with a fresh
count, also after a trip to the editor. It goes when another import is opened, and with
the page, which is dropped 10 minutes after you leave it.

Imported views are **added**, never merged into existing ones. A view whose name
is taken arrives as `<name> (imported)`; the one you already had is untouched.

## Moving screens

A file can also hold any mix of screens and views: each screen with the view it shows,
each view with what it embeds, and everything carried once however many screens use it.

**Export…**, under the cards on the Screens page, makes one. Tick screens and views: a
ticked screen ticks the view it shows, and a ticked view the views it embeds, and those stay
ticked for as long as something brings them. The panel says what the file will hold and
names the video feeds whose network addresses go in it. When a view has an Embedded screen
widget showing a screen that is not ticked, it offers to tick that one too, so the widget
finds its screen on the other server. Home is not offered. A refused export says why in the
panel. Closing the panel, or leaving the page, while the file is being made gives it up.

| A screen carries | |
|---|---|
| Name, friendly link and view | The name arrives as `<name> (imported)` when it is taken |
| Lock, top bar, HLS, video quality, rotation, text size | As they were set |
| Message groups | By name. A group with exactly that name here is joined; one that is not here is named in the report, never made |

A blackout does not travel, since it is what the screen is doing now, and neither does the
video mode, which belongs to a DeckLink port of the source machine.

Every import makes new screens with new ids and leaves the ones here alone. A friendly
link in use here, wanted by two screens in the file, or equal to one of the app's own
pages is left off its screen, and the report names it. When the screens cannot be saved,
the views stay and the report's `skipped` names the screens.

### The video feeds they use

The file also carries the feeds its Video widgets play: each one's id, name, network
address and user name, never a password. A pull feed with a password stored is marked as needing it.

A login recognised inside an address is taken out, and the feed marked the same way:

- a user name and password before the host
- a `name=value` in the path, query, fragment or an SRT stream id whose name says
  credential: `password`, `pwd`, `pw`, `passphrase`, `token`, `jwt`, `secret`, `signature`,
  a name ending in the word `key`, `auth` or `pass`, and the like
- the user and password of a `publish:` or `read:` SRT stream id

A secret under another name, or written straight into a path, looks like any other part of
an address and stays. Read the addresses in the file before giving it to someone you would
not give the feed to.

An export with a pull feed in it is refused, with the reason in the panel, while the server cannot read its saved
passwords, because the file could not say which feeds need one.

**Bring in the video feeds these views use**, in the import's review, is the switch (`feeds` in
the [API](#api)). It starts on, and the review says under each feed what will become of it.
Nothing here is ever changed by it, a feed included:

| The file's feed | On (`feeds: true`) | Off (`feeds: false`, or left out) |
|---|---|---|
| Is here at the same address, whatever its id | The widgets play that one | The same |
| Has the id of a different feed here | It is added under the next free id, as `<name> (imported)` when the name is taken too, and the widgets follow it | The widgets play the one here |
| Is not here | It is added | The widgets need a feed |

A push feed has no address, so one with the same id and protocol counts as the same feed.
A feed this server cannot take (a user name and password before the host or an SRT
passphrase in an address, a kind of source it does not offer) is left out and named, and the rest land. A file with a password in it is refused,
and so is one whose new feeds would take this server past 200.

The report's `feeds` lists what was added, which feeds here are now played, which need a
password typed in on Video feeds, and which push feeds got a new password for their device.

## Moving a plan

A **plan export** is one service type's whole setup rather than one layout: every
slot board with a layout for that type, the views and layouts showing them, and — by choice —
the patch sheet variant it is assigned to and your saved slot presets. It is per
service type, never per date: a per-plan board is one week's exception keyed by a
Planning Center plan id, and that id means nothing on another machine.

**Export.** **Plan** → **Export plan…**, beside *Active Service Types*.
Pick the type and tick what travels:

| | |
|---|---|
| Views and layouts | Always. Every view showing a board with a layout for this type, plus anything they embed |
| Mic slots | *This type only*, or *every type on those views* — the second is for a destination that runs other types on the same layouts |
| Patch sheet variant | The variant this type is assigned to, per sheet. Off when no sheet assigns one |
| Slot presets | Off by default. They are global, not this type's |
| ServiceCue layouts | Always. The layouts those views use |

The counts beside each row come from the export itself, so what the dialog says
and what the file holds cannot disagree. A service type with no board anywhere
cannot be exported — there would be nothing in the file.

**Import.** The same **Import…** button, with that one file. A plan file is recognised by the
service type on it, and the review adds two decisions:

- **Import as service type.** Which type on *this* machine the boards and the
  patch assignment land under. It starts on the id the file names when this
  machine has it, and on the type this machine is currently running when it does
  not, or, when the list has been read and no longer has that one, on the first type listed. At *every type on those views* scope, only the exported type's board is
  re-keyed; the others land under their own ids. When this machine's types cannot be
  read it says "Couldn’t load the service types." with **Retry**.
- **Keep mine where they clash** / **Replace mine.** Keep is the default.

**Only the patch assignment and the presets can clash.** Imported views always
arrive as new views with new ids, and the boards they show arrive as new boards
with new ids — they never land on top of anything you have. A preset remembers
the board it came from as that board's new id when the board is in the file, and
no board when it is not.

### What the patch section does and does not carry

The **variant** only: a named overlay of endpoint overrides, plus the fact that
this service type uses it. The rig — devices, endpoints, the default patch —
stays behind, for the same reason wireless connections do. A variant is an
overlay on top of whatever the destination's own patch already says.

The sheet is matched by id and then by name, so a destination that built its own
*Analog* sheet still resolves. No match is reported in the import report and is
not fatal: the views and boards are already in by then.

Under **Keep**, a sheet where this type already points at a different variant is
left completely alone — the variant is not even added, because a variant nothing
points at is clutter in the patch editor rather than a useful spare.

Under **Replace** the file's variant lands and the assignment moves onto it. The
import report names the variant the type used before, so an assignment taken off
one of yours is never silent.

## What comes with it

| | |
|---|---|
| The layout, and any view it embeds | An embed whose target is missing renders an error, so dependencies come automatically |
| Slot boards | Every board the view and its widgets show, with its name and column width, and its layout for every service type, not just the active one. A board shown twice is carried once and shared on arrival, as it was. Each arrives as a new board (`<name> (imported)` when the name is taken) |
| ServiceCue layouts | The layouts a ServiceCue view in the file uses. A layout whose id is already here is kept as yours; one whose name is taken arrives as `<name> 2` (the first free number), and the import report says so. One past a layout limit (a name, column or id too long, or past 200 layouts) is cut to fit or left out, and the report says which |
| Notes and checklists | Keyed to their objects, so they follow them |
| Images | Stored by content hash, so a logo you already have is shared, not duplicated. A file holds at most what an import reads (64 MiB less a margin): images that would take it past are left out, largest first, and the import report names each (the server's `/log` has a `[view-export]` line when an export left any out) |
| OSC and RossTalk targets | Name, port and settings, never the host address: it is the source's rig, so a target arrives with no host and the destination sets its own. A target you already have with the same id is kept as yours. An OSC target exported switched off by a release that still sent to it arrives on ([OSC](integrations/osc.md#how-it-works)) |

## What does not, and why

Wireless connections, integration configs, ProPresenter instances, SenSource
zones and Smaart meters stay behind.

Not because they are secret — passwords never leave the machine they were
entered on — but because **the destination has different hardware**. A mobile
deployment runs its own ProPresenter machine, its own Smaart machine and its own
wireless rack, so bringing the source building's connection definitions would
point the new rig at receivers that are not in the room. That is worse than an
unbound object, because it looks configured.

The target of an **Embedded screen** object travels only when that screen is in the same
file: the tile then points at the copy made here. Otherwise it keeps the id it had, so on
the destination it shows whichever screen there has that id, if one does (which need not
be the same screen), and nothing otherwise. Two files are not matched to each other.

A **Video** widget's feed travels only in a file made by `GET /api/outputs/export` (see
[The video feeds they use](#the-video-feeds-they-use)). The layout editor's **Export** and a
plan export carry none, and the widget keeps its feed id. A feed's id comes from the name it
was first given, so a feed on the destination created under the same name plays in its
place; with no such feed the widget shows its offline state until one is chosen. To bring
the feeds along, export them from the Video feeds page and import them on the other server:
they keep their ids, so the widgets find them. See
[Moving feeds between servers](integrations/video-feeds.md#moving-feeds-between-servers).

Objects bound to absent gear, a missing screen or a missing feed **keep their
bindings** and render as unconfigured (a Video widget as offline). Nothing is
silently cleared. The import report lists them by name, grouped by what they
need, and each entry opens the editor for the view holding it. An Embedded screen whose
screen is here, or a Video widget whose feed is, is not listed.

### What resolves anyway

Two kinds of reference survive the trip with nothing to do:

- **Integration status** — `obs`, `reaper` and the rest are fixed names, so the
  object works wherever that integration is configured.
- **The primary ProPresenter instance** — bindings say `default`, meaning
  whichever ProPresenter this server talks to.

**A trick worth knowing:** an SPL meter is identified by
`<device name>::<channel name>`. Name the mobile Smaart machine's device and
channels the same as the main one and those objects resolve on import with
nothing to rebind. This does not work for wireless, whose ids are generated
rather than named.

## The file

Plain JSON, `kind: "stage-utility-view"`, or `"stage-utility-screens"` when it holds a
screen, which a release that cannot import screens refuses by name. A file of views alone
stays the first kind, with its `roots` listed, so those releases still read it. Importing a config snapshot by mistake
is refused by name rather than with a generic error, and the reverse is true
too.

A file is checked whole before anything is written, and one with a section of
the wrong shape is refused with the field named. An OSC or RossTalk target must
carry an id, a name and a config, and the config is held to the rules the target's
own edit form applies (a port is a whole number from 1 to 65535, a RossTalk family
is `carbonite` or `ultrix`). Each view is held to the check a config restore
applies to a stored view (its kind, layout, slot board, ServiceCue layout, NDI
source, flags, calendar lists, surface and layout revision), and each screen to the check a restore
applies to a stored screen (at most 500 of them, each showing a view in the file or none), so the file is refused naming the
view and the field rather than storing a view a later restore would have to clean
or leave out.

Once the views have landed, a later write that fails (the video feeds, the screens, the notes, the ServiceCue
layouts, the OSC or RossTalk targets, the patch variants, the presets) does not
fail the import: it is named in the report's `skipped` and on a `[view-import]`
line, and what did land stays. Importing the file again would add its views a
second time.

Every import writes one `[view-import]` line with what was added, which friendly links were
left off and how many things were skipped; a refused one writes `refused:` and the reason.

It contains no credentials. Passwords live in the encrypted secrets store, which an
export asks only whether a video feed has one. A file with video feeds does hold their
network addresses and user names.

## API

| | | |
|---|---|---|
| GET | `/api/views/:id/export` | The view and its dependencies as one file |
| GET | `/api/outputs/export` | Any mix of screens and views as one file (`?screens=a,b&views=c,d`) |
| GET | `/api/plans/export` | One service type's setup as one file (`?serviceTypeId=&slots=type\|all&patch=1\|0&presets=1\|0`) |
| GET | `/api/plans/export/preview` | What that file would contain, for the dialog's counts (`?serviceTypeId=&slots=type\|all`) |
| POST | `/api/views/import` | Merge a bundle in; returns what landed and what needs rebinding. `{bundle, serviceTypeId?, onClash?}` to land a plan under a chosen type, `include: {screens, views}` to bring in part of a file, `feeds: true` to add its video feeds |
