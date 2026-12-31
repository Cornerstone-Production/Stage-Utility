# Video feeds

Shows camera and program video in layouts and on Home — the **Video** widget's
source. Feeds themselves are set up once on the **Video feeds** page, under
**Screens** in the sidebar.

## The relay and its switch

A pull or push feed (below) plays through Stage Utility's own video relay —
MediaMTX, behind an adapter, run as a child of this server. It appears as its
own **Video feeds** card under Integrations, with a link back to this page
rather than a settings form: the switch, every feed and the relay's ports all
live here and in Advanced instead.

The switch runs the relay only while it is on AND at least one pull or push
feed exists — an embed, an external feed or a Resi stream plays either way, since
none of them needs it. The status line at the top of this page reflects exactly that:

| Switch | Relay feed | Binary on disk | Status line |
|---|---|---|---|
| Off | — | Not yet | Names the pinned MediaMTX release's download size (about 27 MB, 55 MB once extracted) |
| Off | — | Archive placed by hand, not yet extracted | Says it sets up MediaMTX from the archive already in place |
| Off | — | Already downloaded | Nothing — a switched-off relay that has run before needs no warning |
| On | None yet | — | Says the relay starts once a feed pulls from a device or a device pushes to it |
| On | At least one | — | Downloading: a progress bar. Starting: says so. Running: the version and its ports (RTMP and SRT inbound, UDP for video to screens) |

The first time it is needed, the switch downloads that pinned MediaMTX
release, checks it against a fixed SHA-256 checksum, and extracts it with the
system's own `tar` into the data folder's `video-relay` directory. None of it
is backed up; it is runtime data, rebuilt the same way on a fresh machine:

| In `video-relay` | What it is |
|---|---|
| `downloads/` | The verified archive |
| `v1.21.1/` | The extracted binary, in a folder named for the version. Extracted beside it and renamed into place, so it is whole or absent; one without a runnable binary is removed and extracted again |
| `mediamtx.yml` | The relay's config, written fresh at every start and before every restart. Readable by this server's user only (0600): it holds every push feed's publish password and the password for the relay's own API |
| `relay.pid` | The running relay's process id, so the next start can find a relay left behind by a server that was killed |

Once extracted it is reused on every later start, with no re-download and no
re-check. When the pinned version is in place, the version folders and
archives of earlier releases are removed from `video-relay` — every folder
named like a version other than the pinned one, and every `.tar.gz` or `.zip`
in `downloads` that is not one of the pinned release's assets. Nothing else
there is touched, and a removal that fails is logged and does not stop the
relay. A machine with no internet access can skip the download entirely:
place the exact archive the failing status line names in
`video-relay/downloads` in the data folder by hand, and it is checked against
the same checksum before it is ever run — a wrong or corrupted file is
refused, not extracted.

| Install | Data folder |
|---|---|
| Linux (one-line installer) | `/var/lib/stage-utility` |
| macOS (one-line installer) | `/usr/local/var/stage-utility` |
| Windows | `%ProgramData%\stage-utility` |
| Homebrew | `$(brew --prefix)/var/stage-utility` |
| Checkout, or no installer | `~/.stage-utility` |

The status line, like everything else a browser on the network can read,
names folders relative to the data folder and a busy port's holder by
program name only. The server log has the full path and the holder's
process id.

### ffmpeg

The Video relay's audio conversion runs the operating system's own ffmpeg as a
separate process. The server never downloads or bundles it, so system updates
patch it. Video itself works without it. The server finds ffmpeg, checks it, and
shows the result under **Advanced, Video relay, ffmpeg**.

