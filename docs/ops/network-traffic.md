# Network traffic

During a service with every integration running and six screens connected, Stage
Utility uses about **1.4 Mbit/s across the whole LAN** for its own state and
control traffic — roughly 0.25 Mbit/s per screen. Video is separate and far
larger (see below): a feed playing on one screen costs about 6 Mbit/s for that
screen alone, on top of the figure above. Between services it is close to
zero.

Figures are calculated from measured payloads and the cadences in the code, not
captured from a packet trace.

## What a screen receives

Everything arrives on one event stream (`/api/events`), plus a few fetches when the
page first loads.

| Channel | Size | Cadence |
|---|---|---|
| `slots:devices` | 4.5 KB | up to 6.7/s during a service — RF, battery, audio level |
| `stage:state-changed` | ~35 KB | only when something structural changes |
| `pco:live` | ~1.2 KB | on change, else a 15s keepalive |
| `messages:state` | see below | when a message is sent, an alert is cleared or runs out, a group or a quick list changes, or the nightly clear removes messages |
| `spl:metrics` | under 1 KB | up to 4 Hz while Smaart is connected |
| `home:snoozes` | under 1 KB | only when a snooze is set, cleared or lapses, and once on connect |
| `trends:prefs` | under 0.1 KB | only when somebody chooses the Trends sound metric, sent only to an open History page, and once on connect |
| `wireless:chargers` | ~0.3 KB per bay | when a bay's reading changes (a charging pack moves about a percent a minute), only to a page drawing bays: a Charger battery widget, the Mic slots page |
| `servicecue:lists` | under 0.1 KB | once per save of the ServiceCue layouts or roles, sent only to an open ServiceCue screen or rundown page, and once on connect; it carries a sequence number, never the lists, which each page then reads again (two small `GET`s) |
| `boards:changed` | ~0.1 KB per board named | once per write to the slot boards, sent only to an open Mic slots page, and once on connect; screens do not name it |
| People's photos | ~1.3 MB total | once, then cached |
| App bundle | ~900 KB | once per deploy |

Wireless receivers report about once per second per channel, which is what sets the
6.7/s ceiling — a 150 ms debounce collapses sixteen channels into at most that many
pushes. Those readings travel on their own channel so a meter moving does not
re-send the plan, slot configuration and layouts along with it.

### Stage messages

`messages:state` carries the day's [stage messages](../features/stage-messages.md)
and what the screens offer for it: `{ rev, serverNow, groups, quickMessages,
quickReplies, messages, alerts }`. The stock groups and quick lists are about 0.5 KB;
at their limits (20 groups, 24 quick messages of 280 characters, 12 quick replies
of 60) they are about 9 KB. A short message adds about 0.2 KB, a 280-character alert
about 0.45 KB and each reply about 0.2 KB, so a day with twenty messages and a few
replies is under 5 KB. The ceiling is 200 messages (the cap) of full-length alerts
each carrying 20 replies (the most one keeps) of full length, about 0.85 MB; a real
day is a small fraction of it. The whole state is sent on every change, not just
the new message.

A page that holds both the alert overlay and a Messages widget (a kiosk screen
showing one) issues one small `GET /api/messages` per subscriber when it loads,
deliberately: the read is a measured request and answer, which is how a screen with
no other server timestamp learns the server's clock, so it is not shared between
subscribers and is sent `no-store`.

It changes only when somebody acts: one frame per send, per cleared alert, per
save of the messaging config that changed a group (adding, renaming or removing
one) or either quick list, once as each alert runs out, and at midnight only when the clear removed
something. Between those it is silent, and with no messages sent it is a single small
frame when a client connects. It is part of the connect-time snapshot, so a
screen that connects while an alert is running shows it. A client that has named
the channels it renders and left this one out is not sent the changes. Every kiosk
screen names this channel, whatever it shows, so that an alert can draw over it;
a Screens-card preview does not. In a layout it is otherwise named only by one
that holds a Messages or Message composer widget.

### Slot boards

