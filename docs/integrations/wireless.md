# Wireless Gear integration

Monitors wireless mic / IEM receivers and battery chargers (Shure, Sennheiser)
and surfaces RF, battery, frequency and audio level on stage displays.

## How it works

Unlike the single-host integrations, Wireless Gear is a list of connections you
manage yourself, each with its own switch. The integration has no switch of its
own: it is on while any one connection is. Each connection picks a provider
(driver) and carries its own host / port / channel-count config:

- `WirelessManager` owns the connection list (persisted via `wirelessStore`) and a
  global metering interval (default 1000 ms) applied to every device.
- `DeviceManager` reconciles one live provider instance per enabled connection,
  namespaces each provider's channels as `${connectionId}::${channelId}`, and feeds
  their status into `StageController`.
- Each provider talks its own protocol on its own port. Providers named "None"
  (and any not-yet-shipped driver) are placeholders that connect to nothing and
  report "driver arrives in a future update".

| Provider | Talks | Port |
|---|---|---|
| Shure ULX-D | ASCII over TCP | 2202 |
| Shure Axient Digital | ASCII over TCP | 2202 |
| Shure PSM (In-Ear) | ASCII over TCP | 2202 |
| Shure SBC Charger | ASCII over TCP | 2202 |
| Sennheiser ewG4 (SSC) | SSC, JSON over UDP | 45 |
| Sennheiser EW-DX | SSC, JSON over UDP | 45 |
| Sennheiser Spectera | SSCv2 over HTTPS | 443 |

Most ask for a host, a port and a channel count, prefilled with the values above.
**EW-DX** asks for a **model** instead of a channel count — *EM4* (4 channels),
*EM2* (2 channels) or *CHG 70N* (2 charging bays) — which is what decides how its
telemetry is read. **Spectera** needs an **API password**: set one on the base
station in its WebUI or LinkDesk first, because its API stays disabled until one
exists. The username is fixed and not asked for. With no password saved, the
connection remembers the base station's certificate but sends nothing and does
not retry (`[spectera] <address> has no API password; not connecting until one is
set`); saving a password connects it.

A saved change to a running connection's provider, address, password or other
setting reconnects it with the new settings, so its readings drop for a moment;
`/log` records `[device-manager] reconnecting changed connection: <id>`. A rename
does not reconnect, and neither does a blank field saved where none was set.

A driver whose connect fails is stopped at once, so nothing it opened keeps
running, and the connection reads *Connection failed* with the reason. Once a
driver is replaced or stopped, anything it still reports is ignored; the first
such report logs `[device-manager] <id>: ignoring updates from a driver that was
replaced or stopped`.

State broadcasts on the `wireless:connections-changed` SSE channel (connection
list + runtime status). Charger bays are pushed on `wireless:chargers` whenever a
bay's reading changes (see [Network traffic](../ops/network-traffic.md)), and are
also in the shared stage state.

Where a driver needs a password — Spectera's base-station API password — it is
kept in the encrypted `secrets.bin`, not in `wireless-connections.json`, so it is
excluded from config snapshots like every other credential. The API and the SSE
channel report it as `••••` when set and `""` when not; the panel shows a stored
one as bullets in an empty field, as a placeholder. Saving the mask back (or
leaving the field alone) leaves it unchanged, and saving an empty value
(Backspace or Delete in the field, then leave it) clears it, which `/log` records
as `[wireless] cleared the stored password on <connection>`. A value that is not
a string is ignored, with a line saying so. A value holding the bullets with other
text is refused with `400`, changing nothing, and `/log` records `[wireless]
refused a save on <connection>`. It is only sent to the
address it was entered for: changing the connection's host, port or provider
clears it unless the same change types it again, the panel says so, and `/log`
records `[wireless] cleared the stored password on <connection>: its address
changed from ... to ...`.

## Setup

**On the gear:** give each receiver / charger a static IP and enable its network
control / telemetry (Shure networked gear uses TCP 2202).

![The Wireless Gear dialog with two connected receivers](../images/integrations-wireless.png)

**In Stage:** Settings → Integrations → **Wireless Gear** → **Add connection** → pick the provider, name it, and enter Device IP,
TCP Port, and Number of Channels (Number of Bays for an SBC charger: two per
SBC220, up to four linked behind one IP) → enable it → **Test connection**.

**Test connection** asks the running connection, never opening a second one to
the device. A connection in error retries at once rather than when its back-off
ends, so a fault just fixed reads as fixed. The test waits up to 12 s for a
connect in progress, then fails with the card's reason if it is still in error. A connected Shure is sent a
read-only `GET` on its open socket and passes only if the device answers; the
Sennheiser drivers pass on their connected state, which their own silence checks
keep current (8 s for an EW-DX or EW G4, about 20 s for a Spectera). A connection that is off is not dialled:
the test says to turn it on. A failed test logs `[wireless] test of <connection>
failed: <reason>`.

