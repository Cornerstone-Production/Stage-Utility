# Bitfocus Companion

Drives and reads Stage Utility from [Bitfocus Companion](https://bitfocus.io/companion)
— Stream Deck buttons for plan control, view routing and blackout, with feedback
from the live service.

The module is a separate repository:
[companion-module-stageutility-stageutility](https://github.com/Cornerstone-Production/companion-module-stageutility-stageutility).

## How it connects

Companion runs in **both directions**, and they are independent:

| | |
|---|---|
| **In** | the Companion module connects to this app's HTTP/SSE server on port 8788. Nothing to set up here; the row counts the clients attached |
| **Out** | with a host and port filled in, this app can press a named Companion button — for a rule, or for a command called by voice |

The inbound half needs no config and no enable switch. The outbound half is off
until you fill in the host: blank means "we do not dial Companion", and every
outbound path says so rather than guessing at an address.

The module marks its event stream with an `X-Companion-Module` header (or
`?client=companion`). The server counts those streams and reports the total to
the integration manager, which is the count the first card's Status reports.
The inbound half is therefore presence and guidance only — there is nothing to
enable, and Test only reads Companion once a host is filled in below. It carries
**no enable switch** for that reason: the server
listens either way, so a switch would have said "off" while the module went on
connecting and controlling the app. Its row reads **No clients yet** until a
Companion connects, which is a listener at rest rather than a fault, and it is
never counted in the context bar's "N disconnected".

## Setup

**In Companion** — add a connection (search the connection list for **Stage
Utility**) and enter this server's IP and port. No password; the API is LAN-only.

The module's id is `stageutility-stageutility`, and its manifest lists the earlier id
`cornerstone-stageutility` in `legacyIds`. A connection made under the earlier id is
switched to this module in Companion, one connection at a time and by hand; nothing
switches by itself.

The module requires **Companion 4.3.0 or newer**, which is where Companion added
the v2 connection API the module is built against. On anything older it installs
and shows up in the module list, but the connection never starts — Companion
reports "Connection not found or not running" and loads no config, which looks
like a broken download rather than a version mismatch.

**In Stage Utility** — Settings → Integrations → **Bitfocus Companion** is two
cards, one for each direction.

**Companion controls Stage Utility** is the inbound half. It shows the LAN IP and
port split into separate copyable **Host** and **Port** fields, because Companion
takes host and port separately and cannot resolve a DNS name, with a **Copy**
beside each (on plain HTTP, where the browser has no clipboard, the field is
selected for you to copy by hand). Beneath them is **Status**: the number of
Companion clients connected, the health of Companion's own connections from the
hourly check, and the reason a Test failed. There is no switch: the server
listens either way.

**Stage Utility presses Companion buttons** is the outbound half, with the host
and API port below, **Test**, and **Browse buttons**. **Save** and **Discard** are
in the dialog's footer and apply to the two fields, and closing the dialog over
unsaved fields asks first.

### To press Companion buttons from here

| Field | |
|---|---|
| **Companion host** | Companion's IP. Leave blank and nothing outbound happens |
| **API port** | Companion's web and HTTP API port, `8000` by default. Companion's **Settings → Protocols → HTTP** must be on |

**Test** reads Companion's configuration and reports its build, how many buttons
it found and how many of Companion's own connections are healthy — see
[When Companion cannot reach the device](#when-companion-cannot-reach-the-device).
It never presses anything. Its answer appears in the card. It reads the **saved**
host and port, so while the fields hold edits **Test** is off and says to save first. An answer goes as soon as a field is edited, and when Save or Discard lands, so one never sits beside settings it did not run against.

**Browse buttons** opens Companion's pages in the card, read-only, so you can see
what Stage Utility can press and what it will call each button without opening a
rule. One page shows at a time, as a grid of the keys it uses (never fewer than 8
by 4; the keys shrink to fit the card, so the page never scrolls sideways), in Companion's own colours and
with its icons. A button that points at another is drawn as the one it points at,
marked with a small **ref** chip, and a button set to use another button's style is drawn (and listed, and searched) with that style's label, colours and icon, while a press still goes to the button itself. A key's text is drawn as Companion draws it: line breaks kept, its own text size and alignment honoured, and the `$(connection:name)`, `$(custom:name)` and `$(internal:name)` variables in it replaced by their current values, read from Companion for the page on screen only and reused for a few seconds. At most 100 distinct variables on a page are read live (the rest are drawn as written), no more than four reads are ever out at Companion at once however many pages are being viewed, and a value longer than 200 characters is cut and ends in an ellipsis. A variable Companion does not answer for (or answers too slowly, within three seconds) stays as written, and a text layer set to an expression is shown as written, not evaluated. Text that would be the same colour as its background is drawn in black or white so it can be read; page up, page down and page number keys are blank. The keys sit on a grey ground rather than Companion's black, so a key painted black still shows its square. The page
control is a dropdown with a filter that takes a number or any part of a name,
and **‹** and **›** arrows beside it. Pages with no labelled button are left out of
both, because a real install has about a hundred pages and more than half are
empty. Nothing is read from Companion until Browse buttons is pressed (it then reads
**Hide buttons**), and nothing in the grid presses or changes anything. A line under the grid names the key under the pointer or focus in full, with its page, row and column.
Disabled style layers are skipped in the picker, command names and button fingerprints.
If a chain of borrowed styles points to a missing key or a page control, Stage Utility uses the last button it reached.

Everything outbound comes from Companion's own configuration export
(`/int/export/full`), which is unauthenticated **unless the Companion admin has
set a password** — with one set, the button picker says so instead of showing an
empty list.

## Pressing a button

The automation action **Press a Companion button** presses one button at a page,
row and column, exactly as a finger would. Build it on the Automation page
and pick the button from the list rather than typing coordinates; the three
numbers stay visible and editable for a button that is not in the export.

Two things it does not do:

**It reports "dispatched", never "on".** Companion answers the moment it hands
the press to a control. Nothing in the chain reads the projector back, so the log
says what was sent, not what happened.

**One action is one press.** For a sequence, make a Companion button that runs the
sequence and press that. A rule that half-ran a chain would be worse than one that
did nothing.

## Calling a command by name

**Scope: setup and teardown, not for commands during a service.** These are the
things somebody walks in and turns on, and walks out and turns off. Every
imported command carries the condition **no service is live**, which fails closed: it
refuses while a service is running or about to start, and when Planning Center
cannot be read — each with a sentence a voice assistant can read out.

A command is an ordinary automation rule whose trigger is **Called by name**. It has
a `name` in `lower_snake_case`, unique across rules, and runs only when something
calls it:

```
POST /api/cues/<name>
Authorization: Bearer su_...
```

It never fires from anything happening in the building — no state change, no
snapshot, no schedule reaches it.

| Answer | |
|---|---|
| `200` | dispatched. `{ok, detail}`, plus `simulated: true` while the engine is in simulate mode — the call succeeded and nothing reached a device. A command on a pair with a [state variable](#real-state) also carries `state`, and answers `{detail: "already on", skipped: true}` without pressing when the device is already there |
| `202` | this command is set to **Ask twice**. `{confirm, expiresInSec}`; call again within 30 s with `?confirm=<token>`, or in the body. A confirmation is **single use** and lapses after 30 s — replaying one is answered with a fresh confirmation, never a second press |
| `401` | no token, or a revoked one |
| `404` | no command by that name |
| `409` | refused. `{error, reason}`; `error` is a sentence to read out, like *"Sunday Service is live"* |

| `reason` | |
|---|---|
| `service-live` | a service is running (a plan item is live, above the plan's SERVICE END header), or starts within the hour. Carries `plan` when the plan has a title |
| `planning-center-unknown` | Planning Center is configured and cannot be read, so we will not guess. Also on a `[cues]` line in the server log |
| `button-missing` | the Companion button this command presses is not in the export any more. Nothing is pressed — see [When a button moves](#when-a-button-moves) |
| `integration-offline` | a built-in command whose integration is not connected right now: `pco_advance` while Planning Center is down. Nothing is sent. The command is listed with `available: false` meanwhile |
| `condition-not-met` | one of the rule's other conditions did not hold |
| `cooldown` | the command ran within its cooldown |
| `once-per-service` | the command is set to run once per service and already has, this occurrence |
| `disabled` | the rule's own switch is off |
| `disarmed` | automation is disarmed |

Every call, allowed or refused, lands in the automation Activity log with the
calling token's label, and on a `[cues]` line in the server log.

A command name is checked when it is saved, and a rules file is not always something
this app wrote — a restored config archive replaces `automation-rules.json`
whole. At boot, every command the save path would refuse is named on its own line
with the reason, and nothing is removed:

```
[cues] rule "Bad name from a restore" would be refused if you saved it: "__proto___on" is not a usable command name — use lower_snake_case
```

The command still loads and still fires; the line is there so a name that can never
be edited into shape through the editor is visible rather than silent.

### Tokens

Automation → Access → **Calling commands** mints one token per caller. The token is
shown **once** — only a SHA-256 of it is stored — so a lost one is replaced, not
recovered. Revoke them individually, which is why each has a label. Revoking asks
first, and says that whatever calls with that token, Home Assistant included, stops
working.

The same token is required by `POST /api/action/invoke`, and by minting or revoking
a token, for anything that is not a browser request from this server's own pages —
a script or a Companion `generic-http` action calling it needs one. The app's own
pages are unaffected.

**What the token is, and what it is not.** It identifies the caller in the activity
log, and it keeps the call route closed to anything that has not been handed one. It
is not a perimeter: anyone with write access to the app over the LAN can change any
setting, including the command rules and the tokens themselves, as they always could.
The perimeter is the network — do not expose Stage Utility beyond the LAN or
Tailscale. Companion's own HTTP API is unauthenticated in the same way, and the
mitigation there is the same: an ACL on the switch port Companion is on.

### Importing ON/OFF pairs

Automation → **Import from Companion…** finds, per page, buttons whose
labels differ only by a trailing direction word — `ON`/`OFF`,
`Startup`/`Shutdown`, `START`/`STOP` or `Open`/`Closed` (`Open`/`Close` is read
the same way) — and offers each pair as two commands, `<name>_on` and `<name>_off`.
Whichever pair of words the buttons use, the commands are named `_on` and `_off`:
"REC START" and "REC STOP" become `rec_on` and `rec_off`, and "Distribution
Open" and "Distribution Closed" become `distribution_on` and `distribution_off`.

The word is the **trailing word** and the base is everything before it, so a
"Deck 2 START" beside an "Encoder STOP" on one page is two single buttons and
not a pair. `Record`/`Stop` is deliberately not a pair of words: a lone "Stop"
has too many partners. `Open` only pairs when a matching `Closed` or `Close`
shares its base on the same page — a lone "Open" stays a single command, because
what it means on somebody's lighting console is not a guess this should make.

A pair whose buttons drive a utility device — a projector, a television, a smart
plug or bulb, a lighting console, a recorder or stream encoder — is ticked by
default; everything else is offered unticked, because a command that presses it is a
command somebody can say by accident. A camera is not on that list: it is pointed at
things during a service, not turned on before one.

Pairs are matched **within a page**: "Conf TVs ON" on two auditoriums' pages are
different televisions, and crossing them is the kind of mistake found out during
setup. When the same label does appear on two pages, both commands are named after
their page. If a name still clashes, Stage Utility adds a number before it.

The dialog opens on **Pick by page**: choose a page and it is drawn as Companion draws
it, and a click on a key ticks it. Clicking half of an ON/OFF pair ticks both keys,
because it is imported as one switch. A key already imported is marked **imported**
and cannot be ticked, and a key the import does not offer is dimmed. Under the grid,
**Picked** lists everything ticked so far, across pages, each with its own **State**
choice (or **Toggle with state**, for a single button). **All buttons** is the
searchable list described below. Both views are one selection: what is ticked in
one is ticked in the other, **Select all** in the list shows in the grid, and
switching views loses nothing. The Import button counts the same in both.

Each pair row has a **State** column: pick the Companion custom variable that
holds what the device is actually doing, and the generated Home Assistant switch
reports that rather than what it last asked for. See
[Real state](#real-state) — a variable named after the pair (`projectors` or
`projectors_state`) is picked for you.

One **search** field at the top of the dialog filters both sections at once, by
label, page, base and command name — `projectors_off` finds its pair. A section with
nothing left shows *No matches* under its heading rather than disappearing, and
each section's **Select all** and **Clear** act on the rows the search has left
on screen. The counter beside the field says how many of the offered rows match.

Each imported pair becomes two rules with **no service is live** and a three-second
cooldown. They are ordinary rules afterwards — edit, disable or delete them like
any other. Re-running the import skips names that already exist and tells you
which.

### Single buttons

Under the pairs, the same dialog lists **Single buttons** — every other labelled
button, one command each, named after the button's own label. A button with no label
is left out: a command called nothing cannot be called.

**Nothing in this section is ticked for you.** A pair is plainly a thing being
turned on and off; a single button is whatever somebody put on a Companion page,
and a pre-ticked camera shot or playback macro is a command somebody can say by
accident. Use the search at the top of the dialog and tick what you want.
Choosing a **Toggle with state** variable for a row ticks that row, because
picking one is saying you want that button.

They carry the same **no service is live** condition and three-second cooldown as a
pair's halves, and the same page-naming rule applies when the same label is on two
pages. In Home Assistant a single button becomes a `script` rather than a switch —
there is no on and no off to give a switch a state — unless it is a **toggle**.

#### Toggle buttons

A button that is really a **toggle** — one key that turns the thing on and off in
turn, with no OFF partner — is the exception. Imported as a single command it becomes
a `script`, which HomeKit shows as a momentary button that snaps back: every tap
presses the toggle again, and the light ends up whichever way the taps happened to
land.

Give the row a **Toggle with state** variable and it is imported as an ON/OFF
**pair** instead. Both commands press the same button; the variable is what tells the
two directions apart, so `<name>_on` presses when the variable says off — and when
it cannot be read at all — but not when it already says on. `<name>_off` mirrors
it. See [Real state](#real-state). A trailing direction word — `ON`, `OFF`,
`Startup`, `Shutdown`, `START`, `STOP`, `Open`, `Closed`, `Close` or `Toggle` —
comes off the name first:
"Booth Light ON" becomes `booth_light_on` and `booth_light_off`, not
`booth_light_on_off`.

In Companion, set the variable from the button's own toggle branches — a **Set
custom variable** action to `on` in the branch that turns the thing on, and one to
`off` in the branch that turns it off. A button with no variable is a single command
and a `script`.

A toggle already imported is not offered again: the dialog knows its two command
names as well as its own. Importing one whose name is taken creates **neither**
half — a lone `_off` command would carry no variable and would pair itself with
whatever `<name>_on` was already there.

A toggle **needs** the variable. Two commands pointed at one button with nothing bound
generate a switch that reports what it last asked for while the device does the
opposite every other press; the generated YAML carries a `# WARNING` comment on it,
the rule's **State variable** field says so, and the server logs:

```
[cues] pair booth_light presses one button with no state variable
```

### When a button moves

Coordinates are the one thing about a Companion button that does not last.
Somebody drags a button one key over, or inserts a page ahead of it, and a command
built on `p17 r2 c6` presses whatever is there now — Companion answers `204` for
an empty coordinate and a cheerful `200` for the wrong button, so nothing says
so.

So every **Press a Companion button** action stores the button's identity beside
its coordinates: the page's own opaque id, which a renumber does not change, and
the ids of the actions the button runs. A control in Companion has no id of its
own; its actions do, and they travel with the button when it is moved. The label
is stored too and refreshed whenever the button is confirmed.

It is checked on startup, whenever you press **Test** on the Companion
integration, whenever you press **Refresh** in the button picker, and hourly —
always against the same cached configuration export the picker reads, never a
second request. Three outcomes, each a pill on the rule's row on the Automation page:

| | |
|---|---|
| **in place** | the button at those coordinates still runs those actions |
| **moved** | exactly one button on that page runs them, and it is somewhere else. The coordinates are updated, the pill says where it went, and it stays amber until you re-pick the button — the point of it is telling you about a move you did not make |
| **button missing** | none on that page runs them, or more than one does, or the page is gone |

**A missing button refuses.** The command answers `409 button-missing` and presses
nothing; so does the rule firing from any other trigger, and the editor's Test.
It does not fall back to the coordinates and it does not pick the closest label —
a command that presses the wrong button during setup is worse than one that says it
cannot. More than one match is refused for the same reason: two buttons carrying
one identity is a Companion somebody duplicated, and guessing between them is a
coin toss on real gear. Open the rule and pick the button again to clear it.

A button that runs no actions at all has no identity but its coordinates, and is
reported in place while something is there and missing when it is not. It is
never searched for.

**When Companion cannot be reached, nothing changes.** No status is touched and
no command is refused — a pass that downgraded every command while a switch was
rebooting would refuse every command in the building. The failure is on a
`[companion] export unavailable` line in the server log; every move, adoption
and disappearance is on a `[companion] cue <name>:` line, and each run ends with
`[companion] reconciled N cues: N in place, N moved, N missing`.

A command you save while a check runs keeps what you saved. The check decided
from the rules as they were when it started, so it writes nothing to that command
or the other half of its pair, says `[companion] cue <name>: edited while
reconciling; left for the next pass`, and the next check decides it again.
If Companion is read again while a check runs (a new host saved, or
**Refresh**), the check stops writing, since it decided about the export it read
before, and says `[companion] Companion was read again while reconciling; this
pass wrote nothing more`.

Commands imported from Companion and buttons chosen with the picker are fingerprinted
as they are created. A rule that predates this has no fingerprint, shows no pill,
and is adopted at its own coordinates by the first check.

### When a button is renamed

Relabel a button in Companion and the command named after it is renamed to match, so
`projectors_on` becomes `screens_on` when the button starts saying "Screens ON".
The old name **keeps answering**: `POST /api/cues/projectors_on` still fires the
command, so a Home Assistant config already pasted into `configuration.yaml` — and
any HomeKit switch made from it — carries on working. Re-paste the YAML when
convenient; the generated fragment names each renamed command in a comment. The
[integration](#the-integration) needs none of that: the rename reaches it on the
`cues` channel and the entity follows.

A command keeps up to five former names, oldest dropped first, and they share one
namespace with live names: no other command may take a name or a former name that is
already in use. Remove one in the rule editor and that URL stops resolving.

Four cases where the name is kept, each on a `[companion] cue <name>:` line:

| | |
|---|---|
| **you named the command yourself** | a name that is not the one the import would have produced from the button's old label is never touched. A Companion label is not authority over a name you typed into Home Assistant |
| **the new name is taken** | by another command's name, by another command's former name, or by another command being renamed in the same check |
| **one half of an ON/OFF pair** | a pair renames together or not at all. Renaming one half leaves a Home Assistant switch with no off. Relabelling a toggle button updates both command names together |
| **the button is missing** | its label is whatever it said the last time anybody could see it |

The label on the rule's action is refreshed either way — that is what the button
says, not what the command is called. **Spoken as** is left alone unless it was the
button's label exactly, so words you chose for an assistant survive a relabel; a
pair's spoken name is composed by the import and never follows.

### Home Assistant

Two ways in, and they are alternatives rather than layers. The **integration**
is the supported one: commands arrive as real entities, follow the command list as it
changes, and report what the gear is actually doing. The **generated YAML** is
the fallback for an install that cannot run a custom integration.

Do not run both. Each produces its own controls for the same commands, so a command
would appear twice in Home Assistant under two different entity ids, and an
Apple Home household would see two switches for one projector.

#### The integration

[`Cornerstone-Production/ha-stage-utility`][ha-repo] — a Home Assistant custom
integration. It needs Home Assistant 2025.2 or newer, and Stage Utility 1.18.0
or newer, which is the release that added `/api/cues/manifest`.

[ha-repo]: https://github.com/Cornerstone-Production/ha-stage-utility

**Install it through [HACS](https://hacs.xyz) as a custom repository.** HACS →
the three-dot menu → **Custom repositories**; the repository URL above, type
**Integration**; add it, find **Stage Utility** in HACS, download and restart
Home Assistant. While the integration is still on a prerelease version, turn on
**Show beta versions** in the download dialog or nothing is offered. Without
HACS, copy `custom_components/stage_utility` into Home Assistant's
`config/custom_components` and restart.

**Then Settings → Devices & services → Add integration → Stage Utility.**

| | |
|---|---|
| **Host** | an address on the network — `192.168.1.50`, `192.168.1.50:8788` or `http://stage-utility:8788`. Leave the scheme and port off and it assumes plain HTTP on 8788, where every install starts |
| **Command token** | an `su_…` secret from Automation → Access → **Calling commands**, shown once when it is minted |

Setup reads the command manifest to prove it found a Stage Utility, then calls a command
name that cannot exist to prove the token is accepted — a `404` means the token
was fine, a `401` means it was not. Nothing on stage is pressed to find out. A
server older than 1.18.0 is told apart from an unreachable one and says so.

One entry per server, keyed by the server's own LAN address, so adding the same
appliance a second time by another name is refused rather than doubling every
switch.

**What appears.** One device per server, carrying a switch for every ON/OFF pair
and a button for every command that is not half of one. The commands Stage Utility ships
itself ([built-in commands](../automation.md#built-in-commands) — OBS, REAPER,
ProVideoPlayer and the app) are entities here like any other, and appear and
disappear as their integration is switched on and off. Each is named by the command
alone, and the room named here is offered as the Home Assistant area. A switch
whose Companion button has gone missing goes **unavailable** rather than
pretending a press would do something. A pair with a state source reports what
the gear says and follows it when somebody turns the projector off at the wall;
without one the switch reads **unknown**, turns on `assumed_state` so the card
shows separate on and off buttons, and a `reason` attribute says why.

Each switch carries `reason`, `state_source` (the Companion variable it reads, or
`null`), `toggle`, `cue_on` and `cue_off`, `settling`, `last_commanded` and
`commanded_at`, and `last_result`; a button carries `last_result`. `last_result` is
what the last call did: `dispatched`, `skipped` (the gear was already there),
`simulated` or `failed`. **`simulated` means nothing was pressed**: the server's
automation engine is in simulate mode, so the call succeeds and a warning is logged.
`failed` is the server answering `200` with `ok: false` (it reached the command and
Companion did not answer); the call raises, a warning is logged, and the switch stays
where the gear left it.

For eight seconds after a command the switch shows the state it was asked for, with
`assumed_state` on and `settling` true, and lets one contradicting read go by: a read
that agrees ends the window at once, a contradiction that repeats is believed, and a
window that lapses with nothing confirmed gives back whatever was last read. This is
the same [settle window](#the-settle-window) the server keeps.

**No polling.** The integration holds one subscription to the `cues` channel on
this server's event stream and is pushed both state changes and changes to the
command list, so a command added, renamed or deleted here reaches Home Assistant in
seconds with nothing to re-paste and nothing to restart. It falls back to
reading `/api/cues/states` every thirty seconds (backing off to no more than a
minute) only while the stream is down, and reads the manifest again the moment the
stream is back. With the stream down and the fallback failing too, every switch and
button goes **unavailable** rather than showing what it last heard. Connects and
disconnects are logged once per change, and an outage past five minutes logs one
warning.

Two options on the entry, under **Configure**: whether the server's own web
interface appears in the Home Assistant sidebar (left out, with a log line, when
Home Assistant is served over HTTPS and cannot frame a plain-HTTP server), and
whether a HomeKit Bridge is reloaded when the command list changes — a bridge only works
out what to publish on reload, so without that a new command is missing from the Apple
Home app and a deleted one shows as *No Response*. The reload comes fifteen seconds
after the command list stops changing.

#### The generated YAML

The fallback, for an install not running the integration. It is a snapshot: it
does not follow the command list, so it is re-pasted whenever commands change.

**Copy YAML** and **Download YAML** in the same panel both produce the whole
configuration fragment: one `rest_command` per command, a template switch per pair
under the `template:` key, and a `script` per command that is not half of a pair.
That is the current template format — the legacy `platform: template` under
`switch:`, which Home Assistant now refuses with a repair notice, is not
generated, and a fragment saved from an older version needs replacing. Each
switch's entity id follows its name, so an automation of your own naming an old
`switch.…` may need its id updating. A command that has been renamed carries a
comment naming the `rest_command` it used to be; former names are never emitted
as commands of their own. Copy YAML writes it to the clipboard, which needs a
secure browsing context and fails on the plain-HTTP LAN address most installs
run on — use **Download YAML** there instead.

A command named `<base>_on` or `<base>_off` whose partner does not exist gets its
`rest_command` and nothing else — no switch, because half a pair is not one, and
no script either, because a script for half a switch is a button in the house
that turns the projectors on with no way to turn them off. `/api/cues/manifest`
answers the same way. `POST /api/cues/<name>` and voice still fire it; to give
such a command an entity in Home Assistant, rename it without the `_on`/`_off`
suffix.

Save the download as `packages/stage_utility.yaml` in Home Assistant's config
folder, and add this to `configuration.yaml` once:

```yaml
homeassistant:
  packages: !include_dir_named packages
```

A package rather than a direct paste, because the fragment carries top-level
`script:` and `template:` keys, and a default `configuration.yaml` already has
`script: !include scripts.yaml` — pasting the fragment in as-is would be a
duplicate key. `secrets.yaml` sits in the same config folder; the File editor
add-on is the easiest way to reach both it and the packages folder.

Put the token in `secrets.yaml` **with the scheme**:

```yaml
stage_utility_token: "Bearer su_..."
```

and reload. A switch is `optimistic: true` unless its pair has a **state
variable** — Stage Utility reports that it dispatched the press and nothing more,
so Home Assistant shows what it asked for rather than what the device did.

### Keeping a command out of Home Assistant

Each command's editor carries a **Home Assistant** switch. Turned off, the command is
voice-only: it is left out of `/api/cues/manifest`, out of the generated YAML
and off the `cues` channel, so no entity is created for it and it loses its **Home Assistant** badge on the
Automation page's Commands tab. `POST /api/cues/<name>` still fires
it, and so does anything already calling it that way.

A hidden pair's state is still read, and still shown on its row in the
Automation page — hiding a command changes which entities Home Assistant is told
to create and nothing else. `GET /api/cues/states` therefore still carries the
pair, marked `hiddenFromHome: true`; the generated sensor only lifts the pairs
the YAML listed, which are the shown ones.

For a pair the switch belongs to the ON half and covers both halves — one
switch, hidden or shown together. Turning it off removes the entity from Home
Assistant within a few seconds, and automations there that refer to it stop
working; the entity comes back under the same id when the switch is turned on
again.

### Commands that are not Companion buttons

A command is a rule, and every rule has an action — a Companion press is only the
most common one. A command whose action is anything else appears in Home Assistant
the same way, through the same manifest and the same generated YAML: commands named
`<base>_on` and `<base>_off` become one switch, and a command on its own — one whose
name does not end `_on` or `_off` — becomes a script.

The **REAPER transport** action is the worked example:

| Command | Action |
|---|---|
| `reaper_record_on` | REAPER transport → Start recording |
| `reaper_record_off` | REAPER transport → Stop |

That pair's state is read from Stage Utility's own REAPER connection rather than
from a Companion variable, so the switch reports whether REAPER is really
recording and a repeated `turn_on` sends nothing. Nothing has to be built in
Companion for it, and the pair is never probed for a state source or marked
`button missing` — it has no button. See
[State from Stage Utility](../automation.md#state-from-stage-utility).

**OBS recording** and **OBS streaming** pair up the same way — `obs_record_on` /
`obs_record_off` against `app:obs.recording` — over the websocket the
[OBS](obs.md) integration already holds. See [Driving OBS from a
command](obs.md#driving-obs-from-a-command).

### Real state

Companion answers a press the moment it hands it to a control and never says what
happened at the other end, so an optimistic switch still reads *on* for a
projector somebody turned off at the wall. Bind the pair to a Companion variable
and it reports the truth instead.

A binding names one of two things:

| Form | Reads |
|---|---|
| `projectors_state`, or `custom:projectors_state` | a Companion **custom variable** — one your own buttons set |
| `Booth-Overhead-Light:power_state` | a **module variable** — one a connection publishes for itself |

A bare name is a custom variable, so every binding written before module
variables could be named goes on meaning what it meant. A variable name can include
dots and must contain at least one character other than a dot.

#### Inferred, from what the button drives

A button that drives a smart plug, a television, a projector, a camera, a
recorder or OBS already has somewhere to read its state from, with nothing to
build in Companion at all. The import offers it as the default binding, labelled
`(inferred)`, and the hourly reconcile fills it in for a pair that has none:

| Module | What it reads | Variable | On value | Off value |
|---|---|---|---|---|
| `tplink-kasasmartplug` | the plug's power | `power_state` | `On` | `Off` |
| `tplink-kasasmartbulb` | the bulb's power | `power_state` | `On` | `Off` |
| `vizio-smartcast` | the television's power | `power` | `On` | `Off` |
| `generic-pjlink` | the projector's power | `powerState` | `On` | `Off` |
| `panasonic-cameras` | the camera's power | `power` | `ON` | `OFF` |
| `panasonic-cameras` | its SD card recording | `recording` | `ON` | `OFF` |
| `obs-studio` | the stream | `streaming` | `Live` | `*` |
| `obs-studio` | the recording | `recording` | `Recording` | `*` |
| `bmd-hyperdeck` | the deck's transport | `status` | `Record` | `*` |
| `magewell-ultrastream` | the encoder's stream | `stream_status` | `Streaming` | `*` |
| `magewell-ultrastream` | its recording | `record_status` | `Recording` | `*` |
| `red-rcp2` | the camera's recording | `recording` | `Recording` | `*` |

A power variable holds one of two values and keeps an exact off value, so a
projector warming up reads *unknown* rather than *off* — reported off it is a
projector somebody presses again mid warm-up. A status variable holds several,
so its off value is [`*`](#real-state) and the on value is the only one spelled
out.

**Which connection** comes from the button's `powerState` feedback where it has
one, then from its first action, then from any other feedback — which is what
lets a macro key whose actions are all Companion button presses still be
identified by the one device feedback on it.

**Which fact** comes from what the button does. A module with more than one row
— OBS, an encoder, a camera — matches on the actions the button runs, and on its
feedbacks only if no action matched: a recording key and a streaming key on one
OBS connection are two different facts, and a deck's format key is neither.
Anything else infers nothing rather than guessing a name.

Modules in use with **no row**, because they publish no on/off state to read:
`bmd-atem` (its `record_active` and `stream_active` variables exist only in
module versions after 3.18.0), `qsys-remote-control` and `yamaha-rcp` (their
variables are named after a control or a console model, not after the module),
`renewedvision-pvp` (registers no variables at all), `malighting-grandma3`,
`rossvideo-rosstalk`, `generic-swp08`, `bmd-smartview`, `slack-webhooks` (send
only), `magewell-proconvert-decoder` (only cable and source state),
`shure-wireless`, `shure-psm1000` and `shure-chargers` (per-channel RF and
battery).

A binding you set yourself is never replaced. Pick a different variable, or
**No state**, and the reconcile leaves it alone.

#### Learning a state source

A pair whose connections have **no row above** learns one instead. Companion's
export carries no variable definitions and its API cannot list a connection's
variables, so the names are guessed and checked: the hourly pass asks Companion
for each of 19 candidate names on the connection — the eight the table already
uses plus `power_status`, `state`, `record_state`, `stream_state`, `on_off`,
`is_on`, `active`, `enabled`, `mute`, `muted` and `connected` — and records the
ones that exist. The import dialog says **will learn** for such a pair, and the
rule shows *Learning: watching N candidates*.

**What it needs from you: press the pair on, and press it off.** The two values
are not guessed. After a press that really reached a device, each candidate is
read at the start of the eight-second [settle window](#the-settle-window) and
every second until it ends, and the last reading is the value the device
settled to. A candidate that moved after an ON press *and* after an OFF
press, to two values and never a third, becomes the binding — with the value
settled to after ON as the on value and the one after OFF as the off value. A
value a device only passes through inside one window (a recorder's `Starting`
between `Stopped` and `Recording`) is not one of the two. The order
of the two presses does not matter, and they can be days apart.

Where more than one candidate qualifies, a `power` name wins, then a `status`
one; the others are named on the log line.

What it never does:

- **press anything.** Every observation rides a press you or a caller made. A
  simulated press and a failed one are not observed at all.
- **replace a binding.** A pair with a binding on either half — typed, inferred
  or learned — is never probed and never watched.
- **bind from one press.** A variable that moves after an ON press and then
  holds is a `last_command` or a counter, not a state.

It asks Companion **once**. The candidate set is recorded and what happens next
is a press — Learn again is what re-asks. A connection that answers for none of
the 19 is retried hourly three times, because a module that has not finished
connecting publishes no variables yet — see
[When Companion cannot reach the device](#when-companion-cannot-reach-the-device)
for how to tell that apart from a name that does not exist — and then left alone:

```
[cues] pair projectors: none of the 19 candidate state variables exist on GrandMA3 after 3 tries; pick one on the rule
```

It **stops** after three presses that taught it nothing:

```
[cues] pair projectors: could not learn a state source after 3 presses; pick one on the rule
```

and once it has bound, it stops for good:

```
[cues] pair projectors: learned state source Rack:status (Active/Standby) from watching 2 presses
```

A learned binding is an ordinary binding — editable, clearable. Clearing it does
**not** restart learning, because a pair you unbound on purpose would otherwise
be re-bound within the hour. **Learn again** on the rule is what starts over.

A press is watched for eight seconds. If the pair is bound, or Learn again is
pressed, in that time, the press teaches nothing and says so:

```
[cues] pair projectors: changed while learning (bound, or Learn again); this press's observation was dropped
```

#### A custom variable your buttons set

In Companion:

1. create a custom variable, one per pair — `projectors_state` is the name this
   looks for by default, and so is `projectors`;
2. add a **Set custom variable** action to the pair's ON button setting it to
   `on`, and one to the OFF button setting it to `off`.

In Stage Utility, either pick the variable in the **State** column when you import
the pair, or open the pair's `_on` command and set **State variable**. The `_off` half
inherits it. Picking an inferred source brings its two values with it. If your buttons set something other than `on`/`off` — `POWER=ON`,
`1` — set **Value meaning on** and **Value meaning off** to match; they may not be
the same string.

The comparison is **exact and case-sensitive**, after trimming whitespace from
both ends: a variable holding `ON` does not match the default `on`, and reads
*unknown*. Set **Value meaning on** to `ON` or have the button write `on`.

**`*` as the off value means "anything else".** A status variable with more than
two answers — a recorder's transport, which reads `Record`, `Stopped`, `Preview`,
`Play`, `Forward`, `Rewind`, `Jog` or `Shuttle` — needs only its on value spelled
out: set **Value meaning off** to `*` and every other value, including an empty
one, reads *off*. *Unknown* then means only that Companion has no variable by
that name or could not be reached. Only the off value may be `*`; `*` as the on
value is refused, because a switch that reads on whatever the device is doing is
the failure this binding exists to remove.

The generated YAML then also carries one `rest` sensor polling
`GET /api/cues/states` every ten seconds, with an attribute per bound pair, and
each bound switch reads its own attribute off it instead of being optimistic. One
sensor covers every pair. Unbound pairs are untouched and stay optimistic.

Stage Utility only ever **reads** the variable. The state has to come from the
buttons that did the work, or it is the same optimism one system further along.

A pair reads **unknown** when the variable holds something that is neither value,
when Companion does not have a variable by that name, or when Companion cannot be
reached. The rule's row on the Automation page shows an amber `unknown` pill
with the reason, `/api/cues/states` carries it as `reason`, and the log says so
once per change:

```
[cues] state of projectors_state (projectors) unreadable: no such custom variable in Companion
```

In Home Assistant an unknown pair reads *off*, because a template switch has no
third state — the reason is on the sensor's attribute and on the rule's row. It
stays **pressable**: the generated switch carries no `availability_template`, on
purpose, because an unavailable entity cannot be commanded and an unreachable
Companion would then also stop you turning the device on. A state that cannot be
read always presses.

**A bound command is idempotent.** Calling `<pair>_on` while the variable already
says `on` presses nothing and answers `200 {detail: "already on", state: "on",
skipped: true}`; the Activity log records it as `skipped`. Inside the
[settle window](#the-settle-window), and while a press is still being sent, the
last press is what a repeat is compared against instead. That is what makes a
[toggle button](#toggle-buttons) safe, and it also absorbs a Home Assistant that
repeats `turn_on`, or an assistant that hears the same sentence twice. Only a
call is checked — a rule the engine fires from a trigger of its own presses
without reading anything.

The read is the same one `/api/cues/states` makes, so it costs one round of
Companion reads shared with any poller, and its answer is served for five
seconds. An unreachable Companion makes a bound command wait up to **three seconds**
before it presses — the read's timeout. It still presses.

#### A Companion trigger, when the device has a feedback but no variable

Some modules show a device's state as a **feedback** and publish no variable for
it — a router crosspoint (`generic-swp08`), a console fader (`yamaha-rcp`), and
every other module in the [no row](#inferred-from-what-the-button-drives) list
that also lights a key up. An HTTP client cannot read a feedback's result, so
Stage Utility offers no inferred source and the learning probe finds nothing to
watch.

One Companion **trigger** turns that feedback into a custom variable, and the
binding above then reports real state with nothing to change in Stage Utility.
Two triggers per device, one each way:

In Companion, **Triggers → Add trigger**:

1. **Event** — *On condition becoming true*.
2. **Condition** — the same feedback the button uses, configured the same way.
   The condition list takes feedbacks; drop in the one that is true when the
   device is on.
3. **Action** — internal **Set custom variable**, naming your variable and the
   value `on`.

Then a second trigger, identical, with the feedback **inverted** and the value
`off`. Companion's feedbacks carry an *Invert* toggle, so this is the same
feedback twice rather than two different ones.

In Stage Utility, bind the pair to that variable exactly as in
[A custom variable your buttons set](#a-custom-variable-your-buttons-set). Set
**Value meaning on** and **Value meaning off** to whatever the two triggers
write.

Why this beats setting the variable from the buttons: a trigger fires on what
the **device** reports, so the variable also moves when somebody switches the
thing at the wall, or from another control surface. Setting it from the ON and
OFF buttons only records what Companion was **asked** to do, which is the
optimism the binding exists to remove.

#### The settle window

Companion polls the device on its own interval — one to five seconds for a smart
plug — so for a moment after a press the variable still holds the value from
before it. A repeat compared against that reading is compared against the state
the device was in before the press it is repeating.

So a press is remembered for **eight seconds**, and inside that window the
command outranks the variable:

- the **same** state again is `200 {detail: "already on (just pressed)",
  skipped: true}` and presses nothing. The variable is not read at all — nothing
  it could say would change the answer;
- the **opposite** state presses, whatever the variable reads, because the
  reading is presumed to be behind. `[cues] booth_light_off by Home Assistant:
  pressed against a stale reading (off) inside the settle window` says so.

Flipping a switch in Apple Home several times quickly is what this is for: the
`_off` a second after the `_on` used to read the pre-press `off`, answer *already
off*, press nothing, and leave the light on with Home showing it off.

While a pair is inside its window, that one variable is re-read every second
until it agrees with what was asked for — which for a pair whose off value is
`*` is any value that is not its on value, the same rule the read itself uses —
so `/api/cues/states`, the manifest and the
[`cues`](../reference/api.md#channels) channel carry the truth about a second
after the device moves rather than at the next five-second poll. Both the states
route and the manifest also carry `settling: true` and `commanded` for that
pair, so an integration can show what was asked for instead of a reading it has
been told is stale. The log says how it ended, once:

```
[cues] state of booth_light_state settled to on after 3 s
[cues] state of booth_light_state did not settle within 8 s
```

The generated Home Assistant switch reads `commanded` before `state` for the
same reason: templated on the reading alone it flips itself back mid-window, and
a switch that flips back is an invitation to tap it again. The rules list on
the Automation page does the same: a bound pair's pill shows `commanded` while `settling`
is true, never the stale reading underneath it. Re-paste the fragment
to pick that up.

A press that reached nothing opens no window: a simulated call, a call Companion
refused, and a call that was itself skipped all leave the variable as the only
thing worth comparing against.

If the whole read fails rather than one pair — the server could not answer at all
— the Automation page's Commands tab says so in one line above the list and shows no
pills, rather than leaving them out silently.

Nothing polls Companion in the background: the variables are read when
`/api/cues/states` is called and the answer is served for five seconds, so an
install nobody polls costs nothing. The one exception is the eight seconds after
a press — see [The settle window](#the-settle-window) — which reads one variable
a second and stops as soon as it agrees.

#### When Companion cannot reach the device

A connection Companion cannot reach does not fail in one way, and neither
failure is visible in the read:

- a connection that **never came up** registers no variables, so the read is
  **404** — the same 404 as for a variable that does not exist. The pair reads
  *unknown*, which is honest, but the binding is usually fine and the device is
  the problem.
- a connection that came up and then **lost the device** goes on answering with
  the last value it saw, or with an empty one. The pair reads *on* or *off* with
  full confidence about a television Companion is no longer talking to.

Only a connection Companion reports as **good** has a value worth trusting.

The **connection status** tells the two apart. It comes from Companion's own
`GET /api/connections`, read on **Test** and on the hourly reconcile — never on a
timer of its own — and appears in Settings → Integrations → **Bitfocus
Companion** under **Status**, beside the connected-client count:

```
2 Companion client(s) connected. 12 of 52 connection(s) in error, 10 not reporting
```

It is there with no Companion module attached, which is when it matters most.
`GET /api/integrations` carries the same line as the row's `message`, for
reading it from somewhere else.

| Bucket | Companion's status | Means |
|---|---|---|
| ok | `good` | up; its variables hold a current value |
| in error | `error` | Companion cannot reach the device. Its variables either 404 or hold whatever was last seen — neither is current |
| not reporting | no status, or one this app has not verified | never came up; its variables 404 |

Connections **disabled** in Companion are not counted. The row's own connected /
no-clients state still follows the module clients alone — gear behind Companion
being down is a fact about the building, not about this integration — so nothing
turns red and the count is the warning.

When anything is not ok, the hourly pass writes one line naming the modules and
Companion's own words for what is wrong:

```
[companion] 12 of 52 connection(s) in error, 10 not reporting: 6 tplink-kasasmartbulb (Connecting), 5 red-rcp2 (Connecting), Stage-TV (Connection Failure), 10 tplink-kasasmartplug (not reporting)
```

**Only when it changes**, and never on a clean pass. An install with a fault
nobody has got to yet would otherwise write the same line 24 times a day and
bury the pass where the number moved. A fault that clears and comes back is
written again, and so is the first pass after a restart. The row always carries
the current state; the log carries the transitions.

`/api/connections` is a **Companion 5.x** endpoint; on
anything older the row simply carries no connection status, which is not
reported as a fault.

### For Home Assistant

What the [integration](#the-integration) is built on, and what anything else
talking to this server can use:

- `GET /api/cues/manifest` — every command as JSON, with a `version` that goes up on
  any rule change, this server's name and LAN address, one entry per ON/OFF pair
  with its current state, and one per single command. A command whose Companion button
  has gone missing is listed with `available: false` rather than dropped.
- the `cues` [SSE channel](../reference/api.md#channels) — a `state` event when a
  bound pair's device changes, and a `manifest` event carrying the new version
  when the rules change.

While at least one client is subscribed to `cues`, bound variables are read every
five seconds and only changes are pushed; with nobody subscribed there is no
timer and nothing is read. The log says which:

```
[cues] live channel: polling every 5 s for 1 subscriber(s)
[cues] live channel: polling stopped
```

## What the module exposes

**Actions** — PCO Live next/previous, refresh lineup, jump to next plan, set plan,
set service type, set plan mode (auto or manual), route a view to an output,
blackout an output (on, off or toggle), reload kiosk displays, apply a slot preset,
show, hide or toggle the connect QR code, ten actions for the baptism timer (Start,
Advance, Mark baptized, Start baptisms, Next, Pause/resume, Undo, Finish, Reset, Set
workflow), and three for stage messages (below).

**Feedbacks** — boolean unless noted:

| Feedback | True when |
|---|---|
| Service is live (PCO Live) | an item is running, or counting down to the start, or either, by its **Counts as live** option |
| PCO countdown is in overtime | the countdown has gone negative |
| Mic battery low / Mic offline or RF dropout | a channel's battery is low, or a channel (or any) has dropped |
| ProPresenter disconnected | the integration is not connected |
| Plan mode is Manual | the plan is in manual mode |
| Output is showing a specific View / Output is blacked out | the chosen output shows the view, or is blacked out |
| People occupancy over threshold | the in-room count, total or one zone's, is at or above a number you set |
| Set button text to people count | *advanced*: writes the count (or a zone's) onto the button, with a prefix and suffix |
| OBS is recording / streaming / on virtual cam | the chosen OBS output is active |
| REAPER is recording | REAPER is rolling |
| Streaming platform is live | Resi, YouTube or either is live |
| Recorder / streaming platform disconnected | the chosen one of OBS, REAPER, Resi or YouTube is not connected |
| Captions idle | no caption line has arrived for the number of seconds you set |
| ProVideoPlayer now-layer is playing a video / remaining time at or under threshold | the now-layer is playing, or has the seconds you set or fewer left |
| Baptism phase color (*advanced*) / paused / running | the timer's phase colors the button, or it is paused, or a clock is counting |
| Alert running | a stage message alert is running, for any group or one |
| Automation signal equals / failed to resolve | see [Signals](#signals) |

**Variables** — plan, series and service type; the plan mode; ProPresenter current
and next item and the slide index and count; whether a service is live (`service_live`,
`live_mode` as `item`, `preservice` or `none`) and the live item's title; PCO countdown
label and `mm:ss`; mics online and total, lowest battery and its channel; last caption
text and speaker; people attendance, occupancy, connected, updated and zone count, with
a name, attendance and occupancy per zone; last sync time. One connected, active or
live variable per integration for OBS (recording, streaming, virtual camera, record
duration), REAPER (recording, transport position), Resi and YouTube (live, name,
live-for time), and ProVideoPlayer (connected, now-layer state, layer, cue, next cue,
media name with and without its extension, clip duration, elapsed and remaining in
seconds and as `m:ss`). Plus one pair per automation signal — see below.

**Presets** — ready-made buttons in seven categories: **Live Control** (PCO Live next
with the countdown, previous, refresh lineup), **Routing & Displays** (reload displays,
blackout, set manual mode), **Monitoring & Alarms** (mic battery, mic offline,
ProPresenter status), **Recording & Streaming** (OBS, REAPER, on air),
**ProVideoPlayer** (now playing, remaining-time alarm), **Baptisms** (readouts for
testimony, live clock, people baptized and session time, and advance, back, pause and
finish keys) and **Messages**. Each already carries its action and feedback.

**Baptism timer** — `baptism_phase` (`idle`/`armed`/`testimony`/`baptism`),
`baptism_segment` (the running testimony or baptism clock), `baptism_testimony`
(this person's own testimony, once banked), `baptism_session` (wall clock since
the session started), `baptism_person` (`Person 3`, or `3 of 7` in grouped mode
once the testimony pass has run), `baptism_count`, `baptism_paused`,
`baptism_avg_testimony`, `baptism_avg_baptism`, `baptism_mode`. All the clocks
tick live between updates, off the same delivery-compensated clock as the PCO
countdown. **Advance** is the one action to bind to a physical key — it does
whatever the [operator panel's](../features/servicecue-and-baptisms.md) own
main button would do right now, in whichever phase the timer is in. Pressed
while the baptism section is armed, **Next** starts "First person in" the same
way Advance does, rather than skipping them — a key already bound to Next
keeps working.

**Stage messages** — the day's [stage messages](../features/stage-messages.md),
sent and read from a button. The module follows the `messages:state` channel, so
a renamed group, a new message or a running alert reaches a button without
reconnecting. So does an edited quick list: the quick messages are read when the
connection starts and again from every messages update the app sends after a
change to them.

| Actions | |
|---|---|
| `message_send` — **Send message** | **Groups** (Everyone, or one or more groups), **Text** (Companion variables are parsed), **Alert** (checkbox). Sends from `Companion` |
| `message_send_quick` — **Send quick message** | **Quick message** (one of the quick messages), **Groups**, **Alert** |
| `message_clear_alerts` — **Clear alerts** | no options; ends every running alert |

| Feedback | |
|---|---|
| `message_alert_running` — **Alert running** | on while an alert runs. **Group** is optional: any group, or one |

| Variables | Value |
|---|---|
| `message_last_text` | the newest message's text |
| `message_last_from` | who sent it |
| `message_last_to` | its groups by name, comma separated; `Everyone` for Everyone |
| `message_reply_text` | the newest reply to any message today |
| `message_reply_from` | who sent that reply |
| `message_alert_active` | `true` while any alert runs, else `false` |
| `message_alert_text` | the newest running alert's text, else empty |

Every one except `message_alert_active` is an empty string when there is nothing
yet, and after the nightly clear; `message_alert_active` reads `false`.

**Presets** — a **Messages** category: one **Send** button per quick message,
addressed to Everyone and editable after it is placed, and a **Clear alerts**
button that wears the **Alert running** feedback.

The same two things are available to rules and to any console's Button, set to App action, as
the automation actions **Send a stage message** and **Clear stage message
alerts**; see [Automation](../automation.md#actions). Those send from
`Automation`.

## Signals

An automation rule can publish a named value that a **Companion Trigger** acts on.
Stage Utility never presses a button and never contacts the device: it says what is
true, and Companion decides what to do. That keeps device actions — a Dante
crosspoint, say — inside the module that owns them.

Each signal becomes two variables:

| | |
|---|---|
| `$(stage:signal_<name>)` | the published value |
| `$(stage:signal_<name>_error)` | why the last evaluation failed; blank when healthy |

with feedbacks **Automation signal equals** and **Automation signal failed to
resolve**. `stage` is whatever you named the connection in Companion.

**Use letters, digits and underscores in a signal name.** The name becomes part of
a Companion variable id, and anything else may not resolve.

A signal lasts as long as a rule sets it. Deleting the rule, or saving it to set
another signal or none, removes the signal unless another rule still sets it, and
says so on an `[automation]` line.

### Worked example: routing talkback

Production marks the talkback vocalist in Planning Center by adding a marker to
their note for that event, alongside the slot number they already use: `4 TB`.
The slot is the first number in the note, read with the marker itself left out, so a
marker that carries digits (`IEM2`) still gives the slot in `IEM2 4`: four.

In Stage Utility, on the **Automation** page:

```
When:  Before a rehearsal or service      60 minutes, rehearsal + service
Then:  Set a Companion signal from the roster
         Signal name:      dante_tb
         Marker in notes:  TB
         Only this position: Vocals
         Send for each slot:  1 -> Vox 1
                              2 -> Vox 2
                              4 -> 31.Vox 4
```

In Companion:

```
Trigger
  When:  variable $(stage:signal_dante_tb) changes
  Then:  audinate-dantecontroller: Make Crosspoint
           Source Channel Name:  $(stage:signal_dante_tb)
           Destination Channel:  Lead TB
```

One trigger covers every slot, because the Dante module accepts variables in
every field. Adding a fifth slot is one row in the rule and nothing in Companion.
Each slot appears once: two rows naming the same slot are flagged on the row, and
the rule does not save until they differ.

### What it does on failure

**Nothing, and it holds the previous value.** If nobody is marked, or two people
are, or the matched slot has no row in the table, the rule refuses and records why.
The last good route stays in place — an unrelated scheduling mistake must not take
talkback off mid-service.

Every outcome is in the automation Activity log, and the failure also lights the
**signal failed to resolve** feedback, so a button on the wall can go red. That is
the only way anyone learns about it in the moment.

### Two things to know

**The value you type is sent verbatim, and nothing validates it.** Dante channel
names may carry numeric prefixes (`31.Vox 4`) or be renamed at will, so the table
takes exactly what you see in Dante Controller. A typo produces a perfectly valid
signal that fails silently at the crosspoint — **test each row once after setting
it up.**

**A restart re-asserts the routing.** Variables are re-sent when the module
reconnects, so Companion re-runs the trigger. That is deliberate and self-healing,
but it does mean a crosspoint someone changed by hand will be put back.

## Network cost

**The module is event-driven, not polling.** It holds one SSE connection to
`/api/events` and reacts to pushes. A local one-second timer ticks the countdown
and re-evaluates the two time-relative feedbacks — that runs in the module's own
memory and puts nothing on the network.

It listens to fifteen channels: `server:hello`, `stage:state-changed`, `pco:live`,
`propresenter:status`, `prodcom:transcript`, `wireless:connections-changed`,
`people:count`, `companion:signals`, `obs:status`, `reaper:status`,
`resi:status`, `youtube:status`, `pvp:status`, `baptism:state` and
`messages:state`.

REST is used for two things: writes (every action is a POST), and a hydrate on
connect that fetches seventeen endpoints in one burst — state, views, outputs,
service types, presets, wireless channels, PCO live, ProPresenter, people count,
OBS, REAPER, Resi, YouTube, ProVideoPlayer, baptism, `GET /api/messaging` and
`GET /api/messages` — plus the plan list when a service type is chosen.

**Poll fallback is off by default** (`0` seconds) and should stay that way unless
an SSE connection cannot be kept open. When enabled it re-runs that
hydrate on every tick, so a five-second fallback is over 200 requests a minute, most
of them for configuration that rarely changes.

The module reports those channels to the server. It sends a `cid` on the event
stream and posts its channel list to `POST /api/events/subscribe` when the stream
opens, so the fan-out skips everything else — notably the 4 Hz `spl:metrics`
stream, which the module has no use for. See
[network traffic](../ops/network-traffic.md) for how the filter works.