`boards:changed` tells an open [Mic slots page](../slots.md#the-mic-slots-page)
which boards a write changed, from wherever it was made: `{ epoch, seq, boards:
[{ id, meta, targets }] }`, where `meta` says the board was created, deleted,
renamed or resized and `targets` lists its changed layouts as
`default:<serviceTypeId>` or `plan:<planId>`. No slot contents travel on it: the
page re-reads only the layouts named, which is one `GET /api/boards/:id/targets`
per board it has open. `seq` counts every write since the server started, so a
page that sees a gap (it reconnected, or the server restarted) re-reads every
board instead. One frame per save, per board created, renamed or deleted, per
copy, revert or promote, and per nightly prune that removed something; silent
otherwise. The connect-time snapshot is the last frame.

## What keeps it small

- **Volatile and static data are on separate channels**, both deduplicated against
  their own last value. A setter called with the value it already had sends nothing.
- **Clients subscribe to what they render.** A screen showing mic slots is not sent
  the transcript. A layout — Home, a custom view, a console — reads and subscribes
  only to the sources its placed widgets draw, so a wall showing a clock asks for
  nothing else. A hidden widget and one inside an embedded view still count. A
  Home tile set to show only during a service, or only the rest of the week,
  does not count until it shows. The layout editor is the exception: it
  subscribes to everything, so every widget's preview has data.
- **Nothing is produced for nobody.** An integration with no subscribers stops
  resolving and serialising.
- **Screens previews kept while the operator is away ride the shared stream.**
  The Screens page stays mounted, hidden, for ten minutes after the operator
  leaves it (see [Previews](../features/operator-app.md#previews)), and its
  previews go on receiving updates through the browser's one shared event stream.
  That adds no connection: the server sees one from that browser either way. It
  does keep the previews' channels in that stream's subscriptions for up to the
  ten minutes, so the cost shows only when a previewed layout draws a channel the
  page now open does not, and the real screens showing those layouts are
  subscribed to the same channels already. A browser not on the shared stream
  does not keep the page at all. A preview that falls off it while the page is
  hidden says so in its next live report, and the kept page is dropped then, so a
  hidden preview holds a connection of its own only for that moment.
- **Images are content-addressed and immutable.** Logos and layout images are
  named by a hash of their bytes, and a person's photo by Planning Center's URL,
  which changes when the photo does; all are cached for a year, except a
  full-size photo standing in for a smaller copy Planning Center has not sent. A slots DISPLAY
  has its photos cropped to the column shape they are drawn at, which is a tall
  sliver — that is the saving. A mic-slots object on a custom layout is
  whatever size it was dragged to, so nothing server-side knows its shape: it
  receives the whole image and the browser crops it.
- **Photos come at the size they are drawn.** Each slot asks for the device
  pixels its photo covers, so a Screens-page preview, drawn at under half size,
  downloads a fraction of what the screen itself does: for an 11-slot and a
  9-slot mic board, 330 KB of photos on a 2x laptop screen and 100 KB at 1x,
  against 837 KB on the full-size screens. See
  [Photos](../integrations/planning-center.md#photos).

Idle, the stream is all but silent: measured at 0 bytes over 12 seconds on a
server with nothing happening, and then a heartbeat of about 40 bytes every 20
seconds, which is how a page tells a quiet stream from a dead one (see
[API](../reference/api.md)). A page that has heard nothing for 50 seconds reopens
its stream once, which replaces a connection that died without being closed; it
does not reopen again until the new stream has opened and gone quiet in turn.

A screen on the [polling transport](../display-urls.md#polling-transport)
(`?transport=poll`) is the exception: it costs one request every two seconds
whether or not anything changed — about 43,000 a day, mostly empty answers. Use
it only on a browser that cannot hold the stream.

## Between services

Integrations back off toward a dormant ceiling (see [reliability](reliability.md))
and the Planning Center poll stretches from 4 seconds to 5 minutes. With nothing
changing, nothing is pushed. A screen left on overnight costs a keepalive.

## Video

A pull or push feed's own picture never travels over the event stream above:
each screen pulls its own copy straight from the relay, at about **6 Mbit/s
per screen per feed** (typical 1080p30 H.264, over WebRTC or HLS). Two screens
playing the same feed cost two copies of that traffic, not one shared between
them. A tile playing a feed's [720p
address](../integrations/video-feeds.md#a-720p-address) costs that stream's own
rate instead, usually 2 to 3 Mbit/s.

- **A pull feed's source is fetched only while something is watching it** — a
  Video widget on screen, or the editor's own preview. With nobody watching,
  there is no connection to the source at all, whatever the switch says. Its 720p
  address is a second source, fetched only while a tile plays it.
- **The relay's own status poll runs only while something watches**
  `video:state` — the Video feeds page open, or a Video widget on screen
  anywhere. With nobody watching, the server asks the relay nothing.
- **Pulled cameras are checked only while the Video feeds page is open** — one
  RTSP `DESCRIBE` or HLS playlist GET per pulled address every 15 seconds, never
  a stream. A client that names `video:probe` in its channel filter is what
  starts it; a display connecting, another page, or a client with no filter
  (curl, Home Assistant) does not. With the page closed the server sends the
  cameras nothing. A camera that wants a login takes two connections per check
  (the first is refused, the second carries the login), and a busy one
  (`406`) is asked up to two more times a moment apart, so up to three asks
  per check.

## Companion

Companion is read on the LAN, and only for a person looking at it:

- **Button export.** The Companion page picker and the command-to-button pairing
  read Companion's export, cached for five minutes. A failed read is not cached.
- **Variables in a key's text.** Opening a page in the picker reads the
  `$(connection:name)`, `$(custom:name)` and `$(internal:name)` variables that
  page's keys name, nothing else: at most 100 distinct variables, no more than four
  reads out at Companion at once however many pages are open, each answer reused
  for 5 seconds and abandoned after 3. With the picker closed, Companion is asked
  for no variables.

## Leaving your network

What reaches the internet, and when:

| To | Why |
|---|---|
| Planning Center | The plan, people, prep tags, photos, attachments and the live countdown. The one required connection |
| GitHub | The update check (release metadata and notes), and an update's download. The first time a Mac asks for the output helper, its zip from the release matching this server |
| SenSource Vea, and SafeSpace | People counts, only while those integrations are on |
| ESPN | Live scores for followed teams, only while any are followed |
| YouTube, and Resi | Whether you are live, only while those integrations are on. From Resi also each watched device's readings and its stream's manifest from `resi.media`, only [while something reads them](../integrations/resi.md#device-readings), and once a minute while something is live or playing; inside a service window the decoder list, once a minute, while a decoder is watched. While a [Resi stream](../integrations/resi.md#video-feeds-of-the-devices) feed is on a screen or the Video feeds page is open, also the decoder list, each live encoder and each running stream's manifest, watched or not |
| Your public ServiceCue page, and Cloudflare | [ServiceCue on the web](servicecue-on-the-web.md), while the Public link is on or a venue is published, and when **Generate token** is pressed: the layouts, rundowns and live position ServiceCue shows, and published stage plots, to the page address you set. With a Cloudflare API token saved, Cloudflare's API too, to update that page |
| `resi.media`, from a browser | The pictures and sound on the [Resi page](../integrations/resi.md#previews), 6 to 7 Mbps for each running device, only between **Start previews** and leaving the page; and the picture of a [Resi stream](../integrations/video-feeds.md#resi-stream) feed, as much again for each screen showing one |
| Wherever an embed or external feed points | A YouTube or Resi player reaches its own platform, and an external feed reaches whatever address it names |

Once, the first time video is switched on with a pull or push feed, the server
downloads the pinned MediaMTX release from GitHub (about 27 MB), unless the
archive was placed by hand; see
[Video feeds](../integrations/video-feeds.md#the-relay-and-its-switch).

Every other integration is LAN-only, and so is a pull or push feed: its picture
passes through Stage Utility's own relay, but never any further than the network
the encoders and screens are already on. NDI is the one path that skips the app
entirely — discovered and received peer-to-peer by the client.
