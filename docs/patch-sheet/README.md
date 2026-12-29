# Patch sheet

A per-week stage patch reference: what source lands on which console input, where
each output feeds, and — the part volunteers actually need — what changed from the
standard this week.

Edit it with **Edit the patch** on the **Patch** page (`/patch/edit`). Volunteers read it at **`/patch`**, which
follows the live or next Planning Center plan on its own.

## The editor

`/patch/edit` is laid out like a spreadsheet.

- **Top row** — a tab per sheet, an underline marking the active one, and **+** to
  add a sheet. The active tab carries a **⋯** menu with **Rename** (edits the tab in
  place; Enter keeps the name, Escape abandons it, and a name another sheet has is
  refused) and **Delete sheet…** (asks first, and is unavailable on the last
  sheet). At the right: **Import**, **Export** and **Print**.
- **Second row** — **Inputs / Outputs**; **Editing**, which picks the Default patch,
  This week or a variant; **By rack / By device**; and the **Ripple** switch, which
  is shown in By rack only. On the Default patch the row offers **New variant**. With
  a variant selected it shows the variant's name field, a delete button and the note
  *Only changes vs the default are saved.*; on This week the note reads *One-off
  tweaks for this week only — saved over the assigned base.*
- **Left column** — the **Devices** card and the **Weekly assignment** card, always
  open.
- **The sheet** — one card per rack, one 32px row per channel. A cell reads as plain
  text until you hover or focus it, and every cell is a real field, so Tab walks the
  row. The path is a line of chips, each a color dot and `Device · connector`; click
  a chip to change its device or connector in place, **+ hop** (shown on row hover)
  adds one, and an empty row reads *direct · add hop*. The row's left edge takes the
  color of the first hop's device.

An unsaved-changes banner with **Save** and **Discard** floats at the top while the
draft differs from the saved patch. Leaving the editor then (a sidebar link, Back,
or closing the tab) asks first.

Save sends the whole patch, so it is refused when another window has saved the patch
since this one loaded it, rather than putting back what that window changed. The
editor asks: **Reload theirs** loads the saved patch and discards your changes;
**Keep mine** leaves your changes on screen, unsaved, and the next Save replaces
theirs.

## Sheets

The patch is a set of sheets, each an independent surface of the same shape — the
way a console patch spreadsheet is usually organised: analog stage patch, Dante,
Waves SoundGrid, monitoring.

Each sheet has its own devices, endpoints, variants and weekly assignments. On
every sheet except an analog one, each channel can name the team that owns it in
an **Owner** column.

## Devices

Each sheet's device list, in the left column, is the rack spine every endpoint references: racks,
snakes, drop snakes, floor pockets, wireless/RF and arrays. A device has a
**name**, a **color** that tints every channel sourced from it in the table and
on `/patch`, and can generate sequential connector labels from a **prefix**
(`B-`) and a starting number — those labels autocomplete in the From/To path
cells and ripple cleanly (`B-1` → `B-2`) in the patch table.

Each device is one line — color, name, kind, and input/output counts. Click it to
open its editor under the line: name, kind, channel counts, color (ten swatches or
none), the connector-label generator, and **Remove device**. **Add device** appends a
rack, opens it and selects its name for typing. **Remove device** asks first, saying how many
endpoints and hops go with it, and in how many variants and plans when it is more than the default
patch: a removed rack takes its endpoints from the default patch, every variant and every week's
tweaks, and any device takes the hops through it from all three. The removal lands in the
editor's unsaved changes, so **Discard** brings the device back until the sheet is saved.