| Platform | Install |
|---|---|
| Linux | `sudo apt install ffmpeg` (or your distribution's package) |
| macOS | `brew install ffmpeg`. The Homebrew formula installs it with Stage Utility |
| Windows | `winget install --id Gyan.FFmpeg -e` |

**Where it looks,** in this order: the path set in Advanced; every absolute
directory on `PATH` (a relative or empty entry is skipped); then
`/opt/homebrew/bin` and `/usr/local/bin` on macOS and Linux, because a launchd
service starts with no Homebrew on its `PATH`. When a path is set, only that path
is tried, and one that does not run is reported rather than replaced by another
ffmpeg.

**What it will run.** The path is a setting, so the server only runs an ffmpeg
that passes all of these, whether it came from Advanced, `PATH` or a Homebrew
directory:

- its file name is exactly `ffmpeg` (`ffmpeg.exe` on Windows, in any case);
- the file it resolves to after following symlinks is named the same, so a link
  called `ffmpeg` that points at another program is refused while Homebrew's link
  into its Cellar is not (the log line names the target);
- on macOS and Linux, that file is not writable by group or other users and its
  folder is not writable by other users, which rules out `/tmp` and `/var/tmp`;
- on Windows, the file is on a local drive: a path set in Advanced, and the file
  it resolves to, must not be a network share or `\\?\` device path.

What this does not check:

- On macOS and Linux only the file and its immediate folder are looked at, not
  the folders above it. A folder writable by its group is allowed, because
  Intel Homebrew's `/usr/local/bin` is one.
- On Windows the file's folder is not checked for who can write to it. Keep
  ffmpeg in Program Files or a folder only administrators can write.
- A mapped network drive (`Z:` on a share) looks like a local drive and is not
  detected.

A refused one is named in the status line and the log. When it was found on
`PATH` or in a Homebrew directory, the search carries on to the next candidate.

The path is specific to this machine. It is kept in `video-ffmpeg.json`, which is
never in a backup or a feeds export and is ignored by an import.

**What it must be able to do:** decode AAC, encode Opus (`libopus`), read HTTP
and write RTSP. That is checked once, by running `ffmpeg -version`, `-decoders`,
`-encoders`, `-protocols` and `-muxers` (each given 10 seconds). The answer, good
or bad, is remembered until the path is saved again, so a newly installed ffmpeg
is picked up with **Save and check again** under Advanced, not a restart. Each
save runs those five commands, so saves are taken one at a time, simultaneous
ones share one check, and an unchanged path saved again within 10 seconds reuses
the last answer.

**What is shown.** The status line, like the rest of what a browser on the
network can read, names no folder:

- A usable ffmpeg reads `ffmpeg <version>, found automatically` (on `PATH`),
  `found in a Homebrew folder`, or `at the path set above`.
- Otherwise it says what is missing or refused, in words that name no folder
  (`ffmpeg is not installed on this server`, `ffmpeg was found but it cannot
  encode Opus (libopus)`, `the ffmpeg found was refused: it is in a folder anyone
  can write to`), and gives this platform's install command.

`GET /api/video/ffmpeg` answers the same. The server log has the full paths,
including where a symlink resolves to. The file the checks ran against is
internal: code that runs ffmpeg starts that file, never the link.

Once running, the relay is a child process of this server. If it exits for
any reason it is restarted automatically, backing off from 1 second up to 60
between attempts, and it never gives up.

A relay can outlive a server that was killed outright (a crash, `kill -9`, a
power cut) and keep holding its ports. The next start finds it by the
`relay.pid` it left in `video-relay` and stops it before checking the ports;
one that will not stop is reported as the reason the relay cannot start.
Windows has no `ps` to confirm what that pid is, so there a leftover relay is
not stopped: end `mediamtx.exe` in Task Manager.

If it cannot start — a busy port, a failed download, a config write that
failed, an unsupported platform — the line says why, and names where to
place a downloaded archive by hand if the download itself is what failed.
Every reason but an unsupported platform also says when it retries; an
unsupported platform never will, so the line never invites waiting for one.
The integration's test, `POST /api/integrations/video/test`, answers from
the relay itself: `MediaMTX v1.21.1` while it is running, otherwise the same
reason the status line gives (starting, downloading, why it is failing, or
that it is not running). The Video feeds dialog under Integrations has no
Test button of its own, having no settings to test.

The relay's ports live on their own card in **Advanced**, reachable from
this line's "Change ports in Advanced" while running, or failing on a busy
port specifically — the one failure that page can actually fix — saving
them restarts the relay if it is running, unless the seven values did not
actually change.

## Ports and the firewall

The relay listens on seven ports, all editable on that same card in
**Advanced**. A running relay restarts on changed ports and drops every publisher, so
**Save** asks first, naming how many live feeds drop and that they reconnect. It does
not ask when no feed is live or nothing changed:

| Port | Default | Protocol | Reaches | Carries |
|---|---|---|---|---|
| RTMP | 1935 | TCP | The LAN | A push feed set to RTMP |
| SRT | 8890 | UDP | The LAN | A push feed set to SRT |
| Video to screens | 8189 | UDP | The LAN | WebRTC media for every relay feed a screen plays, however it was ingested |
| WebRTC signalling | 8889 | TCP | 127.0.0.1 only | Proxied by Stage Utility's own server; never reached directly |
| HLS | 8888 | TCP | 127.0.0.1 only | Proxied by Stage Utility's own server; never reached directly |
| Relay API | 9997 | TCP | 127.0.0.1 only | Only this server ever calls it, with a password made fresh at every relay start; nothing else on the machine can read or change the relay's paths, a pull feed's address among them |
| RTSP (audio conversion) | 8554 | TCP | 127.0.0.1 only | This server's own ffmpeg, reading a feed and publishing its `-listen` path (see [Listening to a feed's audio](#listening-to-a-feeds-audio)). Bound only while ffmpeg is usable, and TCP only, so the relay opens no UDP ports for it. If something else holds the port when the relay starts, the relay starts without RTSP: video is unaffected, audio conversion is off for that run, and every feed that needs it says "the RTSP port 8554 is in use by …: change it in Advanced" (logged once). Saving the ports restarts the relay and tries again |

If the server sits behind a firewall, or the gear it talks to is on another
VLAN, two directions matter — the loopback-only four never need a rule,
since nothing outside this machine ever reaches them:

- **UDP 8189 must reach the server from the screens' network.** Every screen
  playing a relay feed over WebRTC opens a direct UDP connection here for the
  video itself — the one leg that cannot go through Stage Utility's own HTTP
  server. Block it and a feed sits on Connecting until the player gives up
  and falls back to HLS.
- **UDP 8890 and TCP 1935 must reach the server from the encoders' network.**
  A push feed's device connects to these directly to send SRT or RTMP.

## What a feed is

A server keeps at most 200 feeds: every feed rides each video state push and the
relay's config, so an add or an import that would pass 200 is refused with the
reason, and nothing changes. A pull or external address is at most 2,048 characters. Spaces around an address, a pull feed's username or an embed reference are removed when it is saved.

A feed is a name (up to 60 characters) and a source, `{id, name, source}`, and for a pull or push feed two audio settings (see [Listening to a feed's audio](#listening-to-a-feeds-audio)). The `id` is a slug of the
name it was given when created and never changes, even across a rename — so
renaming a feed on the Video feeds page does not break any layout or Home card
already pointed at it.

## Listening to a feed's audio

A browser listening live gets sound over WebRTC, which carries Opus and G.711
but not AAC, the audio the Magewell Ultra Encodes send. The relay forwards a
feed's picture over WebRTC without that sound. A feed that needs it gets a
second relay path, `<feed id>-listen`, holding the same video and Opus audio.

**Audio conversion** is a setting of a pull or push feed, in its editor:

| Setting | What the feed does |
|---|---|
| Auto (default) | Converts only AAC. Opus, G.711, G.722 and LPCM are listened to as they are, on the feed's own path. Any other codec (MP3, AC-3) is reported unavailable; Auto does not convert it |
| Off | Never runs ffmpeg for the feed. AAC then cannot be heard live |
| Always | Converts whatever the audio is |

**Audio source address** is optional: an `http` or `https` address that already
carries the feed's audio as Opus, for an encoder that sends only G.711 or AAC on
the output the relay pulls but Opus on another (a URayTech sends G.711 8 kHz mono
over RTSP and H.264 plus Opus 48 kHz stereo at `http://<encoder>/0.ts`). While
someone listens, ffmpeg reads that address and republishes it to `-listen` with
`-c copy`: no re-encoding, so negligible CPU, and picture and sound stay in sync
because they come from one stream. It uses the encoder's HTTP output, not a
second RTSP session. The address takes no username or password, and only letters,
digits and the punctuation `- . _ ~ : / ? [ ] @ ! & ( ) * + , ; = %`, because it
becomes an argument of the command the relay runs. Auto and Always use it; Off
ignores it.

The `-listen` suffix is reserved: a feed is never given an id ending in it (a feed
named "Cam Listen" becomes `cam-listen-2`), an import refuses such an id, and a stored
feed that has one is not given to the relay and says so in the log. The address is
checked again when the command is built, so a restored or hand-edited store cannot
make ffmpeg read a file or open a socket, and each input is limited to the protocols
it needs (`-protocol_whitelist`).

Both settings are saved with the feed in `video-feeds.json`, carried by the feeds
export and import (the import review lists a difference in either), and ignored
on an embed, an external feed or a Resi stream.

**How the conversion runs.** MediaMTX defines the `-listen` path with
`runOnDemand`: it starts one ffmpeg when the first reader asks for the path and
stops it 10 seconds after the last leaves, restarting it while readers remain.
Two people listening to one feed share one ffmpeg; no feed has one while nobody
listens. The relay holds the first listener's request for up to 15 seconds while
ffmpeg starts, and the browser waits 20 seconds for it, so a cold start is not
counted as a failed attempt. ffmpeg reads the feed from the relay's own copy over loopback RTSP,
never from the encoder (the Ultra Encodes refuse a second RTSP reader of one stream), copies
the video untouched and encodes the audio to Opus, 128 kb/s stereo, 20 ms frames,
`-application lowdelay`. Its input flags (`-fflags nobuffer`, `-flags low_delay`,
`-probesize 65536`, `-analyzeduration 500000`) skip reading seconds of media to
learn codecs the stream already describes: on a local relay that took the first
packet from about 3 s to about 1 s. The command runs without a shell: MediaMTX
splits it with shell quoting and expands `$NAME` in each word, so every word is
single-quoted and one holding a quote or `$` is refused, never escaped. A feed
whose `-listen` path cannot be written says why instead.

**Listening on the page.** The Video feeds page's preview and a Home Video card
have a speaker button at the bottom right of the picture (see
[Video](../reference/widgets.md#video) for its states). It is off each time a
page loads. A tap opens one WebRTC session that asks for audio as well as video,
on the path the feed's status names: its own for `direct`, `<id>-listen` for
`converted` and `pass-through`. The picture then comes from that same session, so
sound and picture stay together; stopping puts the tile back on its picture-only
session. The tap itself unmutes and starts the element, which is what browsers'
autoplay rules want from a gesture. A level meter reads the playing stream through
a Web Audio analyser that is not wired to the speakers, and the volume is kept in
the browser's local storage. One feed plays per page, and a tile that leaves the
screen, a hidden tab or a closed page stops. Wall layouts, kiosks, consoles and
the layout editor's preview never offer it.

Nothing is logged per listener or per tap. The converter's own start, stop and
failure lines (below) are the record. A browser whose listening session keeps
failing writes its own lines on `[video]`, one per failure streak and worded about
the sound (`listening to "<feed>" failed (…); retrying`, then
`listening to "<feed>" failed (…); the picture plays without sound` when it gives
up after three drops in a row, or at once when the relay refuses the path with a 400,
406, 415 or 422), and `listening to "<feed>" works again` on recovery. They never read as the
feed failing. The button shows "Audio stopped, retrying" while it retries and "Audio
could not start: <reason>" once it has given up, and the picture plays on without sound.
A drop is a dropped or refused connection, no picture within 5 seconds of connecting
(a cold converter can take that long), ICE failing before it connected, or the video
element erroring; a session that plays for 10 seconds starts the count over. Listening
keeps its own count and its own log streak, so asking for sound never changes the
picture's retry delay or its log lines.

What the browser itself refuses is on `[video]` too, once per cause for as long as
the page is open (a reminder at most every 15 minutes if it goes on): `the browser
would not play sound for "<feed>" (<its reason>)`, which the button shows as "The
browser would not play sound", and, for the level meter, `this browser has no Web
Audio`, `no audio context for the Listen meter (…)`, `the Listen meter's audio
context would not start (…)`, `… would not close (…)` and `the Listen meter could not
read the sound (…)`. Without a meter the sound and the volume slider still work.

**Measuring.** `scripts/listen-measure.ts` reports what a feed's `-listen` path
costs on a running server. Run it on the server itself, from its install folder,
because the relay's RTSP port listens on loopback only; it needs `ffprobe` beside
`ffmpeg`:

```
npx tsx scripts/listen-measure.ts 127.0.0.1:8554 <feed id> --minutes 30
```

The address is the RTSP port from the Advanced card (8554 unless changed). It reads
`<id>` and `<id>-listen` from the relay, never from the encoder, though opening the
feed's own path makes an on-demand pull feed dial its device. It prints the time to
the first audio packet on `-listen` (cold if nobody had listened in the last 10
seconds, since it includes the converter starting), then one line per `--interval`
seconds (10) and a summary of three figures, each with its min, max and slope in
ms per minute:

- **Added audio delay**, `-listen` against the source: how much later a sound
  arrives on `-listen` than the same sound on `<id>`. The two paths number their
  timestamps from different origins; the copied video appears on both with an
  identical checksum, which gives the shift, and the audio is compared through it.
- **Added video delay**, from the same matched frames, as a cross-check: the tool
  says so when this and the audio's method disagree by more than 10 ms.
- **Audio/video offset inside `-listen`**: positive is the sound arriving later than
  its picture.

Resolution is about 10 to 20 ms. A feed converted from AAC is measurable; a
pass-through feed's `-listen` carries a different encode of the video from the
audio source address, so no frames match and the tool says so instead of guessing.
`--json` prints the whole report, `--warmup` (4 seconds) discards each reader's
first burst, and `--minutes` sets the length (30 by default, long enough to show
drift).

**CPU.** Copying the video is close to free. Encoding one stereo Opus stream is a
few percent of one core on a desktop CPU, more on a Raspberry Pi. It runs per
listened feed, not per listener, and only while someone listens.

**Status.** Each pull or push feed's view carries an `audio` status and the relay
path a listener should read:

| `audio.state` | Meaning | Path to read |
|---|---|---|
| `none` | The source has no audio track | nothing |
| `unknown` | The feed has not been seen yet, so its audio is not known | nothing |
| `direct` | Opus, G.711, G.722 or LPCM: playable as the relay has it | the feed's own path |
| `converted` | AAC, re-encoded to Opus on demand | `<id>-listen` |
| `pass-through` | Read from the audio source address and copied, or re-encoded to Opus when the address does not carry Opus | `<id>-listen` |
| `unavailable` | Cannot be heard; `reason` says why | nothing |

The status names the path. The playback proxy serves a feed's own path, and,
for a `converted` or `pass-through` feed only, `/video/<id>-listen/whep`: WHEP
and nothing else, never HLS or WHIP, and never the `-listen` path of a feed
whose status is anything else.

A pass-through `-listen` path copies the address as it is, so it assumes Opus.
When the relay reports that path carrying another codec (AAC, MP3, anything
WebRTC cannot play), or the copy fails because ffmpeg cannot write that source
to the relay as it is (raw AAC, say, which leaves the path never coming up), the
server remembers it for that address and Audio conversion and re-plans the path
to read the same address and re-encode the audio to Opus; a listener reconnects
onto it. A source that is unreachable or resets the connection is not taken as
that. Changing the address or Audio conversion, or removing the feed, forgets
it. A failure while already encoding does not switch back. If ffmpeg cannot run,
the status is `unavailable` and the reason names the codec, or says copying
failed.

The editor shows it under the audio source address ("Audio unavailable: ffmpeg is
not installed on this server."). The codec is learned from the relay's track
list while the feed is showing and remembered while it is idle; an encoder
changed from AAC to Opus is noticed on the next poll and its `-listen` path is
dropped. A feed not yet seen gets a `-listen` path under Auto and Always, which
costs nothing while idle.

**Needs ffmpeg.** Without a usable ffmpeg (see [ffmpeg](#ffmpeg)) no `-listen`
path is written and a feed that needs one is `unavailable` with ffmpeg's reason.
The relay listens for RTSP only while ffmpeg is usable, decided when it starts;
saving the ffmpeg path in Advanced restarts a running relay when that answer
changes.

**Installers.** `install.sh` (both the one-line installer and `scripts/install.sh`)
installs ffmpeg with `apt-get`, `dnf` or `pacman` when it runs as root and finds
none; `install.ps1` runs `winget install --id Gyan.FFmpeg -e` when `winget`
exists. Both are best effort: a failure is printed and the install carries on.
On RHEL, Rocky and Alma without RPM Fusion there is no ffmpeg package, so
`dnf` fails and the line says so; install ffmpeg another way and save its path in
Advanced if the server does not find it. On Windows the server runs as SYSTEM, whose `PATH` may not include a per-user
install; if Advanced says ffmpeg is not found, save its path there.

## Kinds

| Kind | What it is |
|---|---|
| YouTube or Resi player | The platform's own embed, muted |
| Another WebRTC or HLS address | Something already serving WHEP or HLS, played as given |
| Pull from a device (RTSP, SRT, HLS) | Stage Utility's relay fetches it |
| The device pushes to Stage Utility (SRT, RTMP, WHIP) | The device connects to Stage Utility's relay |
| Resi stream | What an encoder or decoder on your [Resi](resi.md) account is sending or playing |

The pull and push kinds go through Stage Utility's own video relay (MediaMTX,
behind an adapter — see the relay status line at the top of the Video feeds
page). A push feed always has a password; a pull feed's is optional, set
only if the device asks for one. Either way it is never shown back to the
browser once saved, and never carried in the feed list, `video:state`, or
any broadcast — only a push feed's own address and password (below) are
ever returned, and only for that one feed. The pull editor says "A password
is saved" once one is stored, without showing it, and offers Clear.

### YouTube or Resi

Choosing **YouTube or Resi player** adds a **Player** field, then a field that
follows it:

| Player | Paste |
|---|---|
| YouTube, the channel's current live stream | The channel ID, which starts with `UC` — YouTube Studio, Settings, Channel, Advanced settings |
| YouTube, one video or stream | A YouTube watch/`youtu.be` URL, or a bare video id |
| Resi embed | Resi's embed code, or its player address (`https://control.resi.io/webplayer/…`) |

Either way the feed plays in the platform's own player, muted, and only while
the stream is public or unlisted — a private one has no embed to load. YouTube
runs 5 to 15 seconds behind live. This is a lobby feed, not a stage one: there
is no way to reduce that delay from inside Stage Utility. The feed list's pill
for it reads **Live on YouTube** or **Live on Resi**, which names the player the
feed uses. Stage Utility cannot see whether the platform's stream is actually
live.

### External WHEP or HLS address

For something that already serves WebRTC (WHEP) or HLS on its own — a switcher
or another box's relay. An address ending in `.m3u8` plays over HLS, anything
else over WebRTC. Stage Utility plays the address exactly as given and cannot
see whether it is up, so this kind carries no live/offline status and no pill:
it plays, or it retries. A failed attempt retries the same way after a delay
that starts at 1 second and doubles to 30, each wait shortened at random by up
to half so that screens which dropped together do not retry together, and never
gives up; playback that holds for 10 seconds starts the delay over.

The address may not carry a username or password (`https://user:pass@…`):
browsers refuse to play one, so it is refused when the feed is saved.

### Resi stream

Offered while [Resi](resi.md) is connected. The list has every encoder and decoder on
the account, watched or not, each with its site, what it is doing, and its picture and
sound format while it runs. Choosing one fills in the name.

The feed keeps the device and never an address. Each screen asks for the address of
whatever the device is running when it starts to play, and again when that changes, so
next week's event needs no edit. An encoder's feed is the stream it is sending; a
decoder's is the event it is playing, from the live end of it and not from the
decoder's own position.

It plays over HLS straight from `resi.media`, so the Video relay and its switch are not
involved and there is no sound to listen to. **Each screen downloads its own 6 to 7
Mbps** from the internet, and each may count as a viewer in Resi: for one picture on
many screens, use a source on your own network where there is one.

When there is nothing to play the widget says why:

| | |
|---|---|
| Off air | The encoder has stopped, or the decoder is not playing |
| *name* is unavailable | With the reason: Resi lists no stream for its encoder yet, which can take a minute after it starts; its decoder is playing something no one running event matches; its encoder has stopped reporting; or it is not on the account |
| Resi unreachable | A picture that is already playing goes on |
| Resi is off | |
| This screen cannot play HEVC video | The browser has no decoder for the stream. The screen downloads none of it |

An export carries the device's Resi id, so a feed imported on a server signed in to
another Resi account reads as not on the account.

### Pull from a device

For an RTSP, SRT or HLS address on the LAN — a camera or encoder's own output.
**Address**, then **Username and password** if the device needs them. SRT
has no username, only a passphrase: leave Username empty and put the
passphrase in Password. It is 10 to 80 characters of plain ASCII — letters,
digits, spaces and punctuation, as an encoder's own settings page takes. A
username, or a passphrase that breaks either rule, is refused when the feed
is saved; the relay itself refuses one outside that length on every attempt.
That includes the stored password: changing a feed's address to an SRT one,
with the old password left in place, is refused until a passphrase that fits
is entered. An SRT address with a `passphrase=` value in it is refused too,
since the address is stored and shown to every screen and the password is not.
The relay only dials the address while something is actually showing the feed
(a Video widget on screen, or the editor's own preview); nothing else keeps
it connected. Once a password is stored, the field says "A password is
saved. Type to replace it, or clear it." with a **Clear** button that
removes it at once; typing a new one and saving replaces it, and leaving
the field untouched on an edit leaves whatever is already stored, unless the
edit points the feed at another camera. A password is only sent to the
camera it was entered for, so a new host clears it, and so does moving from
`rtsps` or `https` to a scheme that is not encrypted; a new path, port or
protocol on the same camera does not. The editor says so, and `/log` records
`[video] <feed>: cleared the stored password`. An SRT address on another
camera is then not checked against the old password, since it is no longer
kept.

A Magewell Ultra Stream can serve one feed to Stage Utility this way while
its first output keeps streaming to Resi: turn on the Ultra Stream's RTSP
server as its second output.

#### A 720p address

Many encoders send a smaller second stream beside the main one, often called a
substream. Put its address in **720p address**, under **Address**, and small
tiles and screens that cannot keep up play it instead of the full feed. It is
optional; a feed without one plays the same stream everywhere.

It must be on the same device as **Address**: the same scheme and host, with a
different port or path. **Username and password** are used for both, so it may
not carry its own. Under the field the editor says whether the saved address
**Answers**, with its codec and size, or is **Not answering**, in which case
screens play the full feed. Set the encoder's second stream to H.264, 1280 × 720,
with no B-frames.

Which stream a tile plays is the screen's own **Video quality** (in its **Screen
settings** on the Screens page):

| Video quality | What it plays |
|---|---|
| **Auto** (the default) | 720p on a tile drawn 720 pixels tall or less, counted in the display's own pixels, and the full feed on a taller one. A screen that drops more than 5% of a full feed's frames over a minute (of at least 100) moves that feed to 720p until its page reloads. A screen that only stalls does not move: that is its network |
| **Full** | Always the full feed, even on small tiles |
| **720p** | Always 720p, for feeds that have a 720p address |

The editor's preview and Home cards go by size alone. A picture somebody is
listening to is the full feed, which is where the sound comes from.

A tile changing stream keeps the picture it has until the other one is playing.
When the 720p stream does not play on a screen, that screen plays the full feed
and tries 720p again behind it within a minute; if it is only slow, the full feed starts
after 4 seconds and shows until 720p does. The relay fetches each address only
while a screen is playing it, so a feed shown at one size costs one connection
to the encoder, and one shown at both costs two.

### The device pushes to Stage Utility

For a device that connects outward — OBS, a hardware encoder, or an NDI
source through a converter box. Choose **How it connects**: SRT, RTMP, or
WHIP (OBS) — switching it before saving previews that protocol's own address
below, with the same password, so there is no need to save just to see what
each one looks like. Saving the feed mints a random 16-character password, shown once the
feed exists under **Paste this into the device** — the exact address to
paste, with **Copy** (its label reads "Copied" for a moment after) — and
**Password**.

The password is hidden until you press **Show password**: it reads as a row
of dots in its own field and where it sits inside the SRT and RTMP address.
**Copy** and **Copy password** put the real value on the clipboard without
showing it (if the browser refuses the copy, the address is shown and selected
so Ctrl+C or Cmd+C works). Closing the editor or opening another feed hides it
again; nothing about it is saved.

The password is part of the SRT and RTMP addresses already (a device pushing
without it is refused); for WHIP it is OBS's Bearer Token, entered separately
under Settings, Stream, Service WHIP. **New password** replaces it and drops
whatever is currently connected, so the old password stops working
immediately rather than at the device's next reconnect. If the relay cannot
be reached to apply it, or cannot drop the current connection, the editor
says so rather than claiming it worked.

A Panasonic AW-UE160 pushes SRT or RTMP itself, straight to the addresses
above; the older AW-UE150 pushes RTMP only. ProPresenter and ProVideoPlayer
output only NDI, which has no SRT, RTMP or WHIP of its own — a small
converter box on the network (a Kiloview N60, or a Magewell Ultra Encode)
turns an NDI source into one, and its output sets up as an ordinary push feed
the same way.

A B-frame is a picture the encoder built by referencing both an earlier AND a
later frame, which needs frames held back and sent out of order — cheaper to
encode, but not something any browser's WebRTC decoder accepts for H.264. If
the source sends them, WebRTC cannot carry the picture and Stage Utility
falls back to HLS for that feed — a few seconds behind instead of under
one — whether it pulls from a device or a device pushes to it. The editor
says so, and so does the feed's own row on this page. For a feed set to WHIP
this names OBS specifically, with its own fix (Settings, Output, Streaming:
Profile baseline, or Keyframe interval 1 s with B-frames 0); a pulled camera
or an SRT/RTMP push feed is not necessarily OBS, so the same message names
"the device" instead.

That fallback needs a screen willing to play HLS. A screen's own **Use HLS**
switch (in its **Screen settings** on the Screens page) can turn it off —
a Pi 4 can freeze decoding HLS, so this keeps a struggling screen on WebRTC
only. With it off, a feed that needs HLS shows **This screen can't play
video** there instead, while it keeps playing normally on every other screen.

## Feed states

A pull or push feed's status pill reflects what the relay currently knows, and
for a pull feed with the Video feeds page open, what its camera answered to a
[check](#checking-pulled-feeds):

| Pill | Meaning |
|---|---|
| Live | Playing over WebRTC, under a second behind |
| Live, delayed | Playing, but only over HLS — a few seconds behind, from B-frames (above) or an unsupported codec |
| Ready | A pull feed whose camera answered a check and described its stream, with nothing pulling it right now. Its line reads "Camera answers · H.264 1920 × 1080 · checked 4 s ago", leaving out what the camera did not say. See [Checking pulled feeds](#checking-pulled-feeds) |
| Not answering | A pull feed whose camera failed the check, with the reason in red under it: no answer within 5 seconds, a refused connection, a missing path or a refused login. Logged once per outage |
| Checking | A pull feed whose first check since the page opened has not come back yet |
| Standby | Nothing to report yet: video is off, the relay is still starting, a pull feed that cannot be checked (SRT, which says so on its line), or — before a check has answered — a pull feed nothing is currently watching. A pull feed connects to its source only while a widget or the editor's preview has it open, so the relay cannot tell an idle feed from a down one until something looks. A pull feed that came up and was then closed because nothing watches it any more — a browser tab hidden, a widget scrolled away — is back on Standby, not Offline |
| Waiting for source | A push feed nothing has ever sent to |
| Offline | Was live and is not any more — shows how long ago. Also a pull feed something asked the running relay for that did not come up within its 10-second dial, until 25 seconds after the last request for it (a request to a relay that has since restarted does not count), and any pull or push feed the running relay has no path for (it could not be set up on the relay — see `could not reconcile` under Logging) |

An embed feed shows **Live on YouTube** or **Live on Resi** instead, naming the
platform it plays through; Stage Utility cannot see whether that platform's
own stream is actually live. An external feed shows no pill at all — Stage
Utility cannot see whether its source is live. A Resi stream shows **Live**, **Off air**
or **Unavailable**, from the account itself, and no pill while Resi is off or
unreachable or when the device is not on the account.

## Checking pulled feeds

The relay pulls a camera only while something shows it, so without a check every
pulled feed would read Standby until clicked, and a wrong address would look the
same as a camera that is simply idle. While the Video feeds page is open, the
server asks each pulled camera to describe its stream, without streaming it:

- Once when the page opens and every 15 seconds after, only while a Video feeds
  page is open. The server starts only for a client that names `video:probe`
  (this page); another page, a display connecting, or a client with no channel
  filter at all (curl, Home Assistant) starts nothing. With the page closed,
  nothing is asked. The relay's own **Live** and **Live,
  delayed** win: a feed the relay already has playing is not checked. A feed's
  [720p address](#a-720p-address) is checked the same way, on its own.
- An RTSP or RTSPS address gets a `DESCRIBE`; an HTTP or HTTPS (HLS) address gets
  a GET of its playlist. Neither starts a stream. Each has 5 seconds to answer.
  An RTSPS or HTTPS camera's certificate must be one this machine trusts, as
  the relay requires: a self-signed one reads as not trusted, and nothing,
  login included, is sent to it.
- The feed's **Username** and **Password** are used when the camera asks for a
  login (Basic or Digest). A camera that wants one with none saved says so; one
  that refuses the saved one says that.
- SRT cannot be asked without streaming it, so an SRT feed stays on Standby, and
  its line says it shows **Live** once something plays it.
- With the Video feeds switch off nothing is asked.
- A camera that answers `406 Not Acceptable` is busy answering someone else
  (some encoders take one `DESCRIBE` at a time, so two servers checking the same
  camera, or a check while the relay connects, can collide). It is asked twice
  more a moment apart; if it is still busy, the row keeps what it showed and
  nothing is logged. A feed that has never answered reads **Checking** with
  "The camera is busy answering another request · trying again". A feed the
  relay was asked for in the last 25 seconds is not checked, so the check does
  not collide with the relay's own dial.

The reason under **Not answering** names the camera's host. The answers it can
give are:

- no answer for this path (the camera connected and said nothing, which is how
  many encoders answer a path they do not have);
- a refused connection on a port, or not reachable;
- no stream at this path;
- a login wanted, or refused;
- "The camera asks for a login method this check can't use": Digest with
  another algorithm than MD5 (SHA-256, MD5-sess) or only `auth-int`, with no
  Basic offered as well;
- "answered, but not with RTSP" or "not with a playlist": something else is
  listening at that address;
- "answered with more than a camera should": a reply past 64 KB, read no
  further;
- "The address could not be checked": the address does not parse;
- the camera's own status for anything else. A redirect (3xx) is shown that
  way, as the camera's own status, and is not followed.

"checked 4 s ago" is the server's own age of the answer plus how long the page
has held it, so a display whose clock is wrong still reads right.

## The Video feeds page

One card: the list of feeds on the left, the selected feed's editor on the
right. Each row shows the feed's name, its status pill, a source line (the
kind, then the address or embed reference) and a line on how it plays. **Add
feed** sits under the last row. Pressing it adds a highlighted draft row at
the end of the list, marked "Not saved", that follows the name and address as
they are typed; it goes away on **Cancel** or when another feed is selected,
and **Save** replaces it with the real feed.

![The Video feeds page: pulled cameras, pushed encoders and the feed editor](../images/video-feeds.png)

The editor shows the feed's live picture, its **Name** and **Source**, and the
fields for that source (for a pulled or pushed feed, **Audio conversion** and
**Audio source address** too, with the feed's audio status under them), each with its label above it. A new feed's **Name**
and **Address** start empty, with "New feed" and "rtsp://" as placeholders;
saving without a name is refused. Under **Save**,
**Cancel** and **Delete feed** it says which layouts use the feed. Delete asks
before it removes anything, naming those layouts again; the widgets in them
then show their offline state.

The header also holds **Export** and **Import**, covered under
[Moving feeds between servers](#moving-feeds-between-servers).

## Moving feeds between servers

**Export** and **Import** in the page's header move feeds to or from another
Stage Utility, in either direction, without the rest of a configuration. Each
opens in place of the editor; selecting a feed or **Add feed** brings the
editor back.

**What the file carries.** `stage-utility-video-feeds-<date>.json` holds the
feeds you tick: each one's id, name and source. Feeds keep their ids, so a view
moved with them (see [Moving a view](../moving-a-view.md)) finds its Video
widgets' feeds on the other server. Two things are opt-in:

- **Relay ports**: the seven ports, as saved.
- **Passwords**: a pull feed's camera password and a push feed's publish
  password. The file holds them in plain text, and anyone with it can publish
  to those feeds and log in to those cameras; the panel says so when the box is
  ticked. Keep the file off shared drives.

The full config snapshot (**Settings → Advanced → Data**) carries the
feeds and the ports too, but never any password.

**What an import does.** Choosing a file shows every feed in it against what is
on this server, each tagged:

- **New**: not here; it is added under the file's id.
- **Same as here**: nothing to do.
- **Differs**: the changed fields are listed (`address old → new`), with a
  choice per feed: **Use the file's** (the default) or **Keep this server's**.
  A feed the file gives a password always differs and reads "password set in
  the file · importing replaces this server's": the password is never shown,
  and never compared with the one stored here.
- **Can't import**: this build cannot take the feed (a source kind it does not
  offer, an address with a user name and password before the host, an SRT address on the same camera
  whose kept password is not a valid passphrase); the reason is shown and the
  feed is skipped.

An import never removes a feed: the ones the file does not have are named and
left alone. A file of more than 200 feeds is refused, and so is an import whose
new feeds would take this server past 200; replacing feeds already here is not
limited. It never touches the **Video feeds** on/off switch, and it works
with the switch off. A file that carries ports shows a **Use the file's relay
ports** box, off by default; ticking it saves them, which restarts a running
relay. A file with no passwords leaves this server's passwords alone on a feed
it replaces, unless the feed's kind changes or its address is on another
camera (or no longer encrypted); the result names each feed whose password was
cleared that way. A new push feed from a file
without a password gets a new publish password made here, and the result names
it: its device needs the new password pasted in. A new feed whose id still holds
a password from an earlier feed (one removed, or a feed list lost while the
passwords stayed) never takes that password: it is cleared, and the result says
"N imported feeds need a password entered again" and names them.

The review is what gets applied: if a feed is edited, added, deleted or given
a new password on this server between the review and **Import**, that feed is
skipped with
"Changed on this server since the review. Review the file again." and the
rest still land.

A file that is not a video feeds export, is the wrong version, lists a feed id
twice or carries an id this server cannot use is refused whole, with the
reason.

A file of screens and views can carry the feeds they play too, never with a password, and
its import adds only feeds that are not here: see
[Moving a view](../moving-a-view.md#the-video-feeds-they-use). It goes through this same
import, so it writes a `[video-import]` line as well.

## The Video widget

Place a Video widget on a layout or a Home card and point it at a feed with
**Feed**. It is always muted, with no controls, and opens a connection only
while it is actually on screen and the browser tab is visible — scrolled past
or a hidden tab tears the session down after a few seconds, so it is never
holding a connection nobody is watching.

Settings, states and the "N s behind" badge are covered in the widget
reference: see [Video](../reference/widgets.md#video).

A Raspberry Pi decodes WebRTC in software. Plan on one 720p feed per Pi 4
screen; a Pi 5 or a computer handles 1080p. Give each feed a [720p
address](#a-720p-address) and set the Pi's **Video quality** to **720p**.

### How each browser plays a feed

A relay feed plays over WebRTC wherever the stream allows it, in every
browser. When it needs HLS (B-frames, or WebRTC not reaching this screen),
the player depends on what the browser has:

| Browser | HLS player |
|---|---|
| Chrome, Firefox, Edge on a computer or Android | hls.js, on Media Source Extensions |
| Safari on macOS, Safari on iPadOS | hls.js, on Media Source Extensions |
| Any browser on iPhone, iOS 17.1 or later | hls.js, on Managed Media Source |
| Any browser on iPhone before iOS 17.1 | Safari's own HLS player |

The widget starts the picture itself as soon as the browser can play it,
rather than leaving that to the browser's autoplay, which in Safari waits
until it judges enough is buffered (about 2.5 seconds on the relay's
low-latency HLS).

With hls.js, a picture that falls more than 2 seconds behind where it should sit
jumps back to live. On a slow connection (a VPN, weak Wi-Fi) the jump does not
hold: the picture stalls and is behind again within seconds. The next jump then
waits longer each time, from 10 seconds up to 5 minutes, and in between the
picture plays steadily a few seconds late, as its badge says. Once it has kept up
for 30 seconds, the wait starts over, so separate short freezes each jump back at
once.

Send the encoder's full frame rate, 59.94 or 60, rather than a setting that
halves it to 30 (some encoders call it Auto). On a 60 Hz screen Safari
sometimes shows a 30 fps picture with an uneven cadence, alternating short
and long frames, which reads as judder: in half the sessions measured,
and in the worst more than half its frames were held a refresh too short or
too long. At 59.94 it stayed as close to even as Chrome does at either
rate.

### Measuring playback

Playback timing and cadence are measured in a browser on a running server,
the same way as a stutter reported on a real device:

- **Cadence**: `requestVideoFrameCallback` on the widget's `<video>`, the
  wall-clock interval between presented frames as a histogram. An even
  picture sits at one bucket (16.7 ms at 60 fps, 33.3 ms at 30 fps); judder
  shows as a spread across neighbouring buckets.
- **Decode and freezes**: on WebRTC, the `inbound-rtp` video report from the
  peer connection's `getStats()`: `framesDecoded`, `framesDropped`,
  `freezeCount`, `totalFreezesDuration`, and `jitterBufferDelay` over
  `jitterBufferEmittedCount`. Safari reports zero from
  `getVideoPlaybackQuality()` for a WebRTC picture, so read these instead.
- **Start and stalls**: the `<video>` element's `seeking`, `playing`,
  `waiting` and `ratechange` events, timed from the first.

On an iPhone or iPad, the same readings can be taken from Safari's Web
Inspector console for that device, opened from a Mac's Develop menu.

## Health from the screens

Every Video widget reports its own playback on the same presence heartbeat
that keeps its screen's Connected/Offline dot current — every 10 seconds
while at least one widget on that screen is actually showing a relay or
external feed's picture, faster than the heartbeat's normal 20-second (near a
service) or 60-second cadence otherwise. Each report is that widget
instance's own numbers since its last report: frames decoded (never counting
the dropped ones, over either method), frames dropped and stalls as deltas,
and the frame's current width, height and whether it is playing over WebRTC
or HLS. For a feed with a [720p address](#a-720p-address) it also says which
stream is playing and why. A stall is the picture going into `waiting` on HLS; on WebRTC, where
a `<video>` playing a live stream never fires `waiting` when the stream
starves, it is instead Chrome's own receiver-side freeze counter, falling
back to `waiting` on a browser that does not report one. On WebRTC a stall is
therefore a receiver-side freeze, a gap between frames of roughly 180 ms or
more at 30 fps; on HLS it is the buffer running dry. An embed's platform
player, and a probe merely testing whether WebRTC works, report nothing —
only a widget actually showing a picture does.

A WebRTC report also carries one receive-delay figure, **jitter buffer**
(`jitterBufferMs`): how long the frames of that report's interval waited in
this screen's own receive buffer, on average, in milliseconds — the change in
Chrome's `jitterBufferDelay` over the change in `jitterBufferEmittedCount`. It
is how an operator tells whether a screen that looks behind is holding that
delay in its own browser or is simply being sent a late picture. A healthy
picture waits tens of milliseconds or less.

A WebRTC report sends `null` for the figure when the browser reports neither
counter or no frame left the buffer in the interval, and for a reading past
10 minutes, which the server would refuse and which no live picture holds. An
HLS report carries no such key; its delay is the "N s behind" badge on the
widget.

A widget whose stats take longer than 1.5 seconds to read is left out of that
heartbeat and counts as a failed read (see Logging below). If the widgets
have not all answered within 2 seconds, the heartbeat goes without any
reports rather than wait, so the Connected dot never waits on a stats read.

The server keeps a rolling one-minute window per screen and feed — two
widgets on one screen playing the same feed are one pair — and marks the pair
**struggling** the moment its window crosses either threshold: more than 5%
of decoded frames dropped, or 3 or more stalls. Once struggling, it stays
that way for 60 seconds after the last sample that kept it bad, even through
cleaner reports arriving in between, so one bad spike cannot flap the warning
on and off as the window's own totals dilute it.

Over the same window the server keeps the worst jitter buffer figure the
pair's reports carried, and marks the pair **lagging** when it goes over
1000 ms. That is a separate flag from struggling, so a pair can be one, both
or neither, but it holds the same way: 60 seconds after the last report over
the line, with its own **episode** — the worst figure since it started
lagging, which moves only when it rises by a tenth of a second. Two widgets on
one screen showing the same feed fold to the worse figure, not a sum. HLS is
never lagging.

A lagging flag means that screen's own browser is holding the delay, so look
at that screen first: its network (bursty delivery shows up as a deep jitter
buffer) or its decoding. It does not clear the relay or the encoder. The other
way round, a screen that looks seconds behind while its figure reads well
under a second means the delay is upstream of the browser, at the relay or the
encoder, and nothing on the screen will fix it. That reading holds only for a
WebRTC screen whose reports carried a figure (not null) within the last
minute. An HLS screen, a browser that cannot measure it and a screen that is
not reporting are not measured, and "not lagging" there does not mean
upstream. Each report's figure is an average over its own 10 seconds, so a
brief spike inside one report is smoothed. Like struggling, a lagging flag
holds for its 60 seconds, so a card can still show a lagging feed for up to a
minute after the screen falls back to HLS.

While a pair holds struggling, the server also holds its **episode**: the
worst window since it started struggling, not the live one — the live
window's own totals dilute as an old bad sample ages out from under a sticky
flag that is still holding, so a card built off the live numbers alone could
end up describing a cause (a stall count, say) that has already faded out of
what it is currently showing. A struggling screen's card on the Screens page
reads from the episode instead: **Struggling with \<feed\>.** followed by how
many frames it dropped in that worst minute. Above 720p it adds the feed's
resolution and the fix — a Pi 4 decodes WebRTC in software and cannot keep up
much past that: **The feed is W × H; a Pi 4 plays 1280 × 720 smoothly. Lower
the encoder's output to 720p.** For a feed with a 720p address the fix is
**Set this screen's Video quality to Auto or 720p.** on a screen set to **Full**, and
nothing otherwise, since the screen has already moved. At 3 or more stalls it adds **It stalled N
times; check this screen's network.** — unless stalls alone crossed the
threshold (the dropped fraction never did), in which case the card leads with
**This screen stalled N times in the last minute; check its network.** and
leaves out the dropped-frames and resolution sentences, since those are
decode advice and a stall-only episode says nothing about decode load. The
`[video]` struggling log line below reads from the same episode.

A lagging screen's card reads the lagging episode the same way, in its own
box beside any struggling one: **Holding N.N s of \<feed\> in its own
buffer.** — the episode's worst figure — followed by **The delay is held on
this screen: check its network or decoding.** The `[video]` lagging
line below reads from the same episode.

The Video feeds list's own meta line reads **On N screens** for any feed
currently playing anywhere, struggling or not — every distinct screen a
heartbeat has reported that feed's playback for in the last minute. For a feed
with a 720p address it says which stream instead: **N screens at 720p**, **N screens at
full size**, or both.

A screen's card says the same from its side when any of its feeds has a 720p
address: **Playing 3 of 5 feeds at 720p. Moved \<feed\> there after it dropped too
many frames.** A 720p address that does not play there adds **\<feed\>'s 720p
address is not answering. This screen is playing the full feed.**

Each transition into or out of struggling or lagging is a `[video]` line on
the server's own log; see Logging below.

## Logging

Exporting and importing feeds writes one line each, tagged `[video-export]`
and `[video-import]`: the count of feeds, and whether passwords or relay ports
were included or applied. The import line also names each skipped feed and
why, and says `cleared N passwords whose address changed` when it moved pull
feeds to another camera, and `cleared N passwords left under a new feed's id`
when new feeds landed on ids that still held a password. An import that fails writes `import failed, nothing was changed:` and the
reason, or `import failed and could not restore:` when putting things back
failed too. A password is never in any of them.

The relay itself writes `[video]` lines to [`/log`](../ops/updates-and-logs.md)
from the server:

- `relay started: MediaMTX v1.21.1, RTMP 1935, SRT 8890, video to screens
  UDP 8189`, once for each relay process, once its API has answered — so a
  restart after a crash is announced too, and a process that dies before it
  ever answers is not.
- An exit — `relay exited with code 1: <its last error>` or `relay killed by
  SIGKILL` — and when it restarts; a failing streak's start and its recovery,
  each once, not on every retry. `relay could not rewrite its config` when a
  restart cannot write `mediamtx.yml`, retried the same way.
- `<feed>: the audio source address carries <codec>, not Opus; its audio is
  re-encoded to Opus` once, when a pass-through `-listen` path is seen carrying a
  codec a browser cannot play, and `<feed>: copying the audio source address
  failed, so its audio is re-encoded to Opus` when ffmpeg cannot write the source
  to the relay as it is. If it cannot be converted, the `audio unavailable: ...`
  line names the codec.
- `relay stopped`, and why: video switched off, or no pull or push feed left.
- `<feed>: audio converter started (<why>)` when a feed's ffmpeg starts for its
  first listener (why: the feed's audio is AAC, Audio conversion is Always, or
  audio source address copied as it is, the audio source address does not carry
  Opus so its audio is re-encoded, or it could not be copied as it is so its audio
  is re-encoded), once, not again for a restart after a
  failure; `audio converter stopped (not needed by anyone)` when the last
  listener has gone; `audio converter failed: <reason> — ffmpeg said: <its last
  line>` once per failing session, not on each of the relay's retries every 5
  seconds. Nothing is logged per listener. When two converters run at once their
  output interleaves, so the line quoted may be the other's.
- `<feed>: audio unavailable: <reason>`, once per reason, for a feed that needs
  ffmpeg and cannot have it.
- `relay restarting to turn on audio conversion (ffmpeg is usable now)`, or `off`,
  when saving the ffmpeg path changed whether the relay listens for RTSP.
- Downloading the pinned MediaMTX release, and a checksum that does not
  match — from a fresh download or a hand-placed archive — refused rather
  than run, with where to place the archive by hand.
- ffmpeg, once per check: `ffmpeg <version> at <path>` when it is found and
  capable, `ffmpeg is not installed on this server`, `ffmpeg was not found at
  the path set in Advanced`, or `found at <path> but it cannot <what>`. A check
  runs the first time something asks and again only after the path is saved.
- `removed old relay files (...), freeing N MB` when a release bump leaves
  earlier versions behind and they are cleared, only when something was
  removed; `could not remove old relay file <name>` when one cannot be.
- A busy port, naming the program holding it and its process id.
- `stopped a relay left over from the last run (pid N)`, or that it would
  not stop, which also stops this start; `the relay left over from the last run is
  gone` when a later try succeeds.
- `relay restarting on new ports` when saved ports change under a running relay, and
  `the relay's pre-launch checks are passing again` once a start that was failing
  before launch gets through.
- `relay recovered` once a restarted relay has stayed up long enough to count as healthy,
  and `the relay's own process reported an error: …` for an error the child process
  raised without exiting.
- `could not look for old relay versions to remove: …` when clearing earlier releases
  cannot list the folder; the relay is unaffected.
- `could not save the last-seen time: …` when the time a feed was last seen cannot be
  written, and `saving the last-seen time is working again`.
- The relay's own bookkeeping failing, each once per outage and once more
  when it works again: `could not stop the relay` and `stopping the relay is
  working again`. A relay that would not stop reads as failing with that
  reason, is stopped again on the backoff, and nothing starts until it has
  stopped; a start or stop step that could not run while the relay
  was up (reading the feed list, say) and `the relay's start and stop steps
  are working again`; `could not read`, `write` or `remove relay.pid` and
  `relay.pid can be read`, `written` or `removed again`; `could not tell
  whether a relay left over from the last run (pid …) is still running` when
  `ps` fails (the start goes on, and every start looks again) and `the check
  for a relay left over from the last run is working again`.
- `the relay is not answering`: a running relay whose API has not answered a
  status read for 10 seconds, and `the relay is answering again`.
- `could not reconcile the relay`: its paths or publish users could not be
  set, once the relay's API had answered at least once (never for the first
  moment of a start, before it has opened), and `reconciling the relay is
  working again` on the next success. When the relay rejects only some paths
  the line names them, every other feed still plays, and the named ones read
  offline until a retry sets them up. When it rejects the publish users, the
  paths are still added and removed, the line says `could not update relay
  users`, and every user the relay already held still stands: pull feeds and
  push feeds it already had keep playing (a changed push password takes
  effect only once a retry sets it), and only a push feed or Listen path new
  since reads offline until a retry sets the users.
- `proxy to relay failed for <feed>`: a screen's or OBS's request the relay
  did not answer, once per outage per feed, and `is answering again`.
- `"<feed>" dropped N frames for N decoded on this screen; playing it at 720p until
  the page reloads`, once per move, and `"<feed>" does not play at 720p on this screen
  (<reason>); using the full feed`, once per outage, with `plays at 720p on this
  screen again` when it has held. The relay's own lines about a 720p address name it
  `<feed> at 720p`.
- Each feed going live or delayed, and `went offline` once per outage, only
  for a feed that was showing a picture.
- `<feed>: nothing from <address> within 10 s of the relay asking`: a pull
  feed's device did not answer the relay's dial, once per outage however often
  screens retry, and `the device is answering again` once it has. The usual
  cause is a wrong address or path — some encoders answer a path they do not
  have with silence rather than an error, which looks the same as a device
  that is off.
- `<feed>: <reason> (<address>)`: a pulled camera did not pass a check made
  while the Video feeds page was open — see [Checking pulled feeds](#checking-pulled-feeds).
  It shares the dial line's one-per-outage rule and its recovery, so a camera
  that is down writes one line whether the relay's dial or a check found it
  first, and `the device is answering again` once. The address is logged
  without any username or password, and a query value named like a credential
  (password, token, key, sig, signature, secret and the rest, in any case,
  including `authToken`-style names) is hidden too. A secret in the URL path
  is not hidden, so do not put one there. `could not check the pulled feeds` when a
  round cannot read the feed list.
- B-frames detected on a feed, with which setting to change.
- A push feed's password rotating, and whether it dropped the device that
  was connected; `made a new publish password (none was stored)` for a push
  feed that had lost its password, which its device then needs.
- `<feed>: cleared the stored password: its address changed from <old> to
  <new>`, when an edit or an import moves a pull feed to another camera, or
  off an encrypted scheme; `<feed>: cleared a password left behind by an
  earlier feed with the same id` when an added feed lands on the slot of one
  removed before it, and `<feed>: needs a password entered again: a password
  was stored under the same id, and a stored password is never reused for a
  newly imported feed` when an imported one does, said only once the import has
  landed. None of these lines carries the password.
- A screen struggling with a feed — dropped frames and stalls, in the last
  minute — the moment its window crosses the threshold above, and playing it
  smoothly again the moment it clears; each once, not repeated while it stays
  true. `could not record <screen>'s playback report` when a screen's
  numbers cannot be saved, once per outage for each screen, and `recording
  <screen>'s playback reports is working again` once they have saved again
  for two minutes. The heartbeat itself still counts either way.
- A screen lagging on a feed — `is lagging on <feed>: holding N.N s in its
  own buffer.`, then the same sentence the card ends with — the moment the
  jitter buffer figure crosses 1000 ms, and `is no longer lagging on <feed>`
  once the hold clears; each once per episode, not repeated while it stays true
  or as the peak rises. A WebRTC feed that stays under the line logs nothing,
  however many reports it sends.

The relay's own error text can echo a feed's address back, so before any of
it reaches `/log`, the status line or an API error, a username and password
in the address, an SRT `passphrase`, a `pass` or `pwd` query value, and the
password in an SRT `streamid` are all stripped.

Each screen writes its own `[video]` lines from the browser:

- A feed failing on a screen, once per failing streak: its first failure and
  the reason, a reminder at most every 5 minutes while it goes on failing
  (with how many attempts and for how long), and a line when it is playing
  again after holding for 60 seconds, so a picture that keeps dropping and
  coming back is one outage. Individual retries are not logged; the
  browser console shows each one, with its delay, at the Verbose level.
- A picture that froze is one such failure, with the reason `the picture
  froze: no new frame for 5 s` (`15 s` over HLS).
- When a picture never arrived because the browser refused to start it, the
  reason on that line, or on the WebRTC fallback line below, ends with the
  browser's own words.
- A relay feed falling back to HLS on a screen because WebRTC did not carry
  it there, once per outage, and a line when WebRTC is carrying it again.
  Its retries, every 2.5 to 5 minutes, are not logged.
- An HLS picture jumping back to live after falling behind: `"Stage cam" fell
  behind over HLS on screen "Lobby" (page in view); jumped 4.5 s back to live`.
  It names the screen, or the page's path when it is not a screen. If it goes on
  happening, a summary at most every 15 minutes says how many jumps, how many
  seconds were skipped and over how long, and one more line says so once the
  picture has kept up for a minute. A page that closes in the middle leaves what
  was already said.
- A feed that needs HLS refused by a screen's own **Use HLS** switch (Screen
  settings), once per outage, and a line once it can play again — the screen
  allows HLS again, or the feed stops needing it. Nothing repeats while the
  switch stays off.
- A playing widget's own stats failing to read (for the health report
  above), or taking longer than 1.5 seconds, once per outage, and a line once
  they read again.
- A Resi stream feed that could not get its address, once until the device is on another
  stream: `"Hall feed" has no address to play yet (…); asking again`.
- A Video widget crashing, with the error. The rest of the layout keeps
  drawing.

## Screens previews

A layout's preview on the Screens page never opens a live connection to a
feed: a Video widget there shows **Video paused in preview** with a **Play**
button, so browsing layouts does not quietly connect to every feed on the
list. Press Play to watch it inside the preview. Leaving the Screens page stops
it: the page is kept for ten minutes while you are away (see
[Previews](../features/operator-app.md#previews)), but its previews are told they
are hidden, and a playing one lets go of its feed until you come back.
