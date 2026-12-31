# Data archive

Every reading behind a recorded service is kept on disk, so a figure can be
recalculated later and a rebuilt machine can be given its history back.

## What it keeps

While a service is live, append-only CSVs are written under
`<data>/archive/<date>_<serviceKey>/`:

| File | One row per | Columns |
|---|---|---|
| `spl.csv` | 1 Hz reading, every metric on the row | `at`, `itemId`, `item`, then one per metric |
| `attendance.csv` | people-counter poll | `at`, then one per counter field |
| `events.csv` | plan-item change, automation rule firing | `at`, `source`, `kind`, `detail`, `itemId`, `plannedLengthSec`, `preService` |
| `baptism.csv` | press on the baptism timer | `at`, `event`, `mode`, `phase`, `personNumber`, `baptismIndex`, `segmentMs`, `itemId`, `item`, `detail` |
| `manifest.json` | — schema version and the files present | — |

An event row's last three columns describe the plan item on a `kind=item` row and
are empty on every other kind. They are what lets a service's timing record be
rebuilt from the raw rows rather than only from the title: a title is not an
identity, and a planned length appears nowhere else in the raw layer. A file written without those columns reads back all the same — the rebuild matches its rows to the stored record by title instead.

A baptism row is one press, never a total: Start, each testimony ending, the
baptisms arming, the first person stepping up, each person baptized, pause,
resume, Undo, Finish and Reset. The
finished session in `baptism.json` is derived from them, so a session lost to a
corrupt file, or to a crash between the debounced save and the next write, is
derivable from the presses instead of being gone; see
[Rebuild from raw](#rebuild-from-raw). `undo` is recorded as its own
row rather than the row it cancels being removed — the file is append-only, so
what was undone is still in it and only that marker says so. An operator pressing
Undo does not lose a service; a file that lost the marker would count the mis-tap.
Because every row carries its `at`, the rows also place each testimony and baptism
in real time, which the durations in `baptism.json` cannot: a service's session
lane is derived from them (`GET /api/baptism/lane`, see
[API](reference/api.md)).

Nothing is written outside a service.

Rows are only ever whole: each ends in a newline and the parser stops at the last
one, so a file cut short by a power loss reads back as every complete row it had.
The incomplete line such a cut leaves is removed before the writer next appends to
that file, so the next row, or the header of a file whose very first write was
cut, starts on a line of its own; an `[archive]` line says how many bytes went.
Readers walk rows in time order. A row whose `at` cannot be read keeps its place
after the row written before it, so a Finish with a damaged stamp still closes its
own baptism session.
If a meter starts reporting a new metric mid-service the writer moves to
`spl.2.csv` rather than leaving earlier rows misaligned. A file that is there and
cannot be read, or stops taking rows, is passed over the same way and left as it
was: see
[When a recorded file cannot be read](ops/reliability.md#when-a-recorded-file-cannot-be-read).

Each file has one writer at a time. When the SPL record closes, the service's
`manifest.json` is written and its writers are released once every row queued on
them has landed. A record that reopened meanwhile keeps them. The attendance taper
writes on after the close: its next row opens a fresh writer, once the old one is
quiet. A manifest that cannot be written is said on an `[spl-recorder]` line. The
rows are on disk regardless and nothing reads them through it; the folder keeps
its older manifest, or none, until the service closes again or is merged.

A History merge holds both services' folders until it finishes; an
archive import holds each service's folder only while it writes that service's
files. Rows recorded for that service meanwhile wait in memory and are
written, in the order they were recorded, the moment it lets go, whether it
succeeded or failed; a merge writes those of the service it removed into the one
it kept. An `[archive]` line says how many rows waited and for how long, and
another says so when a hold is still open after 30 seconds. Once a merge's raw
files are in place it holds nothing more: rows recorded while it writes the
records go straight to disk. The Baptisms tab's timer lane does not wait on a
hold: it waits at most 2 seconds for its own service's rows, draws what is on
disk, and is drawn again when the presses held back are written. If that
redraw cannot be sent, the merge or import still completes, an `[archive]` line
says so, and the History page or the Data archive panel says that a page showing
the service may be out of date until it is reloaded.

A recording outranks the edit, so each has a deadline by which it must have
begun writing, whether or not anything was recorded meanwhile. Past it, the disk
is taken as not answering:

- **A merge**: 8 seconds from when it reaches the front of the History edits'
  queue. A merge reads every raw file of both services first: well under a second
  for two 12-hour services on an SSD, and about a second on a Raspberry Pi's SD
  card. It takes several times that when their rows have to be compared (see
  [Rows already in both](#rows-already-in-both)).
- **An import**: 60 seconds for each service's files, from when it takes that
  service's folder, about ten times the slowest healthy service on an SD card.
  Checked between files, so the files of that service already written stay.

What happens then depends on where the merge or import has got:

- **Still reading, or between files**: it stops there, its rows are written, and
  it answers `503`, that it was stopped because the disk was too slow to answer
  and nothing recorded was lost. A merge stopped here has written nothing; run
  it again. A stopped import lists each raw file it did not write, and the Data
  archive panel says they were left out, not that they failed. The `[archive]`
  line says the same. A service with any raw file left out keeps its records
  as they were too (`stoppedServices`), so import the archive again with the
  same choice (the panel says which): the retry finds each such service still
  differing and redoes it whole, its files written before the stop included,
  so a file this machine already had is replaced or merged as the first run
  would have, and no row lands twice. Under **Keep mine** a service that
  differs is not written, so a stopped Merge or Replace is not finished by it.
  A raw file whose write *failed* is different: the service's records land,
  so History shows it, and a retry brings that file in only if it is missing
  here, not if it is there with this machine's older copy. The result marks a
  failed write over a file that was here (`keptHere`), and only then does the
  panel say more than to import again: under **Merge** the records land
  merged while that file holds this machine's rows only, so **Rebuild from
  raw** for the service would drop the archive's rows from its record (a
  Merge retry merges the file again only while the merged record still
  differs from the archive's); under the other two choices it says the file
  keeps this machine's copy. Choosing the file again after a stop lists
  each service it left unwritten as the first time did, new or recorded
  differently.
- **Moving or replacing a file, or removing the folder it merged away**: a row
  written now could be lost under the file on its way in, so none is written and
  none is dropped. They keep waiting,
  an `[archive]` line says how many every 30 seconds, and they are written when
  it finishes. A service that comes live on either service a merge has held past
  its deadline records from then on (an `[archive]` line says so); the merge
  then leaves that service's records as they are and stops with an error naming
  what had merged. The rows that service records while the folder is still held
  go where that folder's rows were merged, and to its own folder after.

On the way out (a stop, a restart for an update or a config restore, or a
crash), the server writes every row still queued or waiting. It waits up to 3
seconds for a merge or import to let go of its folders. One that has not is
stopped and let go, and its rows written where they were recorded; one removing
the folder it merged away sends that folder's rows into the service it was
merged into; one in the middle of moving or replacing a file writes them into a new rolled
file beside it (`attendance.3.csv`), which every reader reads with the rest.
Rows recorded after that, until the process exits, go the same way, so nothing
the stopped work still has in flight can land over them.

Then it waits for the writes for as long as rows keep landing, rows recorded
while it waits included: it stops waiting once every row's write has answered,
when no row has landed for 5 seconds, or 12 seconds after it began, whichever
comes first. A slow card that takes seconds per write still gets
every row written; a disk that does not answer cannot hold the exit. A row
counts as written only once its write has said so. An `[archive]` line says how
many rows recorded during a hold were written, and, when any row was not
confirmed, how many, after how long, why (refused by the disk, still being
written when it stopped waiting, or held by a merge or import that began on the
way out), and in which folders.

Rows still not confirmed are then kept in `archive-exit-rows.jsonl` in the data
directory, beside `archive/`, one row a line, and a stop exits 1. The next start
writes them into their services' files before anything records, and removes the
file only once they have landed (`recovered N row(s) left from the last
shutdown`). A row already on disk is not written again, so a write that landed
after all, or a start cut short halfway through, never doubles a row. The file
holds each cell as the archive file would, so the check compares like with like.
It counts copies, so it cannot tell a row that landed after all from a second,
identical row recorded in the same millisecond: of two such rows, one on disk
and one kept, the kept one is not written. A row that
cannot be written yet stays in the file for the start after, and the rows that were
written leave it once their raw files are synced to disk. If the file cannot be
rewritten it stays whole, and an `[archive]` line says so. A line that does not
read (a write the exit cut off) is not written. A row for a service merged away
since is written into the service it was merged into, or the one that went into, and
its copies are counted against the rows there. If the server cannot tell, because a
history file does not read, the row stays in the file. Any other row for a
service whose folder was there when the row was kept and is gone by the next
start is not written, so the folder is not made again; a
service whose folder was never made, because its first rows were the ones kept,
has it made. Lines not written for either reason are set aside, and only those,
in `archive-exit-rows.unreadable-<time>.jsonl` (when any line did not read) or
`archive-exit-rows.no-folder-<time>.jsonl`, with `[archive]` lines naming the
folders and the file.

The app never deletes a set-aside file, and neither file is in a config backup
or an archive export: it stays in the data directory until someone removes it.
Each line is one row, in JSON. To write rows from it after all (a folder made
again, a line mended by hand), rename it `archive-exit-rows.jsonl` and restart:
the next start writes what it can, skips rows already on disk, and sets aside
what it still cannot. Otherwise delete it once nobody needs those rows.
`archive-exit-rows.jsonl` itself is not part of the archive either, so an archive
export taken while it is still waiting does not have its rows. Keeping them is the last
thing before the exit: if the disk refuses that write too, a line says the rows
are lost; on a disk that hangs rather than refusing, that write hangs as the
others did, and the process ends when the disk answers or its service manager
kills it.

About 0.45 MB per service, roughly 47 MB a year at two services a week. There is
no automatic pruning.

## Export and import

**Settings → Advanced → Data → Data archive.** Download produces
`stage-archive-YYYY-MM-DD.zip` — the raw CSVs plus the recorded service records.
The CSVs are written exactly as recorded, for this app to read back, and are not
made safe for a spreadsheet: a plan item titled `=…` opens as a formula. Import
one into a spreadsheet as text rather than opening it directly.

This is not the config snapshot. **Config snapshot** covers how the app is set up;
the **Data archive** covers what it recorded. They are separate files with separate
importers, and giving one to the other is refused by name.

Choosing a file inspects it and sorts every service into three groups: new, already
here and identical, and already here but recorded differently. Only the last needs a
decision, and it is one choice for the whole import:

| | |
|---|---|
| **Keep mine** (default) | leave every one of them as this machine recorded it |
| **Merge** | fill in what this machine is missing, change nothing it has |
| **Replace mine** | discard the local copy of each and take the archive's |

The choice applies only to services that actually differ, so the result matches the
count shown. A service already here and identical takes only the raw files this
machine does not have, and leaves every file it has as it is; an `[archive]` line
names the service and how many files came in. Choosing the file counts such
services ("2 services here are missing raw files; importing brings them in."),
so the import is offered for them alone, and the result says whose files it
brought in (`filled`).

**A service that is recording is left out.** An import writes nothing of a
service whose recording is open on this machine, in any mode, a new service
included: not its records, raw files or baptism sessions, nor the raw files an
identical one is missing. That holds for a service whose only part in the
import is its baptism sessions, too (one already here and identical, or one
that differs under **Keep mine**). Open means a recorder
has its record open, the people count is still sampling it after it ended (the
emptying-room taper, an hour by default), or a baptism session on it was
started and not finished. The rest of the archive imports. The screen counts
such services when the file is chosen, and again in the result, saying why in
plain words (for the taper, when the service ended and when the count stops),
and leaves their baptism sessions out of the count it would add; the result
lists each with why (`leftOut`), and an `[archive]` line names it and says the
same. One more `[archive]` line counts the baptism sessions an import added, and
those it left out with such a service. Import the archive again once it has stopped. A service that starts recording while an
import runs is left out the same way, unless the import had already begun
writing it: its rows then wait for its raw files and are written after them
(above).

Exports, imports and History changes (an edit, a delete, a merge, a rebuild, and
the Baptisms **Rebuild from raw**) take turns, in the order they were asked for, so
an archive never misses rows a merge was moving. A scheduled backup that includes
the archive takes its turn too. An export's turn is its reads; packing the zip is
not part of it. Packing runs beside everything else the server does, so screens,
pages and recording carry on through it, and a server stopped while it packs
leaves no file behind. One export is made at a time, a scheduled backup's
included: a second waits in its turn for the first to be packed. A change made
while one of them runs waits, and applies to what it left. One that waited 5
seconds or more is said on a `[history]` line.

Three things are refused with `409` instead, nothing changed, each on a
`[history]` line. An export, and so a backup, is refused for the second alone: it
only reads, so a stuck write does not stop a copy being taken. Rows still in
memory behind that write are not in it.

- **A write to a raw file has not answered for 30 seconds**, whichever service it
  is for: every new import or change, and each already waiting. A rebuild whose own
  service's rows take longer than that to land is refused the same way. "The disk
  has not finished writing spl.csv of "Sunday" (2026-11-01) in 30 seconds. Nothing
  was changed; check the disk, and try again once it answers." A service no
  recorder holds any more is named by its folder, and with several files stuck the
  first is named and the rest counted.
- **Four minutes of waiting**: "History is busy with another change. Try again in
  a moment." The browser gives up at five, so a change is never applied after the
  page said it was not.
- **A second import while one runs**, from its upload to its end: "An archive
  import is running. Try again when it finishes."

**An archive exported before a History merge still holds the service merged away.**
An import leaves it out, with its baptism sessions, when no record of it is here and
the finished merges this server remembers lead from it to a service that is here and
whose record holds it:

| | The service merged away | The one it went into |
|---|---|---|
| **Keep mine** | left out | untouched |
| **Merge** | left out | gains only what it lacks |
| **Replace mine**, the target replaced too | comes back as its own service | set back to the archive's |
| **Replace mine**, the target not replaced (not in the archive, or already the same, as when the merge added nothing to its record) | left out | untouched |

The screen says so before the import and after it, and an `[archive]` line names each:
`Left out 1 service: it was merged into "Morning" on this machine.` When the archive's
copy holds readings the target does not, it adds how many: `The archive holds 12
readings of it that are not here.` They stay in the archive; to see them, import it on a
server without either service. If the two could not be compared it says that is not
known.

It is imported like any other, in every mode, once no record here holds it:

- the target was deleted. Once the target is recorded again under its own key, the merge
  counts again and the service is left out,
- an import set the target's record to that of an archive taken before the merge (after
  **Replace mine**, or once the target was deleted). An archive taken after the merge has
  the merged record, so the merge stands.

A service recorded again under its own key is an ordinary service too.

When the merged-away service comes back, the raw files the merge had moved into the target
are a second copy of its readings. The import moves them out of the archive; see
[Files set aside](#files-set-aside).

A merge gives files new numbers, so an archive can hold a raw file this machine has under
another name, or in another service: `spl.101.csv` of a service merged on another server,
where this one still has the two apart. A numbered file of a service already here, when
it is missing here or under **Merge**, is not written when one service of that date has
every row of it, counting copies, in files the import is not replacing. A file a merge
moved out of that very service does not count: its rows are the service's own. One with a row
of its own is written or merged like any other. An `[archive] import: did not write` line
names the file and where its rows are. One that cannot be compared, because a raw file
here does not read, is listed with the files that could not be written; import again once
it reads.

A server knows only the merges made since it began to remember them, in
`history-merges.json`. For a merge made by v1.33 or older, or on another server, **do
not import an archive from before it**: the service merged away arrives as new, while
its rows also live in the one it was merged into. Deleting the returned service in
History removes it from History and trends, but its raw samples stay in the archive and
nothing in the app removes them. Export a fresh archive after merging.

Finish a merge that [stopped part-way](#a-merge-that-stopped-part-way) before
importing an archive: until it has finished, an import leaves both its services
out, in every mode, and says so. An export is never refused. One taken part-way
through a merge holds each row once, under one of the two services, and an
`[archive] export:` line says so.

Merge is for one service recorded on two machines, neither with the whole thing. It
unions plan items, attendance samples and raw rows, keeping the local entry on any
clash. Each machine counts attendance from its own start, so the two attendance
series are first put on a common start (the earlier machine's), the same way
History's **Merge** joins two recordings; the curve then reads as one service
rather than two interleaved twenty people apart. The service figures are
recomputed over the filled gap: a peak never falls below, and the lowest room
count never rises above, what either machine recorded itself, and the last
reading is the later machine's own.

A pair is joined as it stands, unshifted, when its start counts cannot be
trusted: one is not a number, one record already holds recordings joined
without aligning, or the two cannot both be right. A record with no start count
(a recording too old to carry it) holds raw counts, so the other is converted to
raw counts to join it, and the result has no start count. A record last edited on v1.9.3 or v1.9.4 can carry a start
count of 0 that is not true. Where the two recordings overlap, both machines
read one counter, so their counts must agree there; this machine's copies of
the archive's own readings, taken by an earlier import, are not counted as
agreement. Where they do not overlap, a record whose start count is 0 while
its daily total sits well above its counts is not aligned on; that also
catches a genuine 0 whose tail was trimmed. A wrong start count that a later
edit re-based is not caught without an overlap. A record joined unshifted (by
an import, or by History's **Merge** when one side is already marked or its
start count is not a number) is marked, and no later import aligns on it, so importing an archive twice, or
passing archives back and forth between machines, changes nothing more. A
third machine's archive can show a disagreement the first two did not; the
record is then marked, and no sample or figure moves. An
archive sample that is not a reading is left out. The import logs an
`[archive]` line for each of these. Records imported before this alignment
existed are left as they are.

An item time correction comes across with its run. The archive's correction of
a run this machine also recorded is kept when this machine has none, by the
rule History's **Merge** uses (see
[Editing a recording in History](#editing-a-recording-in-history)); when both
have one, the same times are kept once and different ones keep this machine's.
In any mode, every record the import writes keeps only the corrections the edit
route would take on it, and is checked again once the import has closed a
record that arrived open. It names each correction it left out, item and times,
in its result and on an `[archive]` line, the archive's apart from this
machine's own; the rest of the service is written as it would have been.

Merge deliberately does not combine per-item sound levels where both sides recorded
the same item — those combine correctly only across disjoint time, and two machines
watching one service overlap almost entirely. The raw samples are merged, so the
figures can be recomputed properly. Raw rows are merged by whole row, counting
copies: each distinct row ends up with as many copies as the larger of the two
files holds, so importing an archive twice adds nothing, two different rows with
the same timestamp are both kept, and a row that is genuinely there twice is
never collapsed to one. Rows are kept in time order.

Each machine numbers its own plan items, so merged items are put in order of
when they started and numbered again, as History's **Merge** does; an item whose
start cannot be read goes last. An item's single sound reading is its record's
primary metric. When the two machines were set to different ones (LAeq on one,
Peak on the other), an item taken from the archive is read in this machine's:
from its per-metric figures when it has that metric, and with no single reading
when it does not, its own reading kept under its own metric's name. The
`[archive]` line counts the items with none. History's **Merge** does the same
for a source recorded under another metric, on a `[history-edit]` line.

A record exported while its service was still recording arrives open. The import
closes it as the server closes an orphan at startup: at the last moment its own
stamps or an in-service people count show the service running, never at the time
of the import. One a recorder on this server began writing after the import
reached it is left open. Each close is a `[history]` line.

History lists a service by its timeline or its attendance record, so a service that
arrives with sound-level readings and neither is kept but does not appear there. The
import says how many, in its result, and on an `[archive]` line; it says nothing when
there are none.

When an import left something undone, left a service out or set aside
[readings a deleted recording left](#readings-a-deleted-recording-left), what it says stays on screen until it is dismissed.

Importing the same archive twice changes nothing. Every file is read and validated
before anything is written, so a corrupt archive cannot leave a half-imported year.

Inspect and import unpack the archive into a scratch folder, `tmp/` in the data
directory, a file at a time, and read each raw file back as they write it, so the
server holds the uploaded zip and the store records but never the unpacked
archive. The folder is removed when the inspect or import ends, however it ends;
one left behind by a power cut is removed by the next import, on an `[archive]`
line. The disk needs room for the unpacked archive while it runs, up to 1 GB.

An archive is refused whole, with nothing written, when:

- it holds more than 10,000 files (a heavy install's holds about 3,000), or
  files its directory does not list, or
  would unpack to more than 1 GB, or any one file in it to more than 128 MB.
  Three services a week for three years is about 210 MB at the size above, and
  about 730 MB if every service ran two and a half hours of sound; its largest
  file, the sound history, is at most about 26 MB. A file that unpacks to more
  than 100 times its size in the zip is refused too: the most a real one packs
  is about 34 to 1. Both are counted as the archive is unpacked, not taken from
  what the archive says about itself. The ratio catches only data that packs
  that tightly; an archive packed at 50 to 1 can still unpack close to 1 GB of
  scratch before the total stops it.
- something in it would corrupt a store or break what reads it: a manifest that
  is not a list of services, a record that is not an object, a service key that
  is empty or not text, a key such as `__proto__` or `constructor` anywhere in
  a record, or a list in a record (items, samples, people) that is not a list.
  Inspect refuses it before the import is offered, naming the file, the service
  and the field.
- it is imported with **Merge** and a raw CSV in it has other columns than this
  machine's file of the same name for that service (a meter that reported other
  metrics, or files that rolled differently on the two machines). Rows cannot be
  interleaved across two column sets, and keeping one side's file would drop the
  other's rows. The refusal names the file and the service.

A record whose fields are not what this machine stores (a time that does not
parse, a number that is not finite, a sample that is not a reading, an item that
is null) is stored as it came, as imports always have, apart from each time in
it that parses, which is stored as the UTC instant (`2026-09-17T20:10:00.000Z`)
like every other record's. The import screen names
the first such record, and the log names each one. History leaves an item that is
not an object out of the service and says on its page how many it left out; every
edit, merge, rebuild and backup keeps it. A machine's own backup
always restores: a power cut can leave a raw row that the next row is glued
onto, and a Rebuild then copies that into an item's start. A raw CSV column named
`__proto__` or `constructor` is kept in the file, through a History merge too, but
Rebuild makes no metric of it; one named
`prototype` is an ordinary column.

Download checks what an import of the file would do: its file count, the bytes
each file and all of them unpack to, and every record. It never refuses. Each
finding is an `[archive] export:` line in the log, which is where the operator
learns of it: the screen does not show them. Each refusal, and each record
named on import, is likewise one `[archive]` line, giving the reason and the
service key, never the record's contents. Attendance samples a merge left out
are on the log too.

Baptism sessions (`baptism.json`) restore separately from the per-service choice
above: every session in the archive merges into the local list by id, whatever is
picked for its service, and none of the operator's existing sessions are evicted
to make room — an import can legitimately leave the store holding more than its
normal cap. A live Finish afterward pares the store back toward that cap one
session at a time rather than dropping the whole excess at once, and logs how
many it evicted.

### Files set aside

An import moves a raw file out of the archive, unchanged, to
`archive-set-aside/<service folder>/` in the data folder, beside `archive/`, rather than
show readings twice or write over them. A file whose name there is taken gets a free one
(`spl.101-2.csv`). Nothing reads it there: no chart, **Rebuild from raw**, merge, export or
backup. The app never removes one. There are two kinds, told apart by name:

| Name | What it is | Safe to delete |
|---|---|---|
| `spl.101.csv` | [a second copy](#a-second-copy): its readings are in another recording | once History looks right |
| `only-copy.spl.csv` | [readings left by a deleted recording](#readings-a-deleted-recording-left): some may be nowhere else | only if you do not want them |

#### A second copy

A raw file is set aside as one when all three are true:

- a History merge on this server moved it into a service (`spl.101.csv` and up),
- no record holds its readings there any more: an import sets that service to the archive's,
  now or before, or it was deleted; and the archive has no file of that name for it,
- the service it came from is here again, with every row of it in its own files, counting
  copies.

Its readings are therefore in the other recording, and the file would show them twice. The
screen says `set aside 2 files of readings "Morning" had from "Fragment", now back`, and the
log names each:

```text
[archive] import: setting 2026-09-20_100-200-1002/spl.101.csv aside as archive-set-aside/2026-09-20_100-200-1002/spl.101.csv, which a merge had moved in: all 3120 rows of it are in 100:200:1001, which is back.
```

A merged-in file with even one row that is not there stays where it is. The screen says
`Left 1 file of readings from an earlier merge in "Morning"; 12 readings may show twice.`,
and an `[archive] import: left` line names the file.

If a file cannot be read or moved, or a file of the service that comes back could not be
written, the target is left unfinished with its History entry as it was, or, when the
target is not being replaced, the service that comes back is not in History yet. The screen
says `1 service is not finished`. Import the same archive again with the same choice. Files
cannot be moved when `archive/` is on another disk than the rest of the data folder
(`EXDEV` in the log).

Two cases can leave readings twice, or once where the archive has them twice:

- An import left a file in the target while the service it came from is here, and the next
  archive holds only one of the two. The file stays, so its readings are in both services.
- An archive holds two numbered files with the same rows for one service, and this machine
  has those rows once. Each file is compared alone, so neither is written.

Once History looks right it is safe to delete. To put one back:

1. Stop the server.
2. Move the file into the service's folder under `archive/`, under a number not taken there,
   such as `spl.101.csv`.
3. Start the server and press **Rebuild from raw** on the service.

#### Readings a deleted recording left

Deleting a recording in History keeps its raw files. When an archive then brings that
service back, under **Keep mine** or **Replace mine**, the archive's raw files take the
place of those here. One that holds a row the archive's file of that name lacks, counting
copies, such as readings recorded after the archive was taken, is set aside first. The
screen says `Set aside 1 file of readings left here by "Morning", which was not in History:
2 readings in it are not in the archive's copy. It is in archive-set-aside in the data
folder.`, and the log names each:

```text
[archive] import: setting 2026-09-20_100-200-1001/spl.csv aside as archive-set-aside/2026-09-20_100-200-1001/only-copy.spl.csv, left here by a service with no record: 2 of its 3122 rows are not in the archive's file, and no other recording is known to have them.
```

- A file with nothing the archive's lacks is written over, and nothing is said.
- A file the archive has none of by name stays in the service's folder. **Rebuild from raw**
  brings its rows into the recording.
- **Merge** sets nothing aside: it adds the archive's rows to the file here.
- A file that cannot be read or moved is not written over. It is listed with the files that
  could not be written, and the service comes back with it. Move it out of the service's
  folder yourself, then import the archive again to bring the archive's file in.
- If the import stops after the move, the file is missing here until the same archive is
  imported again with the same choice.

To put one back, in place of the archive's file. Do not add it beside that file under
another number: the rows both hold would then count twice.

1. Stop the server.
2. Move `only-copy.spl.csv` to `spl.csv` in the service's folder under `archive/`, over the
   file there.
3. Start the server and press **Rebuild from raw** on the service.

If the archive's file also has rows that one lacks, they are gone from the service then. To
have both, before the rebuild in step 3 delete the recording in History and import the
archive again with **Merge**, which adds only the rows missing. Compare the first line of
the two files before you delete it: with other columns, that import is refused. What was edited in History
since the first import goes with that delete.

## Editing a recording in History

Correcting a recording — trimming its window, recalculating attendance, merging
two same-day recordings, deleting one — is a different operation from importing
an archive, and it treats the raw layer differently in each direction:

- **An archive exported before a merge still holds the source.** Importing it
  leaves the source out, or brings it back and [sets aside](#files-set-aside) the files
  that were merged; see [Export and import](#export-and-import).
- **Merging two recordings moves the raw files.** Each of the source's files is
  renamed into the target's folder under a new number, `spl.csv` to `spl.101.csv`,
  and nothing in it is rewritten. Numbers start at 101, or one past the highest
  there, so `spl.101.csv` came from another recording: a recorder numbers its own
  files from 1. Every reader takes each file's own columns and walks the rows in
  time order whatever file they are in. A recording holds 1000 files of a kind at
  most, and a merge that would pass that is refused. The source's emptied folder is
  removed; a file in it that is not one of these stays, folder and all, and an
  `[archive]` line names it. Not optional: SPL rebuilds its record from these rows
  after a restart, so a merge that left them behind reverted itself the next time
  the box came up. Every file on both sides is read first, so one that cannot be
  read refuses the merge with nothing moved.
- **Merging two recordings re-keys the source's baptism sessions onto the
  target.** `baptism.json` holds every service's sessions in one flat list, not
  a record per occurrence like the stores above, so there is nothing to
  combine — a session already saved under the source just gets re-tagged. Left
  behind, it would link to no service at all once the source's own record is
  deleted below.
- **Deleting a recording keeps the raw rows.** Their loss cannot be undone, and
  nothing reads them for a service with no record. Removing an operator's raw
  samples is a bigger decision than "delete this recording" asks for; the
  directory is named `YYYY-MM-DD_serviceKey` if you want to remove it by hand. An
  archive import that brings the recording back keeps the rows the archive lacks; see
  [Readings a deleted recording left](#readings-a-deleted-recording-left).
- **No correction is stored that Edit times would refuse.** The edit itself
  refuses one that ends before it starts or falls outside the recording's
  window; a merge, an import in any mode and Rebuild from raw leave such a
  correction out of what they write and name it, item and times. The one
  write that keeps a record's corrections unchecked is a merge that only moves
  the source's record onto the target, which changes neither its items nor its
  window. Two writes at start-up do not check either: closing a record a crash left
  open, at the last moment its own stamps or a people count show, and the
  once-per-install repair of a record an older version closed. Either can end
  a run or the record before a correction made on it, which then stays stored.
- **Correcting one item's times never touches the raw rows.** An item's start
  and end are an observation the raw `events.csv` also holds, so a correction is
  stored beside the items as an overlay (`itemTimeEdits`) and applied on every
  read. Rebuilding the record from `events.csv` re-derives the raw run and the
  correction goes straight back on top, so a rebuild cannot undo an edit. Reset
  removes the overlay and the row reads what the recorder saw.
- **Merging two recordings keeps a correction only one of them has.** Where
  both recorded the same run of an item (its nth run in each), the merge keeps
  the target's run. A correction the source made to it moves onto the target's
  run when the two runs are the same moment (their recorded spans overlap; a
  run left open ends where its record ends) and the edit could be typed on the
  merged record: the run still ends after it starts, inside the merged window
  (the target's start to the later end). When both corrected that run, the same
  times are kept once, and different ones keep the target's. A correction of
  the source's the merge does not apply (its run is gone, it does not fit the
  run it would land on, or the target has its own) is named on a `[history]`
  line, and after the merge History says how many. The same check runs on
  every correction the merged record would hold, the target's own included:
  one that names no run in it, or that no longer fits once the merge closes or
  moves its window (an open target ends where the source ended), is removed,
  logged, and counted after the merge as this service's. Enter it again in
  **Edit times** if it still applies: the `[history]` line names each one the
  merge did not keep, its item and the times it set (the first five, then how
  many more), and the merge's reply carries every one.
- **A corrected item does not move its neighbours.** Shortening an item leaves a
  gap before the next one, and the table shows the gap. Closing it would invent
  timings for items nobody asked about.
- **Trimming the window trims the corrections with it.** A correction is pulled
  back to the new start or end the same way the items around it are; one that the
  trim leaves with no run, or with no time left to describe, is dropped and named
  in the log.
- **A service that is recording right now cannot be edited at all.** The
  recorder holds the same record, so any change races its next write. History
  refuses until the service ends. That holds when no live item has come for ten
  minutes too: the record is still open, and the refusal says why and how it
  clears. Planning Center switched off: "...so nothing can end the recording. It
  can be edited once Planning Center is switched back on." No plan selected:
  "...nothing can tell it has ended. It can be edited once a plan is selected."
  Planning Center not answering: "...It can be edited once Planning Center is
  back." None of those (the poller stopped, a recorder stuck): "...no update in
  over ten minutes. It can be edited after a restart." The first three clear
  when a tick closes the record. After a **restart** History allows the edit,
  since nothing is held open any more; a service still running in Planning
  Center then records as a new recording under its own key, so merging or
  deleting one that is still running is split again. The server log has a
  `[history]` line for each refusal, naming which of the four states it was.
  Neither the people count still sampling the room after the service ended nor a
  baptism session still running refuses an edit. After an edit during its
  taper the recorder keeps sampling the edited record to the taper's end; a
  delete or a merge ends it. The log says which with an `[attendance-recorder]`
  line.
- **Nor can one whose record could not be read.** Every edit rewrites the
  record from what it read, so History refuses until the file reads and the
  server restarts.
- **Nor one whose record could not be saved yet.** The recorder holds the only
  current copy and retries the save; History and an import over that service
  refuse until it lands. See
  [When a recorded service cannot be saved](ops/reliability.md#when-a-recorded-service-cannot-be-saved).

### A merge that stopped part-way

The raw files move first (sound levels, attendance counts, item timings, baptism
timings), then the records, the timeline last, so the merged-away service stays
listed until all of it has moved. A merge can stop anywhere on the way: a file that
will not move, a full disk, a restart, a power cut. Each row is then in one folder or
the other, and **pressing Merge again, on the same recording into the same one,
finishes it**, with every row once, however often it stopped (one exception is
[below](#rows-doubled-after-a-stopped-merge)). The reply and a
`[history]` line say which kinds have all moved and which have a file still to move;
the History page keeps that notice up until it is dismissed. If not even the first
file could be moved, nothing has changed and nothing is left to finish.

`history-merges.json` in the data directory remembers which merges began and which
finished. While one is part-way, both its recordings are locked to everything that
would change their raw files or take a record away:

| | |
|---|---|
| The same merge again | Finishes it |
| Another merge, a delete, **Rebuild from raw**, a baptism rebuild | Refused, nothing changed: `"A" is part-way through being merged into "T". Press Merge again on "A", choosing "T", to finish that first.` It adds why the last try stopped, naming the file: free that file, then press Merge again |
| An import | Leaves both out and takes the rest |
| An export or a scheduled backup | Goes ahead |
| Editing times, trimming, recalculating | Allowed: they change the record alone |
| Recording resumes on one of them | It carries on from the stored sound record, not rebuilt from raw |

On start, an `[archive]` line names each merge still part-way. If one of the two
recordings no longer has a record, nobody can finish the merge: the lock comes off, an
`[archive]` line says so, and no raw file is touched.

`history-merges.json` never decides which files move, so a merge still finishes with it
damaged or gone. If the server cannot **read** it, it does not know what is locked, and
refuses every merge, delete, rebuild and import until the file can be read and the
server has been restarted.

Two rare cases need a hand before the lock comes off:

- **Merge again says the target `has no file number left`.** Stop the server, and in the
  target's folder rename the highest-numbered files of that kind to low numbers no file
  there uses (`spl.999.csv` to `spl.3.csv`). Start it and press **Merge** again.
- **The target's record is gone, and another record cannot be read.** The server cannot
  tell which of the two it is, so the merge `stays part-way`. That `[archive]` line names
  the file it could not read: make it readable and restart, and the lock comes off.

#### Rows doubled after a stopped merge

While a merge is part-way, rows in `archive-exit-rows.jsonl`
([What it keeps](#what-it-keeps)) are matched against their own service's folder, not
the one the merge moved some of its files to. A row leaves the
file once it is on disk, so this matters only when it could not leave: the log says the
file `could not be rewritten, set aside or removed`, or that the service's files could
not be read or synced. If a merge then moves that service's files and stops part-way,
the next start can write such a row again, and it is in the target twice once the merge
is finished. While the log says so, restart with the disk working before you merge.

### Rows already in both

A merge stopped by v1.33 or older could leave a kind of row in both recordings, and so
does an archive that brought a merged-away recording back. Before it moves anything, a
merge checks whether every row of one of the source's files is in the target already,
and if so changes nothing and says:

`Every sound reading in "A" is already in "T". An earlier merge may have stopped part-way, or "A" came back from an archive. Nothing was changed; see the log.`

To finish it by hand:

1. Find the `[archive] merge … was refused` line on `/log`. It names the files and
   both folders.
2. Stop the server and copy both folders somewhere safe.
3. Look for a few of the named file's rows in the target folder's files of the same
   kind. If they are there, move the named file out of the source's folder.
4. Start the server and press **Merge** again.

The comparison has to fit in the merge's 8 seconds. On a disk too slow for that, Merge
says instead, every time:

`The merge was stopped: the disk was too slow to answer, and the merge could not start in time. Nothing was changed and nothing recorded was lost; try again.`

Try once more when nothing else is using the disk. If it says so again, no log line names
the files: follow steps 2 to 4 for every kind of raw file that is in both folders.

The same steps are the way out in the one case where the rows are not a copy: two
servers that recorded at the same time can each have a file of a row or two that match
to the millisecond. A source file that gained rows since the old merge is not caught,
and its older rows are then in the target twice.

On a FAT or exFAT disk a power cut during a merge may leave one file under two names.
Check the disk before you delete either.

### Rebuild from raw

**Edit times → Rebuild from raw** throws the stored summaries away and derives
them again from the rows underneath, each from its own file:

| Record | Derived from | How |
|---|---|---|
| Item timings | `events.csv` | Every `kind=item` row in time order. An item going live again within ten minutes of its last entry closing is the operator stepping back and reopens that entry; anything later is a re-run with its own. Each entry ends when the next row fires, the last at the recording's end. A row whose `at` cannot be read is skipped and counted on a `[service-timeline]` line |
| Sound levels | `spl.csv` | The same fold the recorder does live — per-item max, Leq and sample count. A row whose `at` cannot be read is skipped, rather than becoming an item's start or end, and counted on an `[spl-history]` line. When `spl.csv` holds fewer readings than the record (rows a merge moved away while a recording outran it, or a raw file an import could not write), the record is kept as stored and an `[spl-history]` line says so; a recorder resuming the service after a restart does the same |
| Attendance | the record's own samples | Peak, lowest and last re-derived, as **Recalculate** does |
| Baptism sessions | `baptism.csv` | See [Baptisms are merged, never replaced](#baptisms-are-merged-never-replaced) — unlike the other three, this leg never removes a session at all, not even at the MAX_SESSIONS cap: a new session the store has no room for is simply not added, not evicted for |

It reports what it **derived** and, separately, what it left alone: a record the
raw layer holds nothing for is untouched and said to be untouched, rather than
reported with the count it already had. A recording with no raw rows at all is
refused, as is one whose service is still recording.

What survives: the recording's identity and window, the pacing reset, the
per-item include/exclude overrides, and the per-item time corrections — those
are an overlay over the rebuilt run rather than a change to it, so the rebuild
re-derives the raw timings and the correction goes straight back on top. A
correction the rebuilt run no longer takes is left out: a raw row is stamped
when the sound-level recorder saw the change, which can be after Planning
Center's go-live the recording started the item at, so a correction ending
within those seconds would end before its rebuilt run starts. The rebuild
names each one it left out, item and times, on a `[history]` line and in its
reply, and History says how many.

A correction follows its RUN, not its row number. The rebuild pairs the nth run
of an item to the nth run, the same way it carries the recorder's own
include/exclude observation, so a rebuild that finds items the stored record
never had moves every correction along with the run it was made about rather
than leaving it on whichever row inherited its number. A correction whose run the
rebuild no longer produces at all is left out, and named with its item and times
on the rebuild's `[history]` line and in its reply, with the rest it left out.

Rows written before the item id and planned length were archived carry only a
title. Those are matched to the stored record by title; a title the record never
held gets an id derived from the title, and the log says which.

### Baptisms are merged, never replaced

The other three legs above replace what they hold; baptism sessions do not,
because `baptism.json` can hold a session the rows never could: one split
across a mid-session `serviceKey` roll (its start and finish land in two
different archive directories, so no single replay produces it), one recorded
before the raw layer existed, or one whose rows were lost outright. Replacing
a service's whole set of sessions with what the rebuild reconstructs would
delete every one of those.

So the rebuild merges instead. Each rebuilt session is matched against EVERY
stored session first by `id`, decided for the whole batch before any session
falls back to the next rule, then against the nearest still-unmatched stored
session within two seconds of its `startedAt` — nearest across every
candidate pair at once, not merely the first one tried, for one recorded
before the timer threaded its own stamp straight through to the row (older
sessions can be off by about a millisecond).

A match keeps the stored session's own id, start time and labels no matter
what; what happens to its people and finish time depends on how the two
compare:

| Rebuilt finish vs. stored | People match | Result |
|---|---|---|
| later by more than 100ms | — | **Updated** — a genuinely later Finish the store never saved (a re-Finish that DID reach the row, because the service was still open, but whose own save to `baptism.json` failed at the time) |
| within 100ms (the same Finish) | yes | **Unchanged** — reproduced exactly; nothing written |
| within 100ms (the same Finish) | no | **Disagreeing** — the store is authoritative for the same Finish, so it is left exactly as it is, and the disagreement is logged: it can only mean a lost row or a replay defect |
| earlier by more than 100ms | — | **Newer** — the store's own correction is newer than what these rows can show (presses made after the service closed, or a serviceKey roll — an Undo and a longer re-Finish that never reached that service's rows again); a rebuild must never revert it |
| either side's finish time will not parse | — | **Left as stored** either way, logged: there is no reliable answer to compare against |

100ms separates real clock skew (at most a few milliseconds) from a human
undoing a Finish and pressing it again, which takes far longer. An unmatched
session with a readable finish time is **added** — unless the store already holds MAX_SESSIONS (2000) sessions, in which case adding it would mean evicting
something else to make room, which a rebuild never does; it is counted as
**full** instead, and logged, exactly as if a rebuild found no unmatched
sessions to add at all. One whose finish time will not parse is discarded,
not added, and logged. A stored session with no rebuilt counterpart at all
is **kept**, left exactly as it is — an update to a DIFFERENT session can
never displace it, at the cap or otherwise; see
[Rebuild from raw](#rebuild-from-raw) above.

Three surfaces report this, at three different levels of detail. The
`[baptism]` log line names `updated` and `added` as running counts, then
`unchanged`, `newer`, `disagreeing` and `kept` as running counts too (zero
included), `invalid` only when it is not zero, and `full` only when it is
not zero, in a line of its own naming the cap and how many sessions could
not be added. The Baptisms page's own result names every category except
`unchanged`, since a session the rows reproduced exactly needed nothing said
about it — `updated` and `added` always shown, the rest (including `full`)
only when they are not zero. History's result names the same categories the
Baptisms page does, but folds them into "what was written" (`added`,
`updated`, shown only when nonzero), a "left alone" breakdown (`newer`,
`disagreeing`, `invalid`, `kept`, each shown only when nonzero), and `full`
as its own clause when nonzero, since its one line already covers three
other legs.

Reachable from three places, all of which post the same merge: the Baptisms
page's own **Rebuild from raw**, in its header, targets one service on its own
(`POST /api/baptism/rebuild`); a save-failure entry's own **Rebuild from raw**,
in the Timer card's note, targets that entry's own service the same way;
History's **Rebuild from raw** runs the same merge as one more leg alongside
timings, sound and attendance. A session the merge **adds or updates** that
also names a save-failure entry's own id clears that entry on the server,
whichever of the three routes did the restoring — added covers the ordinary
case (Finish's own failure left no copy in the store at all); updated covers
a LATER re-Finish that failed, where the store already holds that session's
earlier, now-stale Finish and the rebuild brings it up to date instead of
adding a second copy. A session merely left as it was — unchanged, newer in
the store, or disagreeing with the rows — never clears the entry, since
nothing about the stored record changed; nor does one the rebuild could not
restore (an unreadable finish time, or a store already full). See
[Recovery](features/servicecue-and-baptisms.md#recovery) for what the note
itself shows.

### Raw in the bundle, effective in the workbook

The archive bundle exports the **raw** records plus their overlays, so an import
restores both the recording and the corrections with Reset still working. The
History workbook (`GET /api/history/export`) exports the **effective** times, so
the spreadsheet and the History panel agree.

## Services with no raw layer

A service recorded before the raw layer existed has only its summaries, and is not in an archive's CSVs. Rebuild from raw refuses a recording with no raw rows.

## Not included

- **Wireless RF and battery.** Sampled but not stored; the layout leaves room for it.
- **OBS, REAPER and OSC state.** The event log covers plan-item changes and
  automation firings.
- **Transcripts.** Large, with their own privacy questions.
