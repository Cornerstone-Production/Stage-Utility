# Resi

Shows whether Resi is streaming — in the context bar, on Home, and as a layout
object on any screen, the same places the recording widgets appear.

## What it needs

**Settings → Integrations → Resi**

| Field | |
|---|---|
| Resi Email | your Resi account sign-in |
| Resi Password | stored encrypted, like every other credential here |
| Encoders to watch | optional; blank watches all of them |

## Why it wants an account login

Resi publishes a "Go Live API" that takes a scoped client id and secret. It
cannot answer this question. That API has no way to list active streams — the
only way to get a stream's id is to be the thing that started it — so it can
report on a stream Stage Utility began and nothing else. If your Resi goes live
on a Resi schedule, it is invisible to that API. There are no webhooks either.

The endpoint that *can* answer reports encoder state, which is true whoever
started the stream. It is part of Resi's own web app rather than their published
API, and it takes an account sign-in because that is what it is built for.

**This means Resi could change it without notice.** If they do, the integration
shows an error and everything else in the app carries on. Nothing else depends
on it.

## What it reports

| | |
|---|---|
| **Live** | any watched encoder is streaming: its status is `started`, its operational state is not a stop, and it has reported within the last 10 minutes |
| **Off air** | Resi is reachable and no watched encoder is streaming |
| **—** | Resi is not set up, or cannot be reached |

Resi does not clear an encoder's `started` when it stops reporting, so a record that
says `started` while its operational state says stop, or that has not refreshed for
10 minutes, is not counted as live: an encoder that finished last night does not
read Live. The status is asked for every 15 seconds while a screen or rule is
reading it and every two minutes otherwise.

Two things are read, from two places. The encoder status list is the live state
and carries nothing else — no encoder name and no start time. Resi's broadcast
list supplies both, joined on the encoder id: it is what puts a name rather than
a bare id under the widget, and what names the encoders in the **Encoders to
watch** picker.

The broadcast list is re-read about once a minute and is allowed to fail. If it
stops answering, encoder names fall back to their ids and the elapsed clock to
the rule below, the log says so on a `[resi]` line, and the live/off-air readout
is unaffected.

### Elapsed time

The broadcast Resi is running carries its own start time, and that is what the
clock counts from whenever a broadcast matching the live encoder is on the list.

Where there is no matching broadcast, the elapsed time is measured from the
moment Stage Utility **watched it go live** — a poll that found Resi reachable
and off air, followed by one that found it streaming. The sighting has to be
unbroken: a failed poll, switching the integration off, or saving a different
account or encoder choice in between means the start was not watched. That
moment is saved, so restarting the server mid-service does not reset the clock
to zero; it is dropped when the account changes.

A stream with neither — already running the first time Stage Utility looked, and
no matching broadcast on the list — shows **Live** with no elapsed time. This is
the honest answer: the app has no way to know how long it has been going, and a
clock started at first sight would time how long the integration had been
running, not the broadcast. The clock returns for the next stream.

A broadcast is only matched while now is inside its scheduled window, plus 15
minutes for a broadcast that runs past its scheduled end, so last week's service
cannot supply today's clock.

## On a screen

**Streaming status**, with its **Platform** set to Resi, is a layout object and the
twin of **OBS status** and **REAPER status** — the same three states in the same words, so a wall carrying more than
one of them reads as one design:

| | |
|---|---|
| — | dimmed. The screen has just loaded and Resi has not answered yet |
| Offline | dimmed. Resi is not set up, or cannot be reached |
| Off air | gray — reachable, nothing going out |
| Live | green, with the elapsed time underneath |

Green, not the red a recorder uses: red is what OBS and REAPER mean by rolling,
and a wall carrying both should tell them apart by color rather than by weight.

Live fills the whole widget by default, exactly as OBS status and REAPER status
fill red while recording — the four sit side by side and are meant to read as one
set. Turn **Fill green when live** off to color just the word instead. **Hide
when idle** makes it a tally light, drawing nothing at all until something is
going out.

**Streaming status** is the same widget asking about every platform at once, or
about one you pick.

**On Home** the same widget is drawn as a card instead: the platform's name, the
state as a word, and a line saying whether Resi is connected — the shape SPL and
the recording cards use, so a row of them reads as a row. Anywhere else — a
console, a display — it is the wall widget above, matching OBS status and REAPER
status beside it. The surface decides, not which of the two objects you picked.

## Automation

- **Triggers:** Resi goes live · Resi stops streaming
- **Condition:** Resi is streaming
- **Command pair state:** `app:resi.live`

"Stops streaming" deliberately does not fire when Resi merely becomes
unreachable. Unreachable is unknown, not stopped, and a rule that stopped a
recording because an API call timed out would do it mid-service.

An ON/OFF command pair can read `app:resi.live` as its state, so a console button or
a Home Assistant switch shows green exactly while Resi is on air rather than
while somebody once pressed it. Pick it in the **State variable** select on the
`_on` half. There is no action here that starts a broadcast — the pair is
whatever your own command does, and this is the truthful answer about what came of
it. A Resi this app cannot reach reads unknown, for the same reason the trigger
does not fire. See [State from Stage
Utility](../automation.md#state-from-stage-utility).

## What the log says

Under `[resi]` on `/log`:

- `[resi] polling encoder status` when the integration starts
- `[resi] status unavailable (…) — backing off quietly`, once per outage. The card
  reads *Can't reach Resi*, the readout goes to **—**, and a rejected sign-in is
  dropped so the next attempt signs in again
- `[resi] broadcast list unavailable (…) — encoder names fall back to ids and the elapsed
  clock to what we observed`, and `[resi] broadcast list readable again — …` when it
  returns
- Test connection reports how many encoders it found and how many are live

`RESI_DEBUG=1` logs one encoder record in full, scrubbed, as `[resi] encoder payload shape:`
each time the poll connects (at start, and again after an outage); leave it off outside a
debugging session.
