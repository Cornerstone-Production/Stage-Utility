# Ross Ultritouch

A Stage Utility console on a Ross Ultritouch panel, through DashBoard's Browser
component. Nothing on the panel is Stage Utility's own; the panel shows a web
page, and the page is a console sized to the panel's pixels.

## The panels

| Model | Display |
|---|---|
| Ultritouch-2 | 1366 x 203 |
| Ultritouch-2-HR | 1920 x 285 |
| Ultritouch-4 | 1366 x 485 |

From the Ultritouch User Guide (2201DR-304). PanelBuilder's own Ultritouch-2
template is 1304 wide, so the frame may take some width; the layout is
letterboxed, so a few pixels of background at the sides is the worst case.

## In Stage Utility

1. **Screens → New view → Custom Layout**, pick *A control surface you operate*,
   and start from the strip for your panel. The canvas is set to the panel's
   pixels with Letterbox fit locked: the layout keeps its shape and scales
   evenly wherever it is previewed, and never reflows.
2. **Edit** the console. Each starter button is a [Button](../reference/widgets.md#control) set to Fire
   a command, with no command yet; pick one in the inspector — **Built in** lists the commands the
   app ships, so *OBS recording* needs no rule written first, and **Your commands**
   lists the ones from the rules page. Add, remove and resize as you like.
3. **Screens → Add a screen** for the panel: give it a friendly link, say
   `ultritouch`, so its address is `http://<server>/ultritouch`, then choose **a
   view you already have** and pick the console. The screen is a control surface
   because its view is one. Then open its **Screen settings** and turn **Top bar**
   off.

## In DashBoard

1. Open an existing `.grid` for the panel, or **File → New**, and turn on
   **Edit Mode**.
2. Choose the **Browser** tool and drag it across the whole canvas, edge to edge.
3. In its properties set **URL** to the screen's address, including `http://`
   and ending in `?transport=poll` — `http://<server>/ultritouch?transport=poll`
   — and **Type** to **CHROMIUM**. The query string is required on a panel; see
   [The panel's browser](#the-panels-browser) below.
4. Leave Edit Mode. The console shows in DashBoard on your computer at the
   panel's shape; that is what the panel will draw.
5. **File → Save As**, then on the Ultritouch's device page **Manage
   CustomPanels → Upload to Folder**, and open it from **Manage Open Views**.
   Re-uploading a file under the same name does not replace the copy the panel
   already has open; closing and reopening the view served the old one, and only
   a reboot loaded the new file. Upload a revision under a new name, or reboot.
   The panel file only needs to change once: the console itself lives in Stage
   Utility and updates on the panel as you edit it.

## The panel's browser

The panel never runs Chromium, whatever the Browser tool's **Type** says. Its
Linux predates glibc 2.25, which Ross's embedded Chromium requires, so DashBoard
logs

```
The Chromium browser could not be initialized
```

and falls back to its own built-in browser. The page still renders — but that
browser buffers a long-lived HTTP response and releases it in batches up to a
minute later, which is exactly what the `/api/events` stream is. The panel then
shows a minute-old service.

So a panel URL carries `?transport=poll`, which makes the page collect updates
with a small request every two seconds instead. See
[Polling transport](../display-urls.md#polling-transport). Setting **Type** to
CHROMIUM is still worth doing — a panel with a newer OS uses it — but do not
rely on it.

To read the panel's own log, open `http://<panel-ip>/cgi-bin/syslog` in a
browser. The Chromium line appears there at every panel start.

## If the panel shows nothing

- A white frame with no text at all is usually the panel failing to reach the
  address, not the page failing to run. On the Ultritouch's own **Network
  Settings**, DHCP off leaves both DNS fields at `0.0.0.0`, so a hostname never
  resolves and the browser draws blank. Fill in a DNS server, or use the
  server's IP address in the URL. `http://<server>/api/health` is a plain line
  of text and tells reachability apart from a page problem.
- The Browser **Type**: if CHROMIUM shows blank on the panel but not on your
  computer, the panel's DashBoard lacks it; try DEFAULT.
- A page that renders but lags, by up to a minute, is the fallback browser
  buffering the event stream. Add `?transport=poll` to the URL —
  [The panel's browser](#the-panels-browser). The server's
  [`/log`](../ops/updates-and-logs.md) confirms it took:
  the `[events]` count line names one more poll client, as in
  `[events] 2 streams, 1 poll client (was 2 streams, 0 poll clients)`.
- A clock or countdown reading wrong is not the panel's own clock showing
  through: the page renders the server's time, not the panel's. The panel has no
  NTP and its clock drifts freely, which is expected and does not reach the
  screen. `/log` says so once per page load when the gap is more than a second —
  `[clock] this browser's clock is 7h 2m fast — showing server time instead`,
  then the reading, transport and browser behind it.
  A panel that shows its own time for a few seconds after a reload and then
  corrects itself is one that is NOT on `?transport=poll`: the stream has no
  round trip to measure, so the page waits for a second Planning Center frame
  before it trusts one. Add the query string —
  [The panel's browser](#the-panels-browser).
- The URL needs its scheme: `http://`, not `http:`.
- The screen must show a console, which is what makes it a control surface. A
  wall layout on a screen draws buttons that do nothing.
- **Top bar** left on leaves the brand, plan and QR bar taking a quarter of a
  203-pixel strip.