A [stage plot](../features/stageplots.md#patch-link) connection point can link to a
device: it takes the device's name and color, and a tap on it lists the channels whose
path runs through it. Renaming, recoloring or re-patching a linked device shows there on
the next save of the patch, and republishes a published venue that links it. Removing
one leaves the point "unlinked" with its last name.

## Inputs and outputs

Both are first-class, on their own tabs.

**Inputs** — one row per rack input: console channel, source, mic or DI, 48V, and a
**From** path of ordered hops back to the stage box.

**Outputs** — one row per rack or console output: destination, feed type (IEM,
wedge, amp, stream, record), console channel, and a **To** path out.

Both are inline-editable and can be grouped **by device** or **by rack**. The
connection diagram is drawn from the path — there is nothing to wire by hand.

## Variants and the weekly patch

A **variant** is a named set of overrides on the default patch — a reusable
template or a specific event. Only the differences are stored, so re-wiring
infrastructure on the default flows through to every variant automatically.

What a given week resolves to, lowest priority first:

```
default  →  service-type standing variant  →  per-plan variant  →  week tweaks
```

The **Weekly assignment** card has a row per service type that is active on the Plan
page. An inactive type keeps its row while a variant is assigned to it, marked "(inactive)".
A type Planning Center no longer lists (deleted or hidden there) keeps its row while
a variant is assigned to it, named by its id and "(not in Planning Center)"; choosing
**Default patch** clears it. That is only said once Planning Center has answered with its
list.

Anything differing from the default is marked as changed, which is what drives the
volunteer highlight.

## The volunteer view

`/patch` is read-only and shows this week's resolved patch: the standard patch with
the week's variant and tweaks applied. It follows the live or next Planning Center plan
and updates without a reload; when the page's live connection returns after a drop it reads the patch again within about two seconds, so a patch saved while it was down is not missed. When a patch has more than one sheet with devices, a tab
per sheet sits across the top. An install with no patch yet shows "No patch has been set
up yet."; the footer links to the editor. While the patch is being read the page says
"Loading…", and a read that fails (a `patch.json` the server cannot read is one, not an empty patch) says why, with a
**Retry**, and is read again by itself on a backoff, a minute up to fifteen; it is logged once on the
`[patch]` tag per run of failures, and a patch saved in the meantime replaces the message.

![The volunteer patch sheet: this week, what changed and a rack list in a row above a table per rack, each input with its signal path](../images/patch-sheet.png)

The layout follows the width of the page itself, beside the sidebar, not of the window,
so it changes when the sidebar is collapsed or dragged. There are three:

- **74rem (1184px) and wider:** two columns. A column on the left stays in view while the
  page scrolls, with the tables beside it.
- **56rem (896px) up to that:** the same cards in a row above full-width tables. That is
  a 1280px or 1440px window with the sidebar open, or a 1024px window with it collapsed.
- **Narrower than 56rem:** one stacked column, which suits a phone in the wings: the
  Read-only tag, This week, the legend, the changes card for the direction on screen, the
  Inputs / Outputs switch with Filter and Changes only, then a collapsible card per rack
  with two lines per channel, the same rules deciding which channels show.

The first two hold the same things:

- **This week**: the service type, the plan and its date, the base variant and a Read-only tag.
- **Changes from the standard patch**: an amber card listing inputs and outputs together
  (in the row above the tables it scrolls inside the card when the week has many).
  A row is the direction and channel (`in 11`, `out 8`), the source (struck through when
  unused) and a note: *was `<old label>`*, *new*, *re-patched*, *unused*, or *changed* when
  something else about it differs (mic, feed, 48V, console channel, owner, notes).
- **Jump to**: the racks showing, each with its color and channel count. It scrolls to a
  rack and opens it if it was collapsed.
- **The toolbar**: the **Inputs / Outputs** switch, a **Filter** box, a **Changes only**
  toggle and, at the right, a legend showing how to read a signal path.
- **One card per rack**: a header with a chevron, the rack's color, its name and its channel
  count (*8 of 24* while a filter hides some), then a table of channel, console channel,
  source (destination for outputs), mic (feed for outputs), 48V (inputs only), the signal
  path on one line, and a note.

Each row is one line. The color of the first box a channel comes through shows as a
bar on the row's left edge. A channel that changed this week is tinted amber and its last
column says why. A channel marked unused is dimmed with its source struck through and
reads *unused this week*, in amber only when this week made it unused. A channel set under an owner has a group row, *Owned
by `<owner>`*, above its first row in the run. The header chevron collapses a rack.

Filter matches the channel number, source, mic, feed, console channel and owner. A
signal path reads source, the boxes it passes through, the rack and the console channel,
and outputs read the other way. The console end of the path is left out of a table row
when the rack card is narrower than 62rem, so the notes stay in view; the console channel
has a column of its own.

## Bulk entry

Wiring a snake across a rack channel by channel is slow, so the editor has two aids.

**Ripple fill** (DiGiCo-style) — in **By rack** mode, turn on **Ripple**; a bar with
the options appears across the top of each rack card. Choose how far the fill reaches (2 to 12 channels, or to the end of the rack) and which columns
ripple. From and Console are on by default; Source, Mic and 48V are available for
inputs, To, Console, Dest and Feed for outputs, and Owner on sheets that have an
Owner column. The bar names the row the next fill starts from and the rows it will
reach are tinted. Ripple is one-shot: it switches itself off when you leave the cell
you filled from.

**Connector labels** default to numeric and can be edited to whatever the rig uses
— `B-1`, `S11`, and so on.

**Import** accepts CSV and Excel with column mapping, for bringing in an existing
spreadsheet. A row's channel must be one whole number on the chosen rack, from 1 to
its last channel; label text around it (`Ch 3`, `#3`) is fine. A row whose channel
is anything else (`1-2`, `1.5`, past the rack's last channel) is flagged before
**Apply import** and left out.

An Excel file is read from its first sheet only, up to 5 MB, 8 MB once unpacked,
and 5,000 rows, 100 columns (CV) and 100,000 cells,
counted to the farthest cell holding something. Empty rows and cells, formatted or
not, cost nothing and do not count. A file past one of these is refused with the
limit it hit. The usual cause is a stray value far below or to the right of the
data: the refusal names where the sheet reaches, so delete the rows and columns
past your data, save, and import again. A workbook is also refused for more than
4 MB of text, 100,000 shared strings or 64,000 cell styles, and for XML no
spreadsheet app writes (a tag with more than 64 attributes, nested more than 64
deep, more than 100,000 cells holding something whatever rows they claim, or one
part named as both the sheet and its text or styles).

## Export and print

Three ways out, beside Import. **Export** opens a menu of the two file formats:

| | For |
|---|---|
| **Export CSV** | anything that reads a spreadsheet, and re-importing here |
| **Export Excel** | sending to someone — column widths set, header frozen |
| **Print** | the copy that gets taped to the rack |

A text cell that starts with `=`, `+`, `-`, `@`, a tab or a carriage return goes
out in the CSV, and in the import template, with a `'` in front, so a spreadsheet
shows it as text instead of running it as a formula; Import takes that `'` off
again. Excel files hold every cell as text already.

The file always covers the **one sheet you are looking at**. If you are editing a
variant, that variant's patch is exported and its name is in the filename, so
`analog-stage-baptism-week-2026-08-03.csv` is not mistakable for the default a year
later.

Columns are `Rack ch`, `Console`, `Dir`, `Source / Name`, `Mic / Feed`, `48V`,
`Rack`, `Path`, `Owner`, `Notes`. **Path** carries the whole signal chain as
`Snake A:2 -> SD Rack:2`, which is the column an engineer actually traces; a direct
patch leaves it blank. A hop whose device has since been deleted shows the raw
device id rather than disappearing — losing a hop would misstate the path, and the
path is the point of the document.

Channels are written as text, so a leading zero survives: `01` stays `01`.
Endpoints marked unused are left out.

The headings are chosen so this app's own importer recognises every column without
hand-mapping, which makes the export a working backup as well as a document.

Export reads the **saved** sheet, so the button is disabled while you have unsaved
changes rather than quietly handing back an older patch.

Print leaves only the sheet on the page — no sidebar, toolbar or side cards — in
black on white. The column header repeats for each rack, and rack groups are kept off
page boundaries. A hop keeps its device's color on its dot, 48V prints as an empty or
a filled switch, and empty cells print empty rather than showing their hint text.
There is no separate PDF export — print to PDF.

## Where it is stored

`patch.json` in the data directory, included in config backups.
