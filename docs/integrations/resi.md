# Resi

Shows whether Resi is streaming — in the context bar, on Home, and as a layout
object on any screen, the same places the recording widgets appear. Watches each
encoder and decoder on the account: the **Resi** page shows what each is sending or
playing, and a rule can fire when an encoder loses its input or its audio channels.

## What it needs

**Settings → Integrations → Resi**

| Field | |
|---|---|
| Resi Email | your Resi account sign-in |
| Resi Password | stored encrypted, like every other credential here |
| Devices to watch | which encoders and decoders to watch, and what to call them |

### Devices to watch

The list is read from the account once the sign-in is saved, whether or not Resi is
switched on.

- **All encoders** counts every encoder on the account, ones added later included.
  **Selected encoders** counts only the ones ticked. An encoder that is not watched
  does not make Resi read Live.
- **Decoders** are watched only when ticked.
- **Friendly name** and **Site label** are optional. A device with no friendly name
  uses Resi's.

A ticked device that Resi stops listing stays in the list, marked *Resi no longer
lists this*, until it is unticked and saved. An encoder choice saved as ids in the
older **Encoders to watch** field is read as **Selected encoders** until a new one is
saved.

## The Resi page

**Resi**, under Devices in the sidebar, has a tab for **Encoders** and one for
**Decoders**, at `/resi/encoders` and `/resi/decoders`. Every watched device of that kind
is side by side:

- **Problems** are listed at the top on both tabs, and counted on the tab they belong to.
- **Previews** holds each device's picture, state and, for a live encoder, how long it has
  been live. Press a picture, or the arrows under it, to make it large, and again to put
  it back. A running preview plays on through the move.
- **Stats** holds each device's audio meters, every [reading](#device-readings), and a line
  of its upload or download over the last 15 minutes. A minute with no reading is a break
  in the line.