The global
meter rate is set once and applies to all wireless gear; it defaults to 1000 ms, runs
from 100 ms to 60 000 ms (one minute; the field holds to that range and the server refuses a number outside it), and changing it reconnects every connection. A
rate saved past a minute before that ceiling existed is left in the settings and run at
one minute, with a `[wireless]` line on `/log` at start-up, until it is set again.
A Sennheiser EW-DX receiver is the exception to what the rate means: its telemetry is
a 15-second subscription renewed on a timer, so it renews every 10 s at any meter rate
of 10 s or more, and at the meter rate below that.

**On a layout:** add object → wireless:
- **Wireless summary** — online count (`online/total`), the lowest battery %, and
  optionally the shortest runtime left across the fleet. Muted packs are counted
  here too (`1 muted`).
- **Wireless channel** — one channel's RF bars, channel quality, battery %,
  runtime remaining, frequency and audio level (each toggleable), plus mute and
  interference, which are not.
- **Charger battery** — a charger bay's battery state.

Charger bays are deliberately absent from the first two. A bay is not a mic: an
empty one would drag "lowest battery" to zero, and a shelf of docked spares would
pad the online count.

**On a mic slot:** a [slot](../slots.md#the-inspector) binds to a mic channel, an
in-ear pack (**In-ear pack**), or a charger bay (**Battery from → Charger bay**), and
the card shows its RF bars and battery. A device with no network can be entered as
**Offline (manual label)**.

### Spectera's certificate

A Spectera base station uses a certificate it made itself, which no certificate
authority vouches for. Stage Utility remembers it on the first connection, and
from then on sends the API password only to a base station presenting it:
anything else is refused during the TLS handshake, before the password goes out.
A connection saved before Stage Utility remembered certificates does the same on
its next connection. `/log` says `[spectera] 192.0.2.40:443 certificate
remembered (SHA-256 4F:2A:91:5C…)`.

The connection's **Certificate** row shows the remembered certificate's SHA-256
fingerprint and the date it was first trusted, and **Show full** gives all 32
bytes. Before the first connection it reads *Not remembered yet*.

Trust follows the base station's key, not the certificate's dates or issuer: a
base station whose certificate has expired, or a server whose clock is wrong,
still connects. A certificate re-issued for the same key is used and remembered
in place of the old one without asking: `certificate re-issued with the same key
(now 1A:C4:60:9E…); still trusted`.

A certificate for a different key turns the badge to **Certificate changed** and
puts a notice on the connection, collapsed or not. Its packs read offline with
their last readings, as for any lost connection, and the connection keeps
retrying, so the remembered base station answering again reconnects it by
itself. `/log` says so once: `presented a different certificate (8B:D3:07:E1…,
remembered 4F:2A:91:5C…); refused before sending the password`. Two causes are
benign: a factory reset, which gives a base station a new certificate, and a
different base station at the same address. Any other device answering there
causes it too, and Stage Utility cannot tell them apart.

**Trust the new certificate…** opens a confirmation showing both fingerprints.
**Trust and reconnect** reads the certificate again and, if it is still the one
shown, remembers it and reconnects (`new certificate trusted by the operator
(8B:D3:07:E1…)`). If the base station presents yet another by then, nothing
changes and the notice shows the newer one. **Cancel** changes nothing.

A remembered certificate that cannot be read from `wireless-connections.json` (a
damaged file) is never replaced by whatever answers: the connection sends
nothing, the row reads *Remembered certificate unreadable*, and the notice offers
**Trust the new certificate…** as above.

Changing the connection's host, port or provider forgets the remembered
certificate along with the password (`[spectera] <connection>: address or
provider changed; remembered certificate forgotten`), and the next connection
remembers the new address's. The certificate is saved with the connection, so a
config snapshot carries it and a restore brings it back, an unreadable one
included (still sending nothing until one is trusted). A restore that keeps the
address but brings a certificate for a different key clears the stored password;
an earlier certificate for the same key does not. An unreadable certificate
counts as a key of its own: restored over a readable one it clears the password,
over an unreadable one it keeps it. A restore that brings none, as a backup taken
before Stage Utility remembered certificates does, keeps the certificate this
server remembers, readable or not, and the password with it.

### What a charger bay reports

| Reading | Shown |
|---|---|
| Battery %, cycles, health, temperature | under their own toggles |
| Time until charged | with **Charging**, while the bay is charging |
| Fault | always — a bay with a failed pack in it |
| Storage mode | always — the charger stops at about 40% |

A bay whose battery has failed still reports the battery as **docked**, so it is
not drawn as empty. It shows the charger's own error code (e.g. `Error 007`) in
place of its figures, because every figure a faulted bay reports is a
not-a-value marker. A faulted bay is logged on the edge, as
`[shure:shure-charger] bay 7 faulted: Error 007 (state ERROR)`, and again when it
clears.

**Storage mode** charges to about 40% and stops. A charger left in it otherwise
looks like a charger that has given up, so the bays say `storage` while it is on.

Bays are named after the charger's own **Device ID** (its `RF: 5-8` style name,
set on the unit) where the connection itself has not been named.

### Battery percentage and time remaining

