# Layout editor

The custom-layout editor: how objects are placed, how they behave on a window
that is not the shape they were designed for, and how the look is reset.

Reach it from **Screens**, then **Edit layout** on any view with a custom layout.

## The inspector

Select an object and its settings appear on the right, in three sections that are
always in the same order. The panel is dragged wider or narrower from its left
edge and remembers the width; double-click the edge to reset it. Whatever the
width, every row fits inside it, stacking its controls when it gets narrow,
and the panel never scrolls sideways.

![The layout editor on a wall layout: the canvas, the layers list and the inspector](../images/layout-editor.png)

| | |
|---|---|
| **Content** | what this widget shows — the channel a mic tile reads, the mode OBS status watches, the text of a text object. Different for every widget type, and absent for the ones that have nothing to choose |
| **Look** | how it is drawn — surface, tint, font size and weight, color, alignment, corner radius, border. The same controls for most widgets; a widget that draws no text, or sets its own type, is not offered the text rows it would ignore (see [Q-SYS](widgets.md#q-sys)) |
| **Place** | where it sits — position, size, and how it behaves when the window is not the shape it was designed for |

The split tells you where to look: anything that changes the NUMBER is in
Content, anything that changes how the number is DRAWN is in Look.

**Content is hidden entirely** on a widget with nothing to configure — a clock
showing the time needs no source — rather than left as an empty heading.

See [Widget reference](widgets.md) for what each widget's Content settings mean.

### How the controls look

Every widget's settings are drawn from one set of rows, so they look and behave the
same on every widget, and a change to the set reaches all of them.

- **Label beside the control.** A label too long for its column, or a panel narrower
  than about 290px, puts the label above the control instead of cutting it off.
- **A short choice is a track.** Up to four options draw as a row of segments with the
  chosen one raised. When the words together fit beside the label, the track sits
  beside it; when they are wider, the track runs full width under the label.
- **A long list is a dropdown.** Five or more options, or words too long even for a
  full-width track, become a dropdown. Whether a choice is a track or a dropdown
  depends on its words, never on which widget it belongs to.
- **A setting that does nothing right now is not shown.** Lyrics shows **Width** only
  with the tag beside the words, and its **Underneath** settings only while **Show
  what comes next** is on. Change the setting that decides it and the rows appear.
- **A switch** has its label at the start of the row and the switch at the far end.

## Starting from something

A custom view can start blank or from a built-in layout. **Screens → New view →
*Custom Layout*** offers **Start from**: *Blank canvas*, *Dashboard template*,
*Confidence Monitor template*, and three Ultritouch strips, one per panel, each
a row of unbound Buttons and a countdown on that panel's canvas. Every
template is built as ordinary editable objects rather than a fixed rendering —
so it is a starting point you take apart, not a mode.

![A lobby screen built in the layout editor: a heading, the clock, the countdown and a line of text](../images/wall-lobby.png)

Inside the editor, **Replace** does the same thing to a layout that already
exists, and lists your **saved layouts** underneath. **Save as layout**, on the
same toolbar, is what puts one there: a named copy of the whole canvas, global,
and recallable onto any view.

Replacing swaps the canvas outright, and **Undo** takes it back.

## The widget shelf

Under the canvas, while you are editing, sits the shelf: every widget, with the
groups (by what a widget reads from) listed down its left side and the widgets
beside them. Click a group to jump to it; scrolling the widgets keeps the list
in step. The shelf has a fixed height and scrolls inside itself, so the canvas
keeps its shape and the page scrolls before either is squashed.

- **Click** a widget to add it, **drag** it onto the canvas to place it where you
  drop it. Nothing covers the canvas, so several in a row is several clicks.
- **Search** over the shelf matches a widget's name, its description and its
  group. **Enter** adds the best match, which is outlined while you type: a
  match on the name beats one on the description or group, so "time" adds Timer;
  **Esc** clears the search, and **Esc** again returns to the canvas. Groups with
  nothing left are dimmed.
- **⌘F** (**Ctrl F** on Windows and Linux) opens the shelf if it is folded and
  puts the cursor in its search, anywhere in the editor except inside another
  text field, where the browser's own find keeps working. The toolbar's **Add
  object** does the same. ⌘A is not used: Select all is the browser's.
- **Fold** collapses the shelf to one line showing the widget count and the
  shortcut. The shelf stays folded or open the way you left it, per browser.
- Pointing at or focusing a widget reads its description along the foot of the
  shelf; a dimmed one adds that its integration is not set up.
- **Hide what is not set up** removes the widgets whose integration you have no
  gear for, from the shelf and from the right-click (or tap and hold) Add menu
  alike. Left off, they stay listed but dimmed, which is the right default while
  you are still connecting things.

Drawing a box on the canvas asks **What goes here?** with the same widgets as a
list.

Right-clicking the canvas — or tap and hold on a touch screen — offers the same
catalogue as a menu.

One tile, **Button**, under Control, presses a Companion button, an app action or a
command; its **Presses** setting chooses (see [Control](widgets.md#control)). The
OSC and RossTalk buttons keep tiles of their own.

## Groups you reuse

Select a container and press **Save as group** on the object toolbar. It keeps
the container and everything in it under a name, in a global library, and the
group list in the editor's sidebar inserts it into any view — the way a saved
layout works, for a piece of one rather than the whole thing.

Useful for the block you build once and want on four screens: a clock, a
countdown and a section chip arranged the way your team reads them.

## Placing objects

Objects are stored as fractions of the canvas (0–1), never pixels, so a layout
looks the same on a 1080p screen and a 4K one.

### The object toolbar

Above the inspector, for the selected object: **Snap to grid**, **Lock**,
**Save as group** (containers only), bring to front / forward / backward / back,
**Duplicate**, and **Delete**. A child of a container also gets **Move out of
container**, which is the only way back out once something is nested.

**Lock** freezes an object's position and size — it can still be selected,
restyled and reconfigured, but not dragged, resized, snapped or deleted. Locking
a container locks everything inside it. The layer list beside the canvas carries
an eye per object, which hides it while you work on what is underneath.

**Keyboard.** **Delete** or **Backspace** removes the selection; **⌘C**, **⌘V** and
**⌘D** copy, paste and duplicate it (**Ctrl** on Windows and Linux), pasting and
duplicating with fresh ids all the way down a container; **⌘F** opens the
[widget shelf](#the-widget-shelf)'s search. The first three do not act while the cursor
is in a text field. There is no arrow-key nudge.

### Canvas shape

The **Canvas** popover sets the design canvas, either from a preset —

Landscape 16:9 · Portrait 9:16 · Standard 4:3 · Widescreen 16:10 ·
Ultrawide 21:9 · Super ultrawide 32:9 · Square 1:1 · 3:2 · 5:4 ·
Ultritouch-2 1366 x 203 · Ultritouch-2-HR 1920 x 285 · Ultritouch-4 1366 x 485

— or by typing a width and height. Only the **shape** matters: the renderer
scales the design canvas to whatever screen it lands on, so a 16:9 layout is not
a 1080p layout. The **fit** below is chosen in the same popover.

The three Ultritouch presets are pixel sizes rather than shapes: a Ross
Ultritouch panel's browser frame is exactly that many pixels, and a layout for
it is letterboxed, never reflowed. See [Ultritouch](../integrations/ultritouch.md).

### Grid

A 96-cell square grid. Cells are the same number of pixels on both axes whatever
the canvas shape, so snapped edges land on the lines actually drawn. **Snap all**
applies it to every object's position and size at once.

### Align

Snaps to the *other objects* rather than to the grid: their left, right, top and
bottom edges, their centers, the canvas edges and its middle, and the spacing a
row has already established. Guides appear on the lines being matched and span
only the objects that share them.

Grid and Align are independent and both default on. The grid snaps first and
alignment refines. **Hold Alt while dragging to suppress both** and place
something exactly.

The pull is 8&nbsp;px, measured per axis, so it is the same visual distance
horizontally and vertically.

Resizing snaps only the edge being dragged; the opposite edge stays put.

### On a tablet

The editor works by touch. Tap an object to select it, tap bare canvas to clear
the selection, drag to move, and drag a resize handle to change the size — the
handles are drawn the same 9&nbsp;px but accept a finger anywhere within about
28&nbsp;px on a touch screen. A widget can be dragged from the shelf onto the
spot it should occupy, or tapped to drop it at the default position.
A new widget arrives at one default size (0.3 by 0.16 of the canvas, a container 0.4 by
0.32), except the [Message composer and Messages](widgets.md#control) widgets, which
arrive at the size their content needs (0.34 by 0.9 and 0.3 by 0.8). Added into a
selected container they keep that size, centered and held inside it; every other
widget added into a container is a band across its middle, as before.

That larger target extends *outside* the object as well, so a tap just outside a
selected object's corner resizes it; tap further away to select something else.
On a small object the pads shrink rather than swallow it — under about
48&nbsp;px on its shorter side a handle is only the 9&nbsp;px square it draws, so
the object can still be dragged. Resizing something that small is easier from
**W** and **H** in the inspector.

Tap and hold an object, or bare canvas, for 500&nbsp;ms to open the same menu a
right-click does — Add, Copy, Paste, Duplicate and Delete all reach a touch
screen this way. A press that turns into a drag before the hold completes drags
the object instead of opening the menu. A selected object also carries a
**⋯** button at its top-right corner, reachable with a tap and no hold, for the
same menu.

Some things have no touch equivalent and stay on a keyboard and mouse:

- **Adding to a selection** (shift/⌘-tap) and everything that acts on more than
  one object at a time.
- **Copy and Paste**, which live on ⌘C/⌘V, or in the tap-and-hold menu above.

The object toolbar above the inspector carries Duplicate and Delete, along with
lock, layer order and snap-to-grid, and it appears only when exactly one object
is selected.

On a touch screen, dragging a widget up out of the shelf scrolls the shelf
instead; tap to add there. Tiles are at least 44&nbsp;px tall.

## Fit, and other window shapes

A layout has one **fit**, set in the **Canvas** popover:

| Fit | What it does | Right for |
|---|---|---|
| Letterbox | Keeps the design's shape exactly, with bars on a screen of a different shape | A wall screen, whose size you know |
| Responsive | Reflows to the window it is on | A control surface, which is on whatever window the operator has |

A control surface with no fit stored is responsive; a wall screen is letterboxed.

An Ultritouch canvas is always letterboxed and the fit control is disabled while
one is chosen: the panel's pixels are known, so the layout keeps its shape and
scales evenly wherever it is previewed.

### What responsive does

Four mechanisms, each optional and **off by default** — a layout that sets none
of them lays out exactly as it always has.

| Mechanism | Effect |
|---|---|
| Pin (anchors) | Hold a distance from an edge or center instead of drifting proportionally |
| Keep its shape | Scale evenly inside the space rather than stretching |
| Min / max width | A control cannot shrink below tappable or balloon on a 4K screen |
| Stacking | A genuinely different window shape reflows into a single column, in reading order |

Stacking triggers when the window's aspect strays far enough from the design's,
or when it is narrower than 500&nbsp;px. Each object gets a band, floored at
24&nbsp;px; if the resulting column is taller than the window, the surface
scrolls rather than clipping.

Pin, keep-shape and the width limits are in the inspector under
**On other window shapes**.

### Preview shapes

Beside **Align**: **Design**, **Panel** (1024×768), **Phone** (390×844) and
**Ultrawide** (3840×1080).

Only **Design** is editable. The others render the same component the display
itself mounts, read-only, at that exact viewport — so what you see is what the
screen will do. A caption says which of letterboxing, reflowing or stacking is
happening and why.

## How a readout looks

Every widget that shows a value — clocks, countdowns, timers, SPL, counters, the
status and wireless objects — draws the same three lines:

```
SERVICE ENDS IN  caption: what this is
12:34            value: the reading itself
behind           sub-line: the qualifier
```

All three sizes come from the **widget's own height**, so a readout is legible at
whatever size you place it — a dashboard tile and a wall both work without
setting a font size. The value's size is never the stored font size.

Only the caption and sub-line a widget actually has are drawn; a clock with
neither gets a value that fills the box.

The status widgets — OBS, REAPER, the recorder and streaming tiles — draw two
lines, the same as the integration-status tile beside them, so a row of them
matches. Their timecode, position or elapsed clock joins the caption while the
thing is running (`OBS · 00:35:09`) rather than taking a line of its own, which
would be paid for out of the state word.

**Alignment** defaults to left, because three stacked lines of different widths
read as one object when they share an edge. It is still yours to change per
object under **Align** — a centered clock as a centerpiece is a normal thing to
want.

**Filled** is the same composition on a solid ground, used where a state has to
carry across a room: a recorder painting itself red while recording, a section
chip in its own color. A filled widget is the same widget wearing a state, not a
different design.

The caption and sub-line have pixel floors — they stop shrinking rather than
becoming decoration — so a small widget gives them proportionally more room and
its value proportionally less. That is why the editor draws in the design
canvas' pixels whatever the fit is: it is a scale model of the screen, not a
render at the size of your editor pane, so a small widget composes the same in both.

## Editing a console in place

A console has a quiet **Edit** button in its corner. It opens the same editor
this page describes, on the same URL — entering edit mode deliberately creates no
history entry, so Back leaves the console rather than stepping through edit
toggles.

**Done** returns you to the live console, and edit mode belongs to the console
you opened it on: switching to another console tab lands on that console, live,
not in its editor.

## Multiviews

A custom view filled with **Embedded screen** objects is a producer overview: one
tile per screen, each showing what that display is currently routed to, and
following along the moment somebody changes the routing — no edit to the layout
itself.

**Embedded screen** follows a display; **Embedded view** pins one view wherever
it is placed, whatever that view's own display later gets routed to. Dashboard,
stage and SPL rundown views draw in either; they need no screen behind the tile.

The **View** picker names each view with its kind as New view does (`Stage left
(ServiceCue)`, `Mic wall (Mic Slots)`) and never offers the view being edited, which
could only contain itself. Two switches appear only when the picked view is a ServiceCue
view, since they act on nothing else: **Show the view's header** (off by default, since a
layout usually has its own) and **Follow the live item** (on by default, scrolling the
rundown to keep Planning Center's live item on screen, and only the tile, never the
layout around it). Their saved values are kept if the picked view is later switched to
another kind and apply again if it is switched back. For a ServiceCue view, a line under
the picker names its layout (`Shows the Band layout`, or `Shows All columns`) with a
**Change** link to that view's page, at its **Layout** setting. See
[ServiceCue](../features/servicecue-and-baptisms.md#where-the-rundown-can-appear).

A screen tile's status dot means a **browser is actually open on that display**.
Each display page heartbeats, and a screen that stops reporting goes dark within
ninety seconds — whether it was unplugged, switched off or simply closed. On a
page that has just loaded the dot is not drawn until the first heartbeat reading
arrives, so a wall of tiles does not read as a wall of dark screens. It is
not a routing light: what a screen is or is not showing (unrouted, blacked out,
a deleted view) is named in the body of the tile itself.

On an interactive surface — a console, or a screen showing one — each tile
carries a small button in its bottom-right corner that expands it to fill the
window; Escape or the panel's close control brings it back. A wall display draws
no such control at all, so a tile there cannot be expanded — an overlay a
passer-by opened would stay open until somebody walked over to close it.

Views may be nested three deep, and a view cannot contain itself, directly or
through another embed in between — a tile that would loop draws a notice
explaining why instead of rendering.

Only the outermost tile carries the expand button. A multiview nested inside
another is that tile's content, so it offers no second control over the same
corner; expand the outer tile and the tiles inside the panel get their own
controls, which is how a multiview inside a multiview drills down one level at a
time. Escape closes one level per press.

## Look: surface and tint

Two independent questions, in that order.

**Surface** is the material — None, Glass, Solid or Outline. It owns the border,
the corner radius and the shadow.

| | |
|---|---|
| None | no card at all; the widget sits straight on the screen |
| Glass | a translucent card — what is behind shows through |
| Solid | an opaque card, with a shadow under it |
| Outline | a hairline border and nothing behind it |

The surface you pick is **stored**, not worked out from the fields afterwards. So
tinting a Glass widget, rounding its corners or giving it a color of your own
leaves it Glass, and the dropdown goes on saying Glass.

**Tint** is the color on it, and owns only the background. Any surface can wear
any tint, so a red Solid and a green Glass are both reachable. The row is called
**Fill** on a Solid, because a solid *is* its color rather than being washed
with one.

A tint is resolved against the surface it lands on: translucent over Glass, so
tinted glass is still glass and the canvas still shows through, and opaque
everywhere else. The swatch shows the hue; the surface decides the strength.

The last dot in the row is a color wheel — any color you like. It stays yours:
changing the surface afterwards keeps it rather than resolving it back to a tint.

## What a widget's look is made of

Surface, color, radius, border, font and alignment. That is the whole list.

Elevation, opacity, padding, text shadow and max-lines are not part of the model.
A drop shadow under a card on a black wall is invisible, an opacity below one is a
legibility problem waiting for a service, and stored padding makes small widgets
clip, because the readout composition draws its own. How a widget uses the space
it is given is the composition's job.

Every card wears `#141414` with a 10% hairline. An older layout may hold the
earlier card, `#191919`, or an 8% hairline; each is folded into the current card
once, on load, and the server logs how many under `[layout-defaults]`. A ground you picked yourself is never touched; an 8% border
is raised on that one pass whoever set it, and any border set afterwards stays.

## Picking a color

Every color control in the app — text, fill, border, tint, a slot's color, the
brand accent, an icon's tint — is the same panel: a saturation square, a hue
slider, an opacity slider where opacity means something, a hex box you can type
or paste into, and the palette the app itself is built from.

It replaces the browser's native color input, which could not be themed, could
not express an opacity at all — a translucent ground had to be typed as a string
somewhere else — and on a wall-mounted touch screen opened a system window over a
live dashboard.

Colors are stored as hex while they are opaque and `rgba()` once they are not.
Changes apply as you drag, so the canvas behind the panel shows the result rather
than waiting for it to close.

**Saved colors.** Under the palette is your own: **Save** keeps the color in
the panel, and it is then in every color control in the app — the church's
green, a sponsor's blue, whatever this year's stage is. They live on the server,
not in one browser, so a color mixed on a laptop is there on the tablet by the
desk, and they ride along in the config backup. The same button forgets one when
that color is showing. Two dozen are kept; saving past that drops the oldest and
says so.

## Selection

Only the selected object is outlined and named. Hovering shows a faint outline
so an object with nothing to draw — a readout with no data, an empty shape — can
still be found without clicking blindly.

## Reset to default look

In the inspector, under **Style**. Puts the object's look back to the default for
its type.

It replaces the style rather than merging into it, so hand-tuned fields are
genuinely cleared. Position, size, configuration and the responsive settings are
left alone, and it can be undone.

Cards are **opaque**, so a widget over a transcript covers it. **Glass**, under
Style, is the deliberate see-through look if you want one.

## Existing layouts

A translucent card ground is made opaque once, on the first start that finds one,
and the server logs what it changed under `[layout-defaults]`. It is an ordinary
style field afterwards: change it on any object and it stays changed.

A readout created before alignment defaulted to left may carry a center alignment
nobody picked. It is left alone, because the file cannot tell a default apart from
a decision. Set the widget to whatever you want; it will stay.

## The inspector's width

Drag its left edge; double-click the edge to go back to the default. It goes as
narrow as the rail on the other side of the window, and the controls condense to
suit: below about 248px each row puts its label above its control and the
controls wrap, so a swatch row or a set of stepper fields takes two lines instead
of running off the edge. Nothing is hidden at any width, and the panel never
scrolls sideways.

When the window is narrow enough that the editor stacks (the canvas on top, the
widget shelf and inspector below), the inspector takes the full width of the page
rather than keeping its dragged width, and the drag edge is not offered.

## Checking object types at extreme sizes

Objects are measured in a real browser rather than in unit tests: jsdom has no
layout engine, so `scrollWidth` is always 0 there and an overflow assertion would
pass on every bug.

To re-run the sweep, generate a view holding one object of every type
(`CAPABILITIES` in `main/types/object-capabilities.ts` is the list, with
`defaultConfig` and `defaultStyle` from `renderer/main/layout-objects.ts`), point
a display at it, and compare `scrollWidth`/`scrollHeight` against
`clientWidth`/`clientHeight` for each object at several viewport sizes.

Readouts that would otherwise overflow shrink to fit through one shared
measurement (`useBoxFit` in `renderer/main/fit-to-box.ts`). It bisects the size
between 0.3x and 3x of the base size and keeps the largest at which the content
fits; slide text and service items, which wrap, also never take more lines than
they do at the base size, so a wall does not change how a title breaks. Add new
readouts to it rather than writing fresh sizing maths, so a fix reaches all of
them at once.

The inspector is measured the same way and for the same reason — container
queries do not exist in jsdom either. Drag it to its minimum, select one object
of each kind, and compare the panel's `scrollWidth` with its `clientWidth`.

## Motion

Three durations and two easings, defined in `renderer/styles.css`:

| Token | Value | Used for |
|---|---|---|
| `--motion-instant` | 90 ms | Hover, press |
| `--motion-quick` | 160 ms | Toggles, tabs, toasts |
| `--motion-settled` | 260 ms | Dialogs, route changes |

`--motion-quick` is wired to Tailwind's default transition, so a bare
`transition-colors` inherits it. Use `duration-(--motion-*)` rather than a
literal; a hard-coded duration fails the test suite.

Reduced motion is honoured globally: transitions and animations collapse to
1&nbsp;ms, except the spinner, which keeps turning slowly because "still working"
is information.