While Resi cannot be reached the readings are hidden, not left standing. **Manage
devices** opens the [settings](#devices-to-watch), and **Resi Studio** opens Resi's own site.

### Previews

Pictures and meters stay off until **Start previews** is pressed. Each preview is 6 to 7
Mbps from `resi.media` to that browser, not through the server, and may count as a viewer
in Resi. Changing tab, leaving the page or hiding it stops them all. A decoder's preview is
the stream it is receiving: Resi does not send back the picture at the decoder's output.

No sound is played. Each running device is played once, from one of two copies:

| Copy | Where |
|---|---|
| DASH, in Shaka Player | a browser with Media Source Extensions and a mouse or trackpad |
| HLS, the backup | phones, tablets, and wherever the DASH copy will not start or stops part way |

It moves from DASH to HLS once. When neither plays, the picture reads *Preview
unavailable* until the previews are started again.

A device that has just started on a new broadcast has no picture until Resi lists it, which can take
a minute: the preview keeps asking, and reads *Preview unavailable* if it is never listed.

### Audio meters

One meter for each channel of the stream. The numbers follow the order the browser decodes
to, and **have not been confirmed against a real encoder**: with more than two channels, put
a tone on one input and see which meter moves before trusting them. A stream coded as 7.1
also has one low-frequency channel, which carries only the bottom of its input. A channel
the stream has
[lost](#problems) is drawn as a dashed outline. A line under the meters says when they do
not tell the whole story:

| | |
|---|---|
| Playing the backup stream | the HLS copy, with every channel |
| This browser cannot split 8 channels | the copy has all 8, and the browser hands over fewer |
| The backup stream has 2 of 8 channels | the HLS copy itself carries fewer |
| Showing 2 of 8 channels | fewer arrive, and it cannot be told which of the two it is |
| No sound measured. Safari does not share it; try Chrome. | nothing but silence since the preview started |
| No sound measured | the browser would not let the page listen; `/log` says why |
| No audio to show | the stream has no audio |

Safari's engine gives a page no sound from either copy, so its pictures play with empty
meters. A stream that is truly silent reads the same, in any browser.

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
reading it, once a minute while nothing is but [history](#history) is being recorded or a
decoder is looked for, and every two minutes otherwise.

Two things are read, from two places. The encoder status list is the live state
and carries nothing else — no encoder name and no start time. Resi's broadcast
list supplies both, joined on the encoder id: it is what puts a name rather than
a bare id under the widget.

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

### Device readings

While the [Resi page](#the-resi-page) is open, an object with a
[**Device** or **Compact metrics**](#one-device-or-its-readings) is on a screen or being set up, a rule uses one of the two [device triggers](#automation), or another client has
[named the `resi:devices` channel](../reference/api.md#channels), each watched device is
read as well:

| | Read | |
|---|---|---|
| Encoder | input and its format, upload, CPU, temperature, memory, network link, version | every 15 seconds while live, once a minute off air |
| Decoder | what it is playing, position, buffer, download, player version, LAN mode | every 15 seconds |
| Stream | video and audio format, and the number of audio channels | every 15 seconds while it runs |

With no such rule or client, they are read once a minute for the [history](#history)
while something is live or playing. Otherwise only the decoder list is, inside a service
window and with a decoder watched, and outside one Resi gets the same requests as for the
live state alone. A reading Resi did not give is blank, and one that fails
does not affect the live state. Network addresses, serial numbers and stream
addresses in Resi's answers are dropped as they are read.

`GET /api/resi/devices` answers with the latest.

### History

While a watched encoder is live or a watched decoder is playing, one reading a minute of
each watched device is kept for 30 days, with or without a page open: upload or download,
CPU, temperature, memory, buffer, whether there is an input signal, and the number of
audio channels. Device ids are kept with them, and no name, address or event.

- With nothing showing Resi, a stream is noticed up to two minutes after it starts, and
  the record begins there.
- A decoder that starts playing while no watched encoder is live is noticed within a couple
  of minutes inside a [service window](../ops/reliability.md#winding-down-between-services),
  when Resi is asked for its decoder list once a minute. Outside one it goes unrecorded,
  unless something [reads the devices](#device-readings).
- With no upcoming window known, or **Wake around service times** off, the list is asked
  for once a minute all week: like the Planning Center poll, this does not go quiet on a
  schedule it could not read.
- A decoder list that will not read ends the record of a decoder playing on its own after
  10 minutes.
- A minute that could not be read is missing, not filled in.

It is read with [`GET /api/resi/history`](../reference/api.md), and a config snapshot leaves
it out.

### Problems

| Problem | Said when |
|---|---|
| No input signal | a live encoder reports no signal on any capture input, in a report less than 10 minutes old |
| Audio channels missing | the running stream has carried fewer audio channels than earlier in the same broadcast, for two reads in a row |
| Stopped reporting | an encoder still says it started, and has not reported for more than 10 minutes and less than 12 hours |

An outage neither starts nor ends a problem. What these do not catch:

- one of two inputs lost while the other still has a signal
- silence: the channels are counted, not listened to
- channels already missing when the broadcast started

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

### One device, or its readings

With **Source** on **Resi**, **Streaming status** and Home's **Streaming** have two more
settings, in the layout editor and in a Home card's right-click menu:

- **Device**: **Any**, or one [watched](#devices-to-watch) encoder or decoder. The object
  then carries the device's name and answers for it alone. If the list cannot
  be read, the layout editor says so with **Retry** in place of the picker.
- **Appearance**: **Status** is the widget above. **Compact metrics** is a tile with the
  device's site, name, state and elapsed time, two readings (input format and bandwidth for
  an encoder, buffer and bandwidth for a decoder) and any problem. With **Any** it counts what
  is live, what is playing and the devices with a problem.

A tile too short for all of it leaves out the site first, then the readings. A decoder has no
elapsed time, and nor does a count of devices. **Fill green when live** applies to **Status** only. **Hide when idle** keeps
**Compact metrics** on screen while there is a problem or Resi cannot be reached, and hides
nothing on Home.

Before Resi has answered it shows a dash, and with Resi switched off **Compact metrics** says
**Resi is not set up**. A device that is no longer watched stays chosen and reads **Device no longer watched**.
Either setting has the devices read from Resi
([Device readings](#device-readings)); a plain **Streaming status** reads the live
state only.

## Automation

- **Triggers:** Resi goes live · Resi stops streaming · Resi loses its input · Resi
  loses audio channels. The last two take one watched encoder, or any of them when left blank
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

### Video feeds of the devices

A [Resi stream](video-feeds.md#resi-stream) is a video feed of one encoder or decoder,
for a layout or Home. While a screen is showing one, or the Video feeds page is open, Resi
is read every 15 seconds: the live state, the decoder list, and which broadcast each live
encoder is on. A stream's manifest is read once. Nothing is read for a feed no screen is
showing.

## What the log says

Under `[resi]` on `/log`:

- `[resi] polling encoder status` when the integration starts
- `[resi] status unavailable (…) — backing off quietly`, once per outage. The card
  reads *Can't reach Resi*, the readout goes to **—**, and a rejected sign-in is
  dropped so the next attempt signs in again
- `[resi] broadcast list unavailable (…) — encoder names fall back to ids and the elapsed
  clock to what we observed`, and `[resi] broadcast list readable again — …` when it
  returns
- `[resi] encoder readings unavailable (…)`, once per outage, and the same for
  `encoder inputs`, `decoder list` and `stream details`, each with a `readable again`
  line when it returns
- `[resi] history: recording, one reading a minute` when something goes live or plays,
  `[resi] history: recording stopped` when nothing is any more, and `[resi] history: removed
  1 day past 30 days old` when old days go
- `[resi] history: a reading could not be saved (…)`, once per outage, and `[resi] history:
  readings are being saved again` when it ends
- `[resi] preview of Slate Encoder: the DASH copy would not play (…), playing the backup
  copy`, once per preview, and `the HLS copy would not play (…)` when that fails too
- `[resi] preview of Slate Encoder: This browser cannot split 8 channels`, or whichever
  other line stands under its [meters](#audio-meters), except the backup one
- `[resi] Slate Encoder: no input signal`, `audio channels missing, 2 of 8` or
  `stopped reporting` when a [problem](#problems) starts, and a line when it ends

**Test connection** reports how many encoders it found, how many are live, and how many
decoders there are.

`RESI_DEBUG=1` logs one encoder record in full, scrubbed, as `[resi] encoder payload shape:`
each time the poll connects (at start, and again after an outage); leave it off outside a
debugging session.