Percentage answers "how full"; runtime answers "will it last the service", and the
two do not track each other — the same 60% is three hours on one pack and forty
minutes on another. Wireless Workbench leads with runtime for that reason, and the
widgets can too: turn **Battery %** off and **Time remaining** on to make the
runtime the headline figure.

Runtime is reported by the receiver, not computed here, so it only appears where
the gear provides one:

| Provider | Runtime remaining |
|---|---|
| Shure Axient Digital | yes (`TX_BATT_MINS`) |
| Shure ULX-D | yes (`BATT_RUN_TIME`) |
| Sennheiser EW-DX | yes, where the rack reports `battery/lifetime` |
| Shure PSM, Sennheiser ewG4, Spectera, SBC chargers | no — shows a dash |

The reading is colored against a service rather than a percentage: green past 90
minutes, amber past 30, red below — enough for a service, enough for one that has
started, and time to go and swap it.

### Mute, quality and interference

A muted pack still reports five bars and a full battery, so the telemetry alone
cannot tell you anything is wrong. A channel the receiver reports as muted reads
**MUTED** in place of its headline figure — the figures move down a line rather
than disappearing — and the fleet summary counts it. Neither is behind a toggle:
a mute is a fault, not a metric.

Mute is read from the receiver's own fields, and a mute at either end counts. A
channel muted at the transmitter stays muted on screen when the receiver reports
its own mute is off:

| Provider | Mute reported by |
|---|---|
| Shure Axient Digital | `AUDIO_MUTE`, `TX_MUTE_MODE_STATUS` |
| Shure ULX-D | `AUDIO_MUTE`, `TX_MUTE_STATUS` (ULXD6/8) |

A transmitter's mute *button* (`TX_MUTE_BUTTON_STATUS`) and a talk switch
(`TX_TALK_SWITCH`) are deliberately not read as mute: the button can be momentary
or latching, and a push-to-talk rests in the off position all service.

**Channel quality** (`Q0`–`Q5`) shows with RF bars. It is not signal strength —
it accounts for interference, so a pack can sit at five bars with a quality of
two, which is the reading that predicts a dropout.

**RF interference** shows as `RF INT` whenever the receiver reports it
(`INTERFERENCE_STATUS` on Axient, `RF_INT_DET` on ULX-D) and is logged on the
edge: `[shure:shure-axient] ch2 RF interference: INTERFERENCE_STATUS=DETECTED`,
and again when it clears.

## Reconnecting

A receiver that drops is retried with a growing back-off, clamped to the service
window — so gear nobody is looking at is not polled hard all week. Opening the
Wireless Gear panel overrides that: while you are watching, retries stay brisk
regardless of the window, so a pack you are waiting on comes back promptly rather
than on the dormant schedule. A retry already queued on the dormant schedule is
pulled forward the same way when the panel opens, to what it would have waited had
it been queued then, and `/log` says so (`[<driver>] a retry queued for later is now
due in 0s: the wireless panel is open`). Closing the panel never pushes one out.

A device that goes away without closing its connection is noticed rather than
left reading its last figures. Shure links send a heartbeat every minute on top
of TCP keep-alive; Sennheiser SSC receivers are marked offline after 8 s with no
reply. Spectera's telemetry arrives on a receive-only stream, so a stream that
carries nothing for 20 s is followed by one request to the base station: any
answer means it is idle and stays connected, no answer within 10 s marks its
packs offline and starts the retries. How often a quiet Spectera base station
sends on its own has not been measured on hardware, which is why silence alone
never marks it offline.

A Shure link that sends more than 64 KiB with no frame end has its buffer dropped,
logged once as `[shure:<id>] receive buffer passed 65536 characters with no frame end`,
and resumes at the next frame. A Spectera base station that refuses the telemetry
subscription, does not open the stream within 20 s, or overruns the stream buffer is
logged the same way, once per outage.

A failed link is logged once per outage rather than once per retry, tagged by
driver and naming the device's address: a refused Spectera password
(`[spectera] 192.168.1.130:443 refused the API password (HTTP 401) ...`), a
Sennheiser receiver that stops answering for 8 s, a Shure socket error or
timeout. A run of the same failure stays quiet, with a reminder every 15
minutes, and a different failure is logged when it starts. Once the device has
answered steadily for two minutes, `[<driver>] working again after N failed
attempts` closes the run. Raw protocol traffic is logged only with
`SHURE_DEBUG=1`, `SENNHEISER_DEBUG=1` or `SPECTERA_DEBUG=1` set.

A connection with no address saved connects to nothing and retries nothing, and
says so once: `[<driver>] no address is set; not connecting until one is`.

The card's badge says the same failure in a few words (*No API password*, *API
password refused*, *Stream refused*, *Stream didn't open*, *Subscription refused*,
*Subscription failed*, *Can't reach it*, *Can't open socket*, *Stopped answering*,
*No address set*, *Certificate changed*, *Certificate unreadable*), keeps them
between retries, and drops them when the link recovers.
Hovering the badge shows the whole sentence, with where to fix it (*No API
password is set · add it under Wireless Gear*), and a screen reader reads that
sentence. Both are fixed copy, never the raw error text; that is on the `/log`
line.
