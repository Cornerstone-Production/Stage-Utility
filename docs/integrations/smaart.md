# Smaart (SPL) integration

Surfaces live FOH SPL readings from Rational Acoustics Smaart on dashboards and a
custom-layout **SPL meter** object.

## How it works

Stage connects to Smaart's modern JSON-over-WebSocket API (default port 26000,
Smaart 8.3+). Legacy V1 (Smaart 7.2–8.2, a binary C-SDK protocol) is intentionally
not supported.

- `ModernSmaartAdapter` opens one control connection, negotiates the API version
  (SDK V3 covers 8.3–9.0.1, V4 covers 9.5+ — only the `/api/vN/` path differs),
  authenticates if the server requires it, and lists the calibrated inputs.
- `SmaartService` then opens one SPL Metric Stream per input, each pushing readings
  up to 8 fps; it requests ~4 fps and trailing-throttles broadcasts to 4 Hz so an
  8 fps meter never re-renders every display 8×/sec.
- Readings are keyed `deviceName::channelName` with Smaart's own metric names
  (e.g. `SPL Fast`, `SPL A Slow`, `LAeq 10`). The connect/reconnect loop uses
  exponential backoff, capped by the PCO-time-aware service window, and only pushes
  when a display is subscribed.
- A meter stream that does not open within 6 s, or sends no reading for 10 s,
  is treated as dropped: every stream reconnects through the same backoff, and
  the log says `[smaart] a meter stream went silent for 10 s — reconnecting`
  once per outage. The backoff is forgiven only once every meter has sent a
  reading since the reconnect, so a Smaart that answers but leaves a meter
  silent is retried at a growing interval rather than every few seconds.
- A reply on the control connection whose sequence number matches no request
  still waiting (a late answer to one that timed out) is dropped, and the log
  says `[smaart] dropped a reply to no pending request` once per connection.

State broadcasts on the `spl:metrics` SSE channel. The latest snapshot is also read
by the SPL history recorder (independent of whether any display is watching).

## Setup

**In Smaart:** Options → Preferences → API → enable the API (default port 26000);
set a password only if you want authentication.

**In Stage:** Settings → Integrations → **Smaart (SPL)** → enter the **Smaart Host** and **API Port**, optionally the **API Password**, enable it, and **Test connection** (it
reports the app version and how many calibrated inputs it found). The password is
stored encrypted on this machine.

**On a layout:** add object → **Smaart SPL → SPL meter** → pick the meter
(`deviceName::channelName`) and metric key; optional peak-hold shows the highest
value seen for that meter/metric.

**On Home, Recent services:** the widget's attendance trend can draw a second
line — each date's service level, energy-averaged across the plan items.
Right-click the widget — or tap and hold it — and tick **SPL trend line**; **Metric**
chooses the reading. See
[Attendance and history](../features/attendance-and-history.md#recent-services-on-home).

**On Home:** add widget → **Sound level**. It reads whichever meter is loudest;
right-click the tile — or tap and hold it — and use **Meter** to pin one
instead. **Metric** chooses what is read from it: **Automatic**, the default,
prefers the A-weighted reading and otherwise takes the meter's first. The list
shows every metric the meter reports, each with its live value. The caption under the
number names both, as `SPL A Slow · FOH`. With **Loudest meter**, a picked
metric is also what "loudest" is judged on. If Smaart stops reporting the
picked metric the tile reads `—` and names it, rather than showing another.

**In History and ServiceCue:** the SPL history recorder keeps every metric the meter reports. History's [Trends card](../features/attendance-and-history.md#all-services) plots one of them for the whole organisation under **Sound**, and a ServiceCue layout's **Max SPL** column shows each item's loudest reading; see [Layouts](../features/servicecue-and-baptisms.md#layouts).
