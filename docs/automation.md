# Automation

Rules of the form **when something happens in Stage, do something to a device.**
Built on the **Automation** page, in the sidebar.

A rule that runs when something calls it is a **command**. The API and Home Assistant
still say `cue` for the same thing: `/api/cues/<name>`, the `cues` channel, the
`cue` field on a Button.

> Rules fire with nobody present. Build every rule with the **Write a log message**
> action first, watch it through a real service, and only then attach the real
> action. Simulate mode is on by default for the same reason.

## The page

The page has five tabs, each its own address, so Back moves between them and a
link can be handed to someone. `/automation` opens **Commands**.

| Tab | Address | Holds |
|---|---|---|
| **Commands** | `/automation/commands` | every command, with **New command** and **Import from Companion** above the list, then **Belongs to a button**, collapsed |
| **Rules** | `/automation/rules` | the automatic rules, with **New rule** |
| **Activity** | `/automation/activity` | what rules and commands did, and the reason when they did not |
| **Access** | `/automation/access` | **Calling commands** (the tokens a caller needs) and the Home Assistant config |
| **Search** | `/automation/search` | one box across every list |

**Simulate** and **Disarm all** sit above the tabs, so they are in reach on every
one. The strip answers the arrow keys, Home and End, and Cmd-F (Ctrl-F elsewhere)
opens Search from any tab. The Search box keeps what you typed while you move
between tabs.

Commands, Rules and Search need the page's two reads, the registry of triggers and
actions and the rules with the Simulate and Disarm switches. While they are out the
tab shows a spinner. If one fails it says which, with the server's reason and a
**Retry**, never an empty list: a failed read is not "no rules". Until the rules are
read, Simulate cannot be switched and the mode line is not written, since the value is
not known; **Disarm all** still works. Activity and Access read on their own, so each shows its own
failure the same way, and neither waits on the other tabs' reads. Each failure is one
line on `/log` under `[automation]`.

## A rule

| Part | |
|---|---|
| **When** | one trigger |
| **If** | zero or more conditions, all of which must hold |
| **Then** | one action |
| **Cooldown** | seconds before this rule may fire again (default 30) |
| **Once per service** | fire at most once per service occurrence |

A service occurrence is the one History records: the Planning Center service time
(two services on one plan are two occurrences), or the service's date when Planning
Center names no service time. A service that runs past its planned end stays the
same occurrence until History closes it, although Planning Center has already moved
its current service time on to the next service, so a rule that fires in the
overrun can still fire in the next service. One limit comes with that, shared
with History: for ten minutes after a service ends, a plan item that goes live
more than ten minutes before the next service's start reopens the service that
ended, unless it is the item that service opened with, and a rule firing then
counts against the service that ended. So does the item the service stopped on,
coming back on the same airing. An item put live after those ten minutes is the
next service's (see
[Back-to-back services on one plan](features/attendance-and-history.md#back-to-back-services-on-one-plan)).

Only a real run uses up a once-per-service rule's run. A run in
[Simulate](#safety) sends nothing, so it does not count and the real run
still happens later in the service; `/log` says
`[automation] rule "<name>" ran simulated: not counted against once per service`
for each one. A run that failed does count.

Which service a once-per-service rule has run in is saved as it fires, so a
restart or an update partway through the service does not let it run again. The
record is one per rule, replaced when the rule next fires, and dropped with the
rule. If it cannot be
saved, the rule still runs, the record is held in memory until the next restart,
and the Activity log and `/log` say
`[automation] rule "<name>" failed: ran, but could not save that it ran this service …`.
An entry in the record that is not a rule and a service (a hand edit) is skipped at
start, and `/log` says
`[automation] once-per-service record: N unreadable entries skipped`; those rules
may run again in the service under way.

![The Automation page: Simulate and Disarm above the tabs, and the Commands tab listing each command with its badges, the screens it is used on and a Run button](images/automation-rules.png)

A rule is made with **New command** (Commands tab) or **New rule** (Rules tab),
which open a dialog of steps — see [Creating a command](#creating-a-command). A rule is one of two kinds. An **automatic
rule** has all five parts above. A **manual command** has no When and no If: it runs
only when something calls it (see [Commands](#commands)), so it is the same rule with the
**Called by name** trigger and no conditions but its service guard.

Triggers, conditions and actions are chosen from a grouped, searchable list, in
the dialog's steps and in the editor alike. Triggers are grouped by what they
watch (Service and plan, Recording and streaming, People, Sound, Wireless,
ProVideoPlayer, Screens, Baptism, Connections, This app), actions by the
integration they drive, and conditions by what they ask about. Each choice shows
the first sentence of its own description. Typing in the search field filters
across every heading and names the heading beside each match.

Triggers fire on **change**, not on state. Stage's channels carry snapshots — the
live plan re-broadcasts constantly, the people counter reports the same number
every poll — so a trigger compares the previous snapshot with the new one.
*People count rises above 50* fires on the poll where it crossed, not on every
poll after.

## Needs setup

A trigger, condition or action can declare a param **required** — a RossTalk
command needs a target, an SPL trigger needs a meter key. The editor checks
every param against the current build's registry the moment you press **Save**,
marking each bad field and putting the count in the footer.

Saving with a problem still saves — turned off, with a note that it runs once the
field is fixed. It is never refused outright, so a rule half set up is never lost
because the dialog would not let go of it. Fix the field and save again and, **if
the Enabled switch still reads on**, it turns back on. A rule you switched off
yourself, or one that was never turned on in the first place, stays off — fixing
the field only clears the badge, and the switch in front of you is always the
last word on whether the rule runs.

A text param is one line of at most 500 characters, and a number the field calls
a count or coordinate (a Companion page, row or column, a number of minutes) is a
whole number. `POST /api/action/invoke` applies the same checks to its `params`
but refuses instead of saving: a `400` whose `error` names each field.

A stored rule whose trigger, condition or action is missing, or names one this
build does not have (a hand-edited rules file, or a step a later release
removed), is kept and never runs. The list counts that step as a field needing
setup (*Choose a trigger*, or *"x" is not a trigger this version has*), and the
server logs `[automation] rule "<name>" has no usable trigger` at every start.
A save that asks for such a rule to be on is refused with that step as the
reason, whatever else it changes, unless the same save sets the step.

A stored rule whose switch, cooldown or once-per-service is not the type a save
takes (`"enabled": "false"` as text, a cooldown that is not a number of seconds,
0 or more) is kept but turned off, with a cooldown of 0 and once per service
off, and the server logs `[automation] rule "<name>" has no usable switch` (or
`cooldown`, `once per service`) at every start until it is saved again. A save
or a restore that sends one of those of the wrong type is refused with a `400`
naming the field.

The rules list marks a rule with a problem **Needs setup: N fields**, naming
them, and its switch will not turn it on — turning ON a rule that still has a
problem is the one thing this refuses, both in the editor and from the list,
because that is the one action asking the rule to actually run. A pair's row
carries one badge over both halves, the same as its **any time** badge below —
either half needing setup is the pair needing setup.

**A rule already enabled with a problem — from before this build, or a restored
config — keeps running exactly as it did.** Loading it, restoring it, or a
background pass (the Companion reconcile, learning a state source) touching an
unrelated field never turns it off. The list still shows the badge; the switch
still refuses to re-enable it if you turn it off yourself. It is enforced the
next time *you* save or enable it, not the moment this build starts. Invalid stored
time and day conditions block the rule when evaluated, as described below.

The layout editor's **Button**, when set to **App action**, follows the same check, live as you
edit — there is no Save step there. A required field left blank is marked in the
editor's panel, and the Button keeps what it pressed before until every required
field is filled in, so it is never bound to a command the server would refuse.

An **optional** field is never a problem when it is empty. A field naming a
runtime list — a RossTalk target, a ProPresenter macro — is never a problem
just because that list came back short or without the stored value; the field
shows an amber note instead and saves as it is, because the machine it names may
simply be off right now.

A field that picks several things from a list follows the same rule. A
day-of-week condition left blank means every day, so its field is optional; a
stage message's groups are required, so a blank one needs setup.

## Triggers

| | Fires when |
|---|---|
| Service goes live | the plan moves from pre-service into the rundown. Not when Live steps back above the plan's **SERVICE END** header, and so not when it goes straight from one service parked past SERVICE END to the next service on the same plan either: stop Live, or let it fall back to the countdown, between the two |
| Service ends | the plan reaches its **SERVICE END** header, or Live leaves the plan while the service runs. Leaving Live after SERVICE END does not fire it again, but stepping back above SERVICE END and past it again does: tick **Once per service** to fire it once |
| Plan reaches an item | the live item's title starts matching your text |
| Plan item is due | an item's scheduled moment passes — see [Firing an item on time](#firing-an-item-on-time) |
| People count rises above | attendance or occupancy crosses a threshold upward |
| People count falls below | crosses it downward |
| OBS starts recording | OBS begins recording |
| OBS stops recording | it stops. A recorder going offline does not count — that is unknown, not stopped. The start triggers hold the same line from the other side: a recorder, stream or virtual camera that comes back already running is not a start |
| REAPER starts / stops recording | REAPER's own transport, read from its web interface. Same rule about offline |
| *X* connects / disconnects | any integration's link comes up or drops. One pair per integration, named for it — "OBS connects", "Smaart disconnects" |
| Resi goes live / stops streaming | a watched Resi encoder starts or stops. Unreachable does not count |
| Resi loses its input | a live Resi encoder has no input signal, for one watched encoder or any of them. Unreachable does not count, and a signal already missing when the server starts does not fire it. See [Problems](integrations/resi.md#problems) |
| Resi loses audio channels | a live Resi stream carries fewer audio channels than earlier in the same broadcast, for one watched encoder or any of them. Silence does not count |
| YouTube goes live / stops streaming | a broadcast on your channel reaches `live`, or leaves it |
| OBS starts / stops streaming | the stream output starts or stops |
| OBS starts / stops the virtual camera | the virtual camera output starts or stops |
| An OSC message arrives | a value at an OSC address changes to equal, or crosses, what you name — see [Inbound OSC](#inbound-osc) |
| A phrase is said on ProdCom | your text newly appears in a transcript line, optionally on one channel only — including a later partial or the final revising a line already seen, since ProdCom keeps one line id for a whole utterance. A revision that still contains it does not fire again; one that drops the phrase and a later one that brings it back can. It reads the line as displays receive it, so a phrase that is also a ProdCom keyword marked sensitive will not match while [redaction](integrations/prodcom.md#sensitive-keywords) is on |
| Baptism timer starts | the timer leaves idle |
| Baptism moves to another phase | testimony to baptism, or either back to idle |
| Baptism timer finishes | it returns to idle |
| A display connects / disconnects | a display arrives or goes, or any when left blank. Pick it from the list of screens — the field stores the display's id, not the name on its card |
| Every display has disconnected | the last display drops off — fires once, not repeatedly while none are connected |
| SPL rises above / falls below | a Smaart meter crosses a level. Name the meter `device::channel`; leave the metric blank for the usual one |
| A pack's battery falls below | a wireless pack crosses a percentage, for one mic or any. Name the mic as its receiver channel names it; it is read from the device a Mic slot is bound to, so a pack on no slot is never watched |
| A pack's RF falls below | the same for RF bars (0-5), named the same way |
| The service runs over plan by | cumulative overrun across finished items passes your margin — checked as each item ends |
| An update becomes available | a new release appears, not repeatedly while one waits |
| Before a rehearsal or service | a set number of minutes before any rehearsal or service time on the plan |
| A cue starts on a ProVideoPlayer layer | a layer starts showing different media. The same clip looping round is not a new cue |
| A ProVideoPlayer layer clears | a layer that was showing something now holds nothing. PVP going unreachable does not count |
| A ProVideoPlayer clip stops rolling | a clip has stopped, ended or been paused |
| A ProVideoPlayer layer is hidden / unhidden | the layer's hidden flag flips |
| A ProVideoPlayer layer is muted / unmuted | the layer's mute flag flips |
| Called by name | something called `POST /api/cues/<name>` with a token, or a Button on one of this app's own consoles or on Home. This one NEVER fires by itself, and is not in the picker: make it with **New command** or **Make it manual** (see [Creating a command](#creating-a-command)) — see [Commands](#commands) |

Every trigger fires on an **edge** — the moment something changes — never on a
state that merely persists. The channels carry state snapshots, re-sent
constantly, so a trigger that fired on a level would fire dozens of times per
service.

Nothing treats a device going offline as a value. A missing reading is unknown,
so a pack dropping off the network is not a low battery, an unreachable OBS is
not "stopped streaming", and an integration vanishing from a payload is not a
disconnect.

Each recorder has its **own** pair of triggers, named for its machine. There is
no "either recorder" trigger: the two publish separate state, and OBS starting
while REAPER is already rolling is not the moment recording began. Pick the
machine you mean, or build two rules. To ask about the other recorder while a
rule fires on this one, add the **OBS is recording** or **REAPER is recording**
condition.

ProVideoPlayer layers, playlists and cues are matched **by name, not by id** — an
id is opaque and changes when a workspace is rebuilt from a template. **Renaming
the layer in ProVideoPlayer stops the rule**, silently. Nothing else will tell
you. A name that is only digits cannot be used at all: PVP reads an all-digits
value as a position rather than a name.

### Inbound OSC

**An OSC message arrives** makes the app drivable by anything on the network that
can send a UDP packet. Point the device's OSC reply at this server on the
feedback port (default `9000`, Settings → Integrations → OSC) and the values
land where a rule can read them. REAPER's own OSC control surface transmits
transport state, so it is the easy first sender.

| Field | |
|---|---|
| **OSC address** | exactly as the device sends it, starting with a slash |
| **From target** | blank for any sender; a configured target to accept it only from that one |
| **Argument** | `0` is the first. Use `1` for the value in a channel-and-value reply |
| **Match** | equals, crossed above, crossed below |
| **Value** | the value for equals, the threshold for a crossing. `1` matches a float `1.0`; `true`/`false` match an OSC `T`/`F`; strings compare case-insensitively |

Like every trigger here it fires on a **change**, not on a state. Two
consequences worth knowing before you build a rule:

- A **bang** — a message with no arguments — is stored as `true` and stays
  `true`, so it is a change **at most** once, and **not at all** if it is the
  first thing to arrive on the channel after a restart: the first snapshot after
  the app starts is a baseline and is never read as an event. Nothing is
  remembered across a restart, so for a sender that has the feedback port to
  itself that is every time. **Use an address that carries a value.**
- For the same reason the first message on any address after a restart is a
  baseline, not an event. A rule on `/record` will not fire on the `1` that was
  already there when the app came back up — it fires on the next change.
- An equals rule fires when the value goes from not matching to matching. A
  value that only changes how it is written (`1` to `1.0` or `true`, `ON` to
  `on`) was already a match and fires nothing.
- Feedback is broadcast at most every 200 ms. Two changes inside that window
  arrive as one snapshot, so `/x 1` immediately followed by `/x 0` is a single
  change to `0` and the `1` never happened as far as a rule is concerned.

Scoping to a target needs the app to know which target sent the packet, which it
decides from the source address — see [OSC](integrations/osc.md). Leave the
field blank if in doubt.

## Conditions

**A service is live**, **no service is live**, **service type is**, **day of week**, **time is between**,
**baptism phase is**, **OBS is recording**, **REAPER is recording**, **Resi is
streaming**, **YouTube is streaming**, **a ProVideoPlayer layer has content**,
**is playing a video**, **is hidden** or **is muted**, **ProVideoPlayer has
something on screen**, and *X* **is connected** for each integration. All
selected conditions must hold.

They keep triggers simple: "when occupancy rises above 50" would also fire for a
Tuesday meeting, so you add "and a service is live".

**Service type is** picks from the service types on your Planning Center account,
so a rule can be built for Sunday morning and left alone on a Wednesday. A type
Planning Center no longer lists (deleted or hidden there) stays on the rule, shown by its
id and "(not in Planning Center)", and never holds until another is picked. It is only the
id while the list is loading or cannot be read, and the field says "Couldn't load the service types." when the read failed.

Conditions cannot be negated — the list is a plain AND — which is why **a service
is live** and **no service is live** are two separate entries rather than one with
a switch. They are not opposites. **No service is live** fails closed: it holds only
when Planning Center says nothing is on, so it refuses while a service is running or
about to start (within the hour before it, or up to half an hour past a start nobody
has begun in Live), and when Planning Center is configured and cannot be read at all.
A service is running while a plan item is live above the plan's **SERVICE END**
header, the moment the recorders close on: Live parked on a trailing item past it is
a service that has ended, so **a service is live** stops holding and **no service is
live** lets teardown through. With no Planning Center configured there is nothing to
check and it holds. It is what a command carries so it cannot be run during setup or
mid-service.

Conditions only **hold** or don't — unlike a trigger they never fire on their own.
"OBS is recording" qualifies a rule that some other trigger started; it is not a
way to act the moment recording begins. Use the matching trigger for that.

A time window requires two 24-hour times in `HH:MM` format (`00:00` through
`23:59`). It may cross midnight, for example `22:00` to `02:00`. Day-of-week
uses the days you tick and matches every day when no days are selected. Both
conditions use the app's time zone (Settings → Advanced → General). A save with
invalid time or day values is refused. The editor and New cue name the field, a blank one
included, and send nothing until it is fixed; the footer reads **Fix it to save**.
That holds for a value an older release stored, too, whatever else is being edited. A malformed condition already stored on
disk does not hold and writes one `[automation]` warning per rule per server run
when evaluated.

A ProVideoPlayer layer condition with no layer named does **not** hold, because
"some layer, I did not say which" would qualify a rule against a layer nobody
chose. That question is **ProVideoPlayer has
something on screen**, which exists separately. For the same reason a layer name
two PVP layers share does not hold either (see
[ProVideoPlayer](integrations/provideoplayer.md#rules)). None of them hold while PVP has
never connected, either: unreachable is unknown, not empty. "Baptism phase is" does not hold at all until the timer has run — including
for "idle", because before it runs we do not know that it is idle.

## Actions

| | |
|---|---|
| Write a log message | nothing but the log entry — the testing tool |
| Send a RossTalk command | a Carbonite or Ultrix command at a target |
| Send an OSC message | to an OSC target |
| Advance PCO Live one item | steps the live plan forward once |
| REAPER transport | Record, Stop or Play, through the same web interface the [REAPER](integrations/reaper.md) integration polls. Record does nothing when REAPER is already recording, and refuses outright when the transport cannot be read — 1013 is a toggle, so pressing it on an unknown is how "start recording" ends one |
| OBS recording | Start or stop OBS's recording over the same obs-websocket connection the [OBS](integrations/obs.md) integration holds — no Companion button in between. Start does nothing when OBS is already recording, Stop does nothing when it is not |
| OBS streaming | Start or stop OBS's stream, on the same connection and with the same start/stop idempotency |
| OBS virtual camera | Start or stop the virtual camera a video call picks up as a webcam, on the same connection and with the same start/stop idempotency |
| Trigger a ProPresenter macro | runs one of your own ProPresenter macros, on a chosen instance — see [Triggering a macro from a rule](integrations/propresenter.md#triggering-a-macro-from-a-rule) |
| Refresh all displays | reloads every connected display |
| Send a stage message | a [stage message](features/stage-messages.md) to Everyone or to chosen groups, optionally as an alert — see below |
| Clear stage message alerts | ends every alert that is running — see below |
| Set a Companion signal from the roster | publishes a value for a Companion Trigger to act on — see [Signals](integrations/companion.md#signals) |
| Press a Companion button | presses one button at a page/row/column. Reports "dispatched", never "on" — see [Pressing a button](integrations/companion.md#pressing-a-button) |
| Fire a ProVideoPlayer cue | a cue from a playlist. ProVideoPlayer always plays it on the cue's own layer |
| Clear a ProVideoPlayer layer | takes whatever is on that layer off screen |
| Clear every ProVideoPlayer layer | blanks every screen PVP is driving |
| Hide / unhide a ProVideoPlayer layer | the layer's hidden flag |
| Mute / unmute a ProVideoPlayer layer | the layer's mute flag |
| Set a ProVideoPlayer layer's opacity | 0 is invisible, 100 is fully opaque |
| Start a baptism session | begins a session at person 1's testimony; does nothing while one is already running |
| Advance the baptism timer | the phase-aware primary press — see below |
| Step the baptism timer back | undoes the last press without losing the session |
| Pause or resume the baptism timer | toggles the running clock; says so when nothing is running to pause |
| Finish the baptism session | closes the in-progress person, freezes the session, and logs it |

> ProVideoPlayer answers every command with "OK" whether or not it acted on it, so
> every ProVideoPlayer action above reads PVP's state back to confirm what it did.
> A command that was accepted and ignored is recorded as a **failure**, not a
> success — which is the opposite of what the log would otherwise show.
>
> There is no action for firing a command onto a layer you choose, because
> ProVideoPlayer does not offer one: its layer-addressed endpoint accepts the
> argument and ignores it, playing the command on its own configured layer. Which
> layer a cue uses is set in ProVideoPlayer, not here. See
> [ProVideoPlayer](integrations/provideoplayer.md).

> **OBS recording**, **OBS streaming** and **OBS virtual camera** need nothing beyond the
> [OBS](integrations/obs.md) integration being set up and connected — they use
> its websocket, not a second one. A command sent while the output is already in
> that state is answered `already recording` / `already stopped` and nothing goes
> to OBS: obs-websocket rejects a redundant `StartRecord` with a request error,
> which would read as a failed command over a recording that is running perfectly
> well. With OBS disconnected the action fails and says so; it never queues.

> **REAPER transport** needs REAPER's web interface switched on — the same
> prerequisite as the [REAPER](integrations/reaper.md) integration, and the same
> host and port. REAPER's Record is a TOGGLE: pressed while it is recording it
> stops the recording, so the action reads the transport first and sends nothing
> when REAPER is already rolling. Stop and Play go out unconditionally.

> **Trigger a ProPresenter macro** needs ProPresenter's Network API switched on
> — the same prerequisite as the [ProPresenter](integrations/propresenter.md)
> integration, and the same host and port. The macro runs on the instance you
> pick, and whatever the macro does in ProPresenter it does here; Stage Utility
> never inspects it.
>
> The macro is identified by its **name**, not by its internal id. Names mean
> the same thing on every machine and survive a re-import, where an id does
> not — so the same rule works in both auditoriums, and re-importing a
> ProPresenter library does not quietly break every rule. The cost is that
> renaming a macro in ProPresenter stops the rule finding it; the action then
> fails with `no macro called "SONG INTRO" on Main` rather than a bare 404.
>
> The macro dropdown lists what every configured instance reports, so an
> instance that could not be read simply contributes nothing — the rule editor
> still opens. When more than one instance is set up and all of them answered, a
> name only some of them have is marked, `DOORS (Main only)`; while any instance is
> unreachable the mark is dropped, because "only" is a claim about the machines
> that answered. A macro already chosen on a rule is always shown, marked, even
> while the machine that has it is off.
>
> A rule whose ProPresenter is **switched off** triggers nothing and says so —
> `Main is switched off` — rather than dialling the last address the card held.

> **Send a stage message** and **Clear stage message alerts** are the
> [stage messages](features/stage-messages.md) feature as automation. Both are
> sent from `Automation`, the same sender a Companion button shows as `Companion`;
> the rule's own name is not in an action's context, so it is not the sender.
>
> **Send a stage message** takes **To** (Everyone, or one or more groups — not
> both), **Message** (1–280 characters) and **Alert** (No unless set; an alert
> takes the screens over for 30 seconds; from `POST /api/action/invoke` it may be
> `yes`, `true` or `"true"` for an alert and `no`, `false` or blank for none, and
> anything else fails and sends nothing). It goes through the same rules as a
> console's send. A rule saved with no groups or a blank message shows **Needs
> setup**, and so does one that ticks Everyone beside a group. A group deleted
> since the rule was saved does not stop the editor opening: the field says the
> choice is no longer offered and keeps it, and the rule **fails** when it fires,
> `not sent: no group has the id g-0a1b2c3d`, sending nothing. Simulate mode
> checks the same rules and answers `would send to Stage (alert): "Walk now"`
> without sending.
>
> **Clear stage message alerts** takes no settings. It ends every alert that is
> running, on every group, and leaves the messages in the thread. With nothing
> running it succeeds and says `no alert was running`.
>
> Each result is an Activity entry like any other, and the messages service logs
> each send and each cleared alert on the [log](ops/updates-and-logs.md)
> (`[messages] sent to …`, `[messages] alert … cleared by Automation`).

> **Advance the baptism timer** is one action, not four. It does whatever the
> [baptism timer's](features/servicecue-and-baptisms.md) own operator panel
> would do right now — start a session, begin person 1 once a grouped session
> arms, close a testimony or a baptism, move to the next person — so a single
> [Button](reference/widgets.md#control) set to that App action, or a Companion key, runs the whole
> service and nobody has to know which press is legal in which phase.

## Commands

A **command** is a rule triggered by **Called by name** rather than by anything
happening in the building. It runs only when something calls
`POST /api/cues/<name>` with a bearer token, so it is how a voice assistant, a
script or Home Assistant reaches Stage Utility. A page on this app's own origin
needs no token — that is how a [Button](reference/widgets.md#control) on a console
or on Home fires, and such a call is logged as `console`. A Button set to
Companion or App action saves a command of its own, made the moment it is picked,
that belongs to that Button; it is listed under
[Belongs to a button](#belongs-to-a-button), and **List it with the other
commands** on the Button (or here) releases it into the list.

Getting commands into Home Assistant — and from there into Apple Home — is the
[Home Assistant integration](integrations/companion.md#the-integration): install
it from HACS, give it this server's address and a command token, and every command is a
switch or a button there. A generated
[YAML fragment](integrations/companion.md#the-generated-yaml) is the fallback
for an install that cannot run a custom integration.

**For setup and teardown, not for commands during a service.** Turning the projectors
on before a rehearsal, turning the foyer televisions off after. Every command imported
from Companion carries the **no service is live** condition, and refuses with a
sentence — *"Sunday Service is live"* — while a service is running or about to
start, and when Planning Center cannot be read.

A command's editor has an **Allowed during a service** switch that is the same
condition in one control: off (the imported default) refuses the command while a
service is live or about to start, on removes the condition and lets it fire
whenever it is called. A command made with [New command](#creating-a-command) starts with it on. The Commands tab marks every one that is on with a
clearly visible **any time** badge, so the ones that can fire mid-service are
easy to spot in a long list. A pair's row carries one badge over both halves,
and reads **any time** if either half can fire — each half is evaluated against
its own conditions, so one unguarded half is a pair that can fire mid-service.
Its switch, in the pair's dialog, writes both halves at once.

The **Commands** tab is one list. Each row carries badges for what is true of
the command: **Home Assistant** when it has an entity there (pairs as switches,
single commands as buttons) and nothing when its Home Assistant switch is off,
**Voice** when it has a spoken name, and **any time** when it can fire during a
service. Beneath the line saying what it does, **Used on** lists the screens
whose Buttons name it, one chip per screen and Home among them, or *nothing yet*.
An ON/OFF pair is ONE row, named by the words it is spoken as, and is used by its
base: a Button on either half counts. Pairs come first, then single commands,
each alphabetical. Every rule with a trigger other than Called by name is on the
**Rules** tab.

A row is a summary: the enable switch, the name and the command name, an **Off** pill
while it is disabled (it can still be run by hand), **Confirm first** when it is set to
ask twice, any former names, the badges, the one-line *when … then*, **Used on**, and a **Run** button
(see [Run by hand](#run-by-hand)). Pressing the row — anywhere but the enable
switch or Run — opens the editor in a dialog over the list, so the list and the
tabs stay where they are. **Test** and **Delete** are in its footer beside
**Cancel** and **Save**; Escape, the overlay and Cancel all discard the draft, and
a save the server refuses leaves the dialog open with the change still in it.
Deleting asks first, naming the commands that go and the screens whose Buttons press them. A pair is deleted `_on` rule first; if the `_off` rule then fails, the toast says so, the list shows the half that is left, and it is deleted from its own row. The editor's header repeats **Used on**. Where a command is used is read again
whenever any view is added, removed, renamed or saved, from this page or anywhere
else, after a short pause, so the chips follow a Button as it is added or deleted.

Adds, edits and deletes are each logged on `/log` under `[automation]`, with the
rule's name and id, so a bulk delete leaves a record of exactly which rules went. A
save, delete or **Test** the editor could not complete is logged there too, as
`could not save a rule (<id>): <reason>`, with the id of the half that failed.
A command's name is on its add line, and a line of its own says when a command's name
changes or a rule stops being a command, which is where to look when a console button
reads **Unbound**.

A pair opens ONE dialog. **This pair** holds the settings that belong to the
pair rather than to one direction of it — Home Assistant, Allowed during a
service, State variable, Room — and a **Turn on** / **Turn off** control below
it swaps the fields that differ: command name, spoken as, former names, the button
it presses, cooldown, once per service, enabled. Saving writes both halves, and
the pair's own settings land on the `_on` rule. **Test** fires the half that is
selected and says which.

A command's editor has a **Home Assistant** switch under Allowed during a service.
Off, the command is voice-only: no entity is created for it, it is left out of the
generated YAML and the manifest, and loses its Home Assistant badge.
`POST /api/cues/<name>` still fires it. For a pair the switch covers both halves
— one switch, hidden or shown together — and Home Assistant removes the entity
within a few seconds, breaking automations there that refer to it. See
[Keeping a command out of Home Assistant](integrations/companion.md#keeping-a-command-out-of-home-assistant).

The **Search** tab filters live across the Commands, the Rules and Belongs to a
button, each under its own heading, by rule name, command name, spoken name,
former names, a Companion button's label, the trigger and action's own names, and
the names of the screens a command is used on and the labels of the Buttons that
name it. A pair shows whenever either half matches.

| | |
|---|---|
| **Command name** | `lower_snake_case`, unique across rules — and across every command's former names. This is the URL |
| **Former names** | names this command still answers to, kept when its Companion button was relabelled and the command renamed to match. Up to five, oldest dropped first. Remove one and that URL stops resolving |
| **Spoken as** | what you say to the assistant. Becomes the name the Home Assistant integration shows and the friendly name in the generated Home Assistant config. A trailing "on" is taken off, because Home Assistant supplies the verb. Left blank, the integration calls the command by its command name with capitals (`foyer_tvs` is *Foyer Tvs*). The generated config keeps the naming it has always had, so a regenerated file renames nothing already in Home Assistant: blank falls back to the rule's name, then the command name as typed, and the trailing "on" comes off a switch's name only, never a script's. Text is written into the file as typed: control characters are escaped, and `{{`, `{%` or `{#` in a switch's name is wrapped in `{% raw %}` because Home Assistant reads a switch's name as a template |
| **Name** | a rule's name cannot be blank or only spaces; the server refuses one with a `400` |
| **Room** | where the thing is. Recorded in the log; nothing routes on it |
| **Home Assistant** | on by default for a command imported from Companion, and off for one made with [New command](#creating-a-command). Off keeps the command out of Home Assistant and Apple Home entirely, leaving it callable by voice and by HTTP. A pair's two halves share one setting, stored on the `_on` half |
| **State variable** | in **This pair**, for an ON/OFF pair only, and required for a [toggle](integrations/companion.md#toggle-buttons) pair whose halves press one button. Saved on the `_on` rule. Either a Companion **custom variable** your own buttons set — `projectors_state`, or `custom:projectors_state` — or a **module variable** a connection publishes for itself, `<connection label>:<name>` as in `Booth-Overhead-Light:power_state`. The generated Home Assistant switch then reports what the device is doing rather than what it was asked to do, and a call asking for the state it is already in presses nothing. A button that drives a smart plug, television, projector or OBS has its module variable offered here already, marked `(inferred)`. Blank leaves the switch optimistic. See [Real state](integrations/companion.md#real-state) and [State from Stage Utility](#state-from-stage-utility) |
| **Learning** | shown in **This pair** for a pair with no binding whose connections have no verified module row: the app probes them for candidate variables and binds one by watching what moves when you press the pair on and off. **Learn again** forgets what it found and probes again. See [Learning a state source](integrations/companion.md#learning-a-state-source) |
| **Ask twice** | the first call is answered with a confirmation and does nothing; a second call within 30 seconds, carrying it, runs it. A confirmation is single use and lapses after 30 seconds — a replayed one is answered with a fresh confirmation, never a second press |
| **Once per service** | honoured on a call as well as on a trigger: a second call in the same service occurrence is refused `once-per-service` |

The rule's own conditions, cooldown and enable switch all apply to a call exactly
as they do to a trigger — a command is a rule, not a second path through the engine.
Every call, allowed or refused, is in the Activity log with the calling token's
label.

A call that reaches the action answers `200 {ok, detail, outcome}`: `outcome`
is `fired`, `simulated` or `failed`, the same words as [Run by hand](#run-by-hand),
and Home Assistant reads it. A refused call answers `409 {error, reason}` (see
[API](reference/api.md)).

**A bound command only presses when it needs to.** When a command is half of a pair with
a [State variable](integrations/companion.md#real-state), the variable is read
before the press. If it already says what the call is asking for, nothing is
pressed and the answer is `200 {ok: true, detail: "already on", state: "on",
skipped: true}` — mirrored for off. This is checked before the command's cooldown,
so a repeated call is answered "already on" rather than refused `cooldown`.
From the moment a press is sent until eight seconds after it, the last press is
what a repeat is compared against rather than the variable, which lags it by
however long Companion takes to poll the device — the same state answers
`already on (just pressed)` (a repeat that arrives while the press is still
being sent waits for it, and answers `ok: false` with its failure if it fails),
the opposite presses. Every guard (disarm, the
command's switch, its conditions) is asked again after the variable is read, so
disarming while a call waits on the read stops it. See [The settle
window](integrations/companion.md#the-settle-window). The Activity log records it as its own
outcome, `skipped`, not as a suppression: nothing refused the call.

```
09:14:02  Projectors ON    —    skipped: already on, not pressed
```

A state that cannot be read — the variable missing, Companion unreachable, a
value matching neither — **presses**, and the answer carries `state: "unknown"`.
A read never stops a press, though an unreachable Companion delays one by up to
three seconds. Only a call is checked this way; a rule the engine
fires from a trigger of its own presses without reading anything.

A command that presses a Companion button remembers which button, not just where it
was: if somebody moves it, the coordinates follow it and the rule's row says so;
if it is gone, the command answers `button-missing` and presses nothing rather than
pressing whatever is now at those coordinates; if it is RELABELLED, the command is
renamed to match and the old name keeps answering. See
[When a button moves](integrations/companion.md#when-a-button-moves) and
[When a button is renamed](integrations/companion.md#when-a-button-is-renamed).

Set the whole thing up under [Companion](integrations/companion.md#calling-a-command-by-name):
the button picker, the ON/OFF and single-button import, the tokens and the Home
Assistant paste.

### Belongs to a button

A Button set to press a Companion button or an app action keeps that press as a
command of its own. It is an ordinary Called-by-name rule with one extra field, so
Simulate, Disarm, the cooldown and the Activity log apply to its presses, and it
is listed here rather than among the commands somebody wrote. **Belongs to a
button** is collapsed under the Commands list, with the count, and is not drawn
when nothing belongs to a button. Each row says which screen and Button it belongs
to, and has **List it with the other commands**, which releases the rule so it
shows in the list above, where Home Assistant, a spoken name and the rest can be
set.

When the Button goes the rule is **kept, never deleted for you**. The row reads
**Button removed** (the Button was deleted, or its screen was) or **No longer used
by its button** (the Button is still there and now presses another command), and
gains **Delete**. The server says it once on the log:

```
[automation] btn_shutter belongs to a button that is gone (Booth console); kept, delete it from Automation
```

### Creating a command

**New command** and **New rule** open a dialog, on a manual command and on an
automatic rule respectively, already past the first step, which is the kind and
which **Back** still reaches. **Nothing is saved until Create**: Cancel, Escape,
the close button and the overlay all discard it.

| | |
|---|---|
| **Manual command** | fires only when something fires it — its Run button, a Button on a console, Home Assistant or voice. It never fires by itself, so it starts **on**, with a cooldown of 2 seconds |
| **Automatic rule** | fires on its own when something happens. It starts **off**, with a cooldown of 30 seconds, and **Review** says to watch it with a log message before giving it a real action |

The steps that follow depend on the kind. An automatic rule: **When**, **If**
(optional — **Skip** leaves it empty), **Then**, **Name and safety** (name,
cooldown, once per service), **Review**. A manual command: **What it does**, **Name and
where it fires** (name, **Home Assistant**, **Allowed during a service**), **On a
console** (optional), **Review**. The sidebar shows each finished step's choice and
goes to any step whose earlier steps are finished; **Review** has a **Change** link
on each row. A step with a required field — a RossTalk target, a meter key — will
not move on until it is filled, by the same check the editor's
[Needs setup](#needs-setup) uses.

**Review** shows what will be made and the **On** (a manual command) or **Enabled** (an automatic rule) switch, which you can flip before Create. Switching an automatic rule on says it will fire on its own from the moment it exists; Simulate mode still applies.

A manual command is made with **Home Assistant off** and **Allowed during a service
on**: it is voice-only and console-only until you switch Home Assistant on, and it
carries no [service guard](#commands) unless you switch that off. The command name is
derived from the name you type, `lower_snake_case` with accents folded to their letter ("Café" is `cafe`) and at most 60 characters, and shown read-only on
Review. It is never one that another command, a former name or a
[built-in](#built-in-commands) holds — a clash gets `_2`, `_3` — and a name that would
end in `_on` or `_off` gets `_cue` after it: "Projectors on" is `projectors_on_cue`.
The manifest reads `projectors_on` with no `projectors_off` as half of an ON/OFF
pair and leaves it out of Home Assistant and out of the Buttons on consoles,
so the command would read **Unbound** on the console it was put on.

**On a console** lists the consoles that have a layout of their own — not a wall
view, a calendar console or Home — and adds a **Button** bound to the new command
to each one ticked, after the command is made. The button goes under the lowest object
in the layout, in the column of the layout's last button and sized and styled like
it; with no button to copy it is the widget's default size, centered, with its text
sized to fit its name. The label is yours, or the command's name when blank. A
full-canvas background is not counted as content. When nothing fits below the other
objects the button sits against the bottom edge and the confirmation says so. Drag it where you want it in the layout editor.

The buttons are written through the views API with the layout's revision, so a
console someone has open in the layout editor is refused rather than overwritten
(one retry, from a fresh read). **A refusal does not undo the command**: it stays made,
the other consoles keep their buttons, and the dialog stays open on a panel naming
which console did not get one and why, with the command name to bind by hand. Each
Create that touches consoles writes one line to `/log`:

```
[automation] cue button for projectors_on_cue added to "Booth console"; failed on "FOH iPad": This view was changed by someone else …
```

`/automation?new=manual` opens the dialog on a manual command, already past the first
step, for a link from another page to use; the address moves to
`/automation/commands` and keeps the parameter, which is dropped once the dialog
is open, so a reload does not open it again.

### Editing a command

A rule's editor is one page. A **manual command** — a command that is not half of an
ON/OFF pair — has no **When** or **If** in it: a box says **Runs only when called**
and holds **Make it automatic**, and the action, Home Assistant, Allowed during a
service and cooldown follow, with the command's own fields (command name, spoken as, room,
former names, once per service, ask twice) below. A command that carries conditions
other than the service guard shows them under **Also only when**, so they can still
be read and removed; the manual kind does not add one. An **automatic rule** has
**Make it manual** beside **When**. A pair's halves have neither.

Converting changes the draft, and nothing is written until **Save**. It keeps the
action, name, enabled state and cooldown.

- **Make it manual** gives the rule a command name derived from its name, as above, with
  Home Assistant off.
- **Make it automatic** leaves the trigger empty for you to choose; **Save** waits
  for one. The command name, spoken name and former names go with the trigger.

**A command that stops being one is asked about first.** Saving **Make it automatic**
asks before it writes: the command name goes, so `POST /api/cues/<name>` stops
finding it and a Button on a console bound to it reads **Unbound**, and when
Home Assistant had an entity for it that goes too, with the automations there that
refer to it. Saving a rule made manual whose Home Assistant switch you then turned
on asks as well, because Home Assistant gets a new entity a pasted YAML fragment
will not have.

**A conversion never renames a command.** Making a command automatic and then manual again
before saving puts back the trigger as it was when you left it — name, former
names, spoken name and room, edits included.

**Renaming a command repoints its Buttons.** While the name field differs from
the saved one, the dialog lists, above its footer, each screen and Button that
names the command or any of its former names (the same places the **Used on**
chips show). **Save** writes the rule, with the old name added to its former
names so a URL, a Home Assistant call or a Companion button still using it keeps
working. It then reads where the command is used **again**, because the list on
screen is as old as the page, and points each Button found at the new name
through the views API, with the layout's revision: a screen someone has open in
the layout editor is refused rather than overwritten, after one retry from a
fresh read. A Button inside a container is reached, and a Button that now names
another command is left alone. A screen that refuses is named in the dialog with
the reason, and the dialog stays open over it; **the command stays renamed** and
the other screens still follow. If where it is used cannot be read, nothing is
repointed, the dialog says so, and the old name keeps working as a former name. A
name the server refuses repoints nothing. A save that touches screens leaves a
short line on `/log` (the count and the screens, and how many refused), and one
more line for each screen that refused, with its reason:

```
[automation] renamed take_screens to take_the_screens; repointed 3 buttons on Booth, FOH; 1 refused
[automation] could not point the buttons on Home at take_the_screens: This view was changed by someone else …
```

**Make it automatic** shows the same list as a warning (*reads Not set*) and
repoints nothing: the command is gone, so a Button that named it has nothing to
press until somebody picks another. A pair is not renamed from here: each half's
command name is shown and cannot be edited.

### Built-in commands

Some commands need no rule behind them. Stage Utility ships them, and they appear
wherever a command appears — in the command manifest, in Home Assistant, on a command
button, at `POST /api/cues/<name>` — without anything being saved. They are not
on the Automation page, they are not in a config export, and they cannot be
edited or deleted.

Switches, listed while the integration is switched on under Settings → Integrations:

| Command | What it does | State |
|---|---|---|
| `obs_record_on` / `obs_record_off` | OBS recording | `app:obs.recording` |
| `obs_stream_on` / `obs_stream_off` | OBS stream | `app:obs.streaming` |
| `obs_virtual_cam_on` / `obs_virtual_cam_off` | OBS virtual camera | `app:obs.virtualCam` |
| `reaper_record_on` / `reaper_record_off` | REAPER recording | `app:reaper.recording` |

Two more per ProVideoPlayer layer, named from the layer — `Lower Thirds` becomes
`lower_thirds`:

| Command | What it does | State |
|---|---|---|
| `pvp_<layer>_shown_on` / `_off` | shows and hides the layer | the layer is not hidden |
| `pvp_<layer>_muted_on` / `_off` | mutes and unmutes the layer | the layer is muted |

**Shown** is the operator's direction: the switch is on when the layer is on
screen.

Buttons, which are momentary:

| Command | What it does | Listed while |
|---|---|---|
| `pvp_<layer>_clear` | takes everything off that layer | ProVideoPlayer is on |
| `pvp_clear_workspace` | blanks every PVP layer at once | ProVideoPlayer is on |
| `pco_advance` | steps Planning Center Live forward one item | Planning Center has credentials saved. While it is not connected the command stays listed as unavailable, and pressing it answers `409 integration-offline` |
| `display_refresh` | reloads every display | always |

Each switch reports what the gear is doing, from the same connection that drives
it, and each is idempotent — "start the recording" said twice while it is
recording answers `already on` and sends nothing. None of them involve
Companion, and none carry the **no service is live** condition: a panel button
has to work during a service.

**The names are reserved.** A rule that tries to take one, as its command name or as
a former name, is refused with *"obs_record_on" is a built-in command*. The
per-layer ProVideoPlayer names are the exception: they are made from your own
layer names, so reserving `pvp_lyrics_shown_on` would refuse a rule that was
legal until somebody renamed a layer. A rule holding one of those simply
suppresses that layer's built-in, exactly as below.

A rule saved before these existed and already holding one keeps working; the
built-in with that name is left out instead, and the server log says which and
why:

```
[cues] built-in obs_record not offered: rule "REC on" owns obs_record_on
```

That pair can be deleted whenever you like — the built-in appears in its place,
under the same name, so nothing in Home Assistant has to be repasted.

The set changes when an integration is switched on or off, when Planning Center
connects, and when ProVideoPlayer reports different layer names. The command
manifest's version moves with it, so an integration re-reads. A ProVideoPlayer
that goes offline keeps its layers listed, reading unknown, rather than removing
every entity until it comes back.

### State from Stage Utility

A command that does not press a Companion button has no Companion variable to read,
and does not need one — Stage Utility is already talking to the device. Those
bindings are written `app:<source>` and are offered in the **State variable**
select whenever the integration behind them is set up.

| Source | Reads |
|---|---|
| `app:reaper.recording` | `on` while REAPER is recording, `off` while it is connected and not, unknown while it is not connected |
| `app:obs.recording` | `on` while OBS is recording — a paused recording is still a recording — `off` while it is connected and not, unknown while it is not connected |
| `app:obs.streaming` | `on` while OBS is streaming, `off` while it is connected and not, unknown while it is not connected |
| `app:obs.virtualCam` | `on` while OBS's virtual camera is running, `off` while it is connected and not, unknown while it is not connected |
| `app:youtube.live` | `on` while YouTube is broadcasting, `off` while it is connected and not, unknown while it is not connected |
| `app:resi.live` | `on` while Resi is broadcasting, `off` while it is connected and not, unknown while it is not connected |
| `app:pvp.layer-hidden:<name>` | `on` while the ProVideoPlayer layer called `<name>` is hidden, `off` while it is shown, unknown while PVP is not connected |
| `app:pvp.layer-muted:<name>` | `on` while the ProVideoPlayer layer called `<name>` is muted, `off` while it is not, unknown while PVP is not connected |

The two ProVideoPlayer sources take a layer NAME, matched the same way the PVP
actions match it — trimmed, and case-insensitively. `<name>` is everything after
the second colon, so a layer called `Lower Thirds: Speaker` is written
`app:pvp.layer-hidden:Lower Thirds: Speaker`. Renaming the layer in PVP stops
the reading, exactly as it stops the action: the state then reads unknown with
`No PVP layer called "<name>"` rather than reporting the layer as shown. Two
layers of one name read unknown too — PVP allows the duplicate, and a switch
that silently picked one of them would report a layer nobody chose. The action
refuses the same name, so the switch and the command fail together.

`app:youtube.live` and `app:resi.live` are read-only: there is no action here that
starts or stops a broadcast on either platform. Bind a pair to one when the command
that goes on air is something else — an operator's own Companion button, or a command
that starts the encoder feeding it — and the switch then reports what the
platform says rather than what the button asked for.

A pair is bound to one of these without anybody choosing it when its `_on` half
is one of the actions that starts what the source watches:

| ON half | Bound to |
|---|---|
| **REAPER transport** → Record | `app:reaper.recording` |
| **OBS recording** → Start recording | `app:obs.recording` |
| **OBS streaming** → Start streaming | `app:obs.streaming` |
| **OBS virtual camera** → Start virtual camera | `app:obs.virtualCam` |
| **Hide a ProVideoPlayer layer** | `app:pvp.layer-hidden:<the layer it names>` |
| **Mute a ProVideoPlayer layer** | `app:pvp.layer-muted:<the layer it names>` |

Unhide and Unmute imply nothing as an ON half: their "on" direction is the
opposite one, so a pair built that way is left unbound rather than bound to a
source it would report backwards.

It is the only answer there is, and the two values are fixed at `on` and `off`,
so the value rows are not offered. Setting **State variable** to anything else on
that pair overrides it.

Such a pair is a switch in Home Assistant like any other, reports a real state,
and is idempotent — "start the recording" said twice while it is recording
answers `already on` and sends nothing, which matters because REAPER's Record is
a toggle and because OBS rejects a redundant start outright.

None of them involve Companion: the command drives the recorder directly and the
state comes off the same connection, so there is no button to build and no
module variable to wait for.

## Firing an item on time

A plan usually has an item nobody remembers to fire — doors, a pre-roll, a
countdown. Pair the **Plan item is due** trigger with the **Advance PCO Live one
item** action and it fires itself.

Pick the item by title from the dropdown, or type one. The match is a
case-insensitive substring, and it is matched by **title, not id** — ids are new
objects every week, so a title is the only thing that survives to next Sunday.
**Renaming the item in Planning Center stops the rule**, silently. Nothing else
will tell you.

**Relative to** chooses what the offset counts from:

- *The item's own time* — when that item is scheduled.
- *The service start* — the service time, ignoring where the item sits.

A negative offset fires early, positive late. Left untouched it is **0** — right
at the moment itself.

### How an item gets a time

Planning Center puts **no time on a plan item**. It publishes a length and a
position, and the clock you see beside each row is arithmetic. Stage does the same
arithmetic, so an item's time is one of two things:

- **Exact** — a **plan time** whose name matches the item's title. Add one in PCO
  (Plan → Times) called `Doors` and the item called `Doors` is pinned to a real
  clock that holds even when the service runs long. When several services share a
  plan time name, the item takes the one nearest its own service start: the latest
  at or before it, else the earliest after.
- **Estimated** — otherwise, the service time plus the running total of item
  lengths, anchored on the `SERVICE START` header (a header whose title contains "service start", unless
  PRE, POST, BEFORE or COUNTDOWN TO comes directly before it). This matches the plan editor,
  and it drifts exactly as the plan does: an item that runs four minutes long
  pushes everything after it four minutes late.

Estimated times are dependable **above** the service-start header — nothing has run
yet, so there is nothing to drift. That is the doors case. For anything mid-service,
add a plan time or anchor on the service start.

### What it will not do

**It never jumps.** PCO's API has no jump action — next and previous are all it
offers — so the rule takes exactly one step. It cannot skip ahead to an item, and
it will not step repeatedly to get there: that would fire every item in between,
live.

Because of that, set **Only if the next item is** on the action. If the plan is not
sitting where the rule expected, it does nothing and logs why. Leave it blank only
when you genuinely want an unconditional single step.

The check asks Planning Center where Live is at the moment of the step, not the
last poll, and steps run one at a time in the order they fired. Two rules firing
together cannot both see the same item next: the second sees where the first left
the plan and skips. If Planning Center cannot be read, the step fails rather than
trusting an older reading. A simulated run asks Planning Center nothing and judges
the last poll.

**It never takes control.** The action is permission-gated, not possession-gated:
the connected account has to be permitted to control Live for that service type,
and if it is not, PCO's own refusal appears in the Activity log. Stage will not
seize control from whoever is driving.

### Before you arm it

Run it in simulate mode for a full weekend and read the Activity log. Every
outcome is recorded, including skips and the reason for them.

## Safety

**Simulate mode** (on by default) — rules evaluate fully and the resolved action is
logged, but nothing reaches a device. An action still checks what it would refuse live
(an OSC address that does not start with `/`, a RossTalk command with a bad parameter, an
unknown or switched-off target), so a rule that would fail on air fails in simulate too, with
the same reason. Leave it on while you build.

**A failed save** — removing a rule or switching it off applies at once and stays in effect if its save fails; it is saved again when the disk takes a write ([When a target or rule will not save](ops/reliability.md#when-a-target-or-rule-will-not-save)).

**Per-rule enable and Run by hand** — the enable switch is on the row, beside a
**Run** button. See [Run by hand](#run-by-hand).

**Disarm all** — stops every rule at once regardless of its own switch, and persists
across a restart, and refuses a manual run too. It takes effect the moment it is
asked for, including on a rule partway through a pass or a command waiting on its
state read. If the setting cannot be saved, automation stays disarmed, the
request fails with the reason, and `/log` says
`[automation] settings not saved`; the next settings save that lands writes the
disarm with it, and until one does, a restart forgets it. Arming waits for its
save, so a failed one leaves it disarmed. Turning **Simulate** on behaves the same way. Simulate is for
building; disarm is for stopping.

### Run by hand

**Run**, on every rule row — a command made with [New command](#creating-a-command) has one from the moment it exists — fires the rule's action once, now. It is explicit
operator intent, so it bypasses what decides *when* a rule fires: the trigger, the
conditions, the cooldown, once per service, and the rule's own enable switch — a
disabled rule can be run. It does not bypass what decides *whether* anything may
act:

- **Simulate** — a run in simulate mode is logged as `simulated` and sends
  nothing. The row says so.
- **Disarm all** — while disarmed the button is disabled, and the server refuses
  the request with `409` and the reason.
- **Ask twice** — a command with that switch on needs a second press
  within five seconds: the first turns the button into **Run it?**, and it lapses
  back if nobody presses again. The server also refuses such a rule with `428`
  unless the request says `confirmed: true`, so a stray API call cannot skip the
  question.

Under the row's summary a line says what happened, until the next run or a page
reload: *Run by hand at 8:45:30 PM · done*, *Simulated at … · nothing was sent*,
or *Run by hand at … · failed: <reason>*. An action that cannot do its job right
now — a baptism action with the timer idle, a Companion press whose button has
gone — fails with its own reason, and that is the line.

A run is logged in the Activity log with the reason `manual` and who ran it
(`console` for the app's own pages, a token's label for an API caller), and on
`/log` as `[automation] "<rule>" run by hand from <caller>: <outcome>`. It sets
the rule's last-fired time, so a later automatic fire inside the cooldown is
suppressed. It does not use up **once per service**.

**Test** in the editor's footer is the same run, by the same route, for the saved
rule: it respects simulate and disarm, and asks first when the rule is set to
**Ask twice**. While the half on screen has unsaved changes it is disabled,
and its tooltip says to save first: it would fire the saved version, not the one
being edited.

A pair's row has one Run button per half, **Run on** and **Run off**, stacked on
a narrow screen. Each runs its own rule exactly as above: it asks first when that
half is set to **Ask twice** (the other half is not armed by it), is
disabled while disarmed, and reports under the row on its own line, prefixed
*On:* or *Off:*.

On a pair bound to a state, a Run is the same press a call makes. A Run while a
call's press of the same state is still being sent waits for that press and
reports how it ended (*done*, or the failure), rather than pressing a toggle
twice, and a call in the eight seconds after a Run's press is compared against
that press, not against a reading that has not caught up. A Run reads no state
itself: it presses whatever the device is doing.

**Cooldown** — a value oscillating across a threshold produces real crossings each
time. The cooldown stops one flapping sensor firing repeatedly.

**Restart seeding** — the first snapshot on each channel after startup establishes a
baseline and is never evaluated, so an update or crash mid-service cannot read it as
a change and fire everything at once.

**A rule with a missing or invalid param** — see [Needs setup](#needs-setup)
above; a rule saved with a problem runs turned off rather than with a param the
action cannot use.

**A rule this build does not understand** — `automation-rules.json` travels: it is
exported, restored onto other machines and hand-edited. A rule naming a trigger,
condition or action this version does not have is refused and reported rather than
guessed at. An unknown **condition** fails closed and names itself in the activity
log, so the rule does not fire. An unknown **action** is logged as failed. An
unknown **trigger** has no channel, so the rule simply never fires. Nothing about a
rules file can stop the server, whatever is in it; anything it could not evaluate
appears on `/log` under `[automation]`.

The activity log records suppressions as well as fires, with the reason:

```
14:02:11  Roll opener      rosstalk.command "CC 1:05"   sent
14:02:11  Cool the room    —                            suppressed: cooldown (19s left)
14:02:40  Stream crosspt   rosstalk.command "XPT 3:7"   SIMULATED
```

RossTalk has its own simulate switch, independent of the engine's. A command
reaches the wire only when both are off — the engine's does not cover a manual send
from a layout button, and RossTalk's does not cover other actions. The log shows
which one suppressed a send.

## Your first rule against real gear

Off-air, in this order:

1. Build the rule with **Write a log message**. Arm it. Watch a real service.
2. Confirm the log shows it firing at the right moment, once.
3. Swap in the real action, leaving simulate on. Confirm the log shows the exact
   command it would send.
4. Turn simulate off, with something harmless as the action.
