# API reference

The HTTP surface. Also what Bitfocus Companion and the automation engine call.

Most endpoints are under `/api`; the exceptions are listed under
[Outside `/api`](#outside-api). Live updates arrive on the SSE stream rather than
by polling. What a state-changing route answers with depends on what it changed:
the plan, view, output and slot routes return the updated `StageState`, while the
rest return the collection they touched (`{targets}`, `{rules}`, `{presets}`) or
an outcome (`{ok, …}`). Creating something answers `201`. A JSON reply of 8 KB
or more is gzipped when the request sends `Accept-Encoding: gzip`, as every
browser does; one that does not ask gets it plain.

Failures answer `{error}` with the status that says whose problem it is: `400`
for a body or query the caller got wrong (a body that is not JSON is a `400` on every route that
requires one, `Invalid JSON body`, and so is JSON that is not an object, `null`, an array or a
string, on every route that reads fields from one, `the body must be a JSON object`; an empty body
reads as `{}`; a request target that is not a URL path, such as `//`, is a `400`,
`bad request path`, on every route), `409` for something the server cannot
do right now (editing a service that is recording), `413` for an over-limit
body, and `502` for a read that only failed because Planning Center could not be
reached — every `/api/pco/*` read, plus `/api/service-types`, `/api/plans`,
`/api/team-positions` and the two `/api/servicecue` reads. With Planning Center not
configured, those reads and the routes that choose a service type, a plan or a Live item
answer `400`: the setup is the operator's to finish, not an outage. A `serviceTypeId` or
`planId` that is not a Planning Center id (digits only) is a `400` naming the
parameter on any of them; Planning Center is not asked. A `503` is a data file
the server cannot read, naming the file: every save to that store, the kiosk
device routes and `/enroll`, the command manifest, states and YAML, rule edits, and
a config export or backup. See
[When a store file cannot be read](../ops/reliability.md#when-a-store-file-cannot-be-read).
A recorded file the server cannot read answers `503` the same way from the data
archive's export, inspect and import, the History workbook, and a read of or
edit to that service, its baptism lane included (its SPL series answers `500`,
which the chart shows as samples unavailable): see
[When a recorded file cannot be read](../ops/reliability.md#when-a-recorded-file-cannot-be-read).
A `500` means this app broke, and only that. A write that fails is one of those on every
route, whether the route lets the error through or answers it itself: a full or read-only disk is
a `500`, never the `400` of a body the caller got wrong, and a route that refuses a body still
answers `400`.

An error reply's `error` is a sentence for the operator and never names a file on
the server: a write that fails answers `500` with "The server could not read or
write its data folder. The log page has the cause.", or says the disk is full, or that it is not allowed to
use the folder. The cause, path included, is in the log: the `[remote-server] handler error`
line, or the `a reply named a file on the server` line when a route answered the failure itself. A message that did carry a path has it shortened, and the whole
of it is logged as `a reply named a file on the server`.

## What is protected, and what is not

The app is a LAN appliance with no user accounts, and **every route below is
reachable unauthenticated** unless it says otherwise. Five things do gate:

| | |
|---|---|
| **Other origins** | No response carries an `Access-Control-*` header, so a page on another origin cannot read an answer, and its preflight gets no permission. Any `POST`/`PUT`/`PATCH`/`DELETE` carrying an `Origin` whose hostname is not the request's `Host` is refused `403`. A request with no `Origin` is allowed, and reads are not gated at the server, except the two that answer a live secret (a push feed's address and the feeds export with passwords), which refuse a cross-origin browser. Ports are ignored so the dev proxy works. DNS rebinding is covered by the host-name check below |
| **Host names** | Every request is checked by the name in its `Host` header before anything else runs. No `Host`, an IP address, `localhost`, a name with no dot, names under `.local`, `.internal`, `.home.arpa` or `.localhost`, this machine's name and the Public address are always answered; any other name only when it is on the list (`/api/security/host-names`; turning refusal on is `POST {enforce: true, names: [...]}` and the list becomes exactly those names, each one already seen or listed, never leaving out, nor later removing while refusal is on, the name the request arrived by: that is `409`). While refusal is off, the default, an unlisted name is answered and recorded; while it is on, it is `403`: a short HTML page for a browser asking for one, otherwise `{error}`. See [SECURITY.md](../../SECURITY.md) |
| **The log** | `/log` and `/api/log` require `?token=…` when `STAGE_UTILITY_LOG_TOKEN` is set, and answer `401` without it. Unset means open. `/api/prodcom/transcript/raw` — the unredacted transcript — uses the same token and the same failure |
| **Device secrets** | `/enroll` authorises a `device` id against the secret that device was issued; an unrecognised device gets a holding screen rather than somebody else's screen. `POST /api/devices/:id/health` takes the same secret in an `x-device-token` header and answers one `401` for an unknown id, an unconfirmed binding and a wrong secret alike |
| **Command calls** | `POST /api/cues/:name` requires `Authorization: Bearer su_…` and answers `401` without one, **unless the request is a same-origin browser write** — a Button on a console — which is logged as `console`. `POST /api/action/invoke`, the command token **writes** (mint, revoke), `import-pairs` and `buttons/refresh` require the same token **unless the request is a same-origin browser write** — an `Origin` naming this server, which a browser sends on every `POST`/`DELETE` and a page on any other origin cannot forge. Under DNS rebinding it is the host-name check above, once refusal is on, that refuses the page. `Sec-Fetch-Site` is not required (browsers send it only to HTTPS or localhost, and this app is plain HTTP on a LAN address), but when present it must say `same-origin`. Reads are open, including the token list and the Home Assistant fragment: a same-origin `GET` sends no `Origin`, and neither carries a secret |

The command token identifies the caller in the activity log and keeps the call route
closed to anything that has not been handed one. **It is not a perimeter.** Anyone
with write access to the app over the LAN can change any setting, including the command
rules and the tokens themselves, as they always could — the rule routes are ungated
like every other settings route. The perimeter is the network: do not expose the app
beyond the LAN or Tailscale, and restrict Companion's own unauthenticated API port
with a switch ACL. See [SECURITY.md](../../SECURITY.md).

Put it behind your own network. Do not expose it to the internet.

A route that takes "any of" a set of fields (a partial update) answers `400` naming a
field present with the wrong type (`"30"` where a number belongs) and saves nothing;
an omitted field keeps its value.

Request bodies are capped and a body over the limit is refused with `413` rather
than being read into memory. The cap depends on what the route carries: 16 KB for
`/api/events/subscribe`, 8 MB for ordinary JSON, 24 MB where the body is an image (`/api/branding`,
`/api/layout-images`), the file's own cap where the body is a raw file (12 MB for a
stage-plot image, 25 MB for a stage-plot PDF), 64 MB for a bundle (`/api/config/import`,
`/api/views/import`), and 128 MB for an archive upload (`/api/archive/inspect`,
`/api/archive/import`).

**Stage & plan**
| Method | Path | Purpose |
|--------|------|---------|
| GET  | `/api/health` | `{ok, app, version, name}` — which server you reached, not just that one answered |
| GET  | `/api/version` | The running code version, uncached. A request from loopback also gets `dataDir` and `pid` — never a LAN caller, since those are a filesystem path and a process id |
| GET  | `/api/state` | Current `StageState`. Its `listRevisions` (`{boot, sidebar, bar}`) counts the saves of the sidebar arrangement and of the context bar (one count for both sets). The answer to a save and the `stage:state-changed` broadcast of it carry the same count, so a client holding its own answer can tell that save's echo from another client's later change. Counted per server run: `boot` is new on every start, and a different `boot` is newer |
| GET  | `/api/service-types` | PCO service types |
| GET  | `/api/team-positions` | Team positions, `{teamId, teamName, positionName}[]`, for the service type selected in the app. `?serviceTypeId=…` answers for that type instead (`400` unless the value is a Planning Center id: 1-20 digits). `?all=1` (or `all=true`) answers for every service type as `{positions, failed}`: each position also carries `serviceTypeId` and `serviceTypeName`, and `failed` names the types that could not be read, which are skipped rather than failing the call. `all=0` and `all=false` mean the default; any other `all` value is `400`. Types are read one at a time and each read is cached |
| GET  | `/api/plans?serviceTypeId=…` | Plans for a service type: the last 30 days, oldest first and each with `past: true`, then every upcoming plan |
| GET  | `/api/plans/upcoming?days=…` | Every allowed service type's plans from the last 7 days to `days` ahead (whole days; default 60, capped at 365, and anything that is not a whole day above zero takes the default), sorted by date, each with `{serviceTypeId, serviceTypeName, planId, title, sortDate, dates, isCurrent}`. Cached for five minutes, or thirty seconds when a service type could not be read (it is left out and logged, and asked for again at the next refresh). `incompleteTypeIds` names the types that could not be read in full, whether the type or only its recent plans, so a reader keeping its own copy does not take their missing plans for deleted ones; it is absent when every type was read. `cacheAgeMs` and the `X-Plans-Cache-Age-Ms` header say how old the list is. Always `200` — when Planning Center cannot be reached the body carries `unavailable` with the reason, and the last good list if there is one, its plans of service types the allowlist no longer covers left out; that answer is held for thirty seconds before Planning Center is asked again. Requests that arrive while a read is in flight share it |
| GET  | `/api/pco/attachments` | Files on the active plan (plan + item level) |
| GET  | `/api/pco/attachment?match=…` | Stream the active plan's file matching a filename substring (proxied + cached). The `200` carries an `ETag` naming the attachment id and its version (`updated_at`, else size), and `If-None-Match` with it is a `304` with no body and no download; `Cache-Control: private, max-age=300`. `404` when none matches, when Planning Center is not configured, or when no plan is selected; `502` when Planning Center will not give the file up; `500` when reading the plan's attachment list throws, or when the cached file is still missing after being looked up a second time (a newer version of the file was written while this one was being read) |
| POST | `/api/service-type` | Set the active service type: `{id}` (`400` without one, or with Planning Center not configured). Answers the state, with `unreadBoards` when a board could not be read ([Slot boards](#slot-boards)) |
| POST | `/api/plan` | Set the active plan: `{id}` (`400` without one, or with Planning Center not configured), any plan `/api/plans` lists for the active service type, past ones included. Answers the state, with `unreadBoards` when a board could not be read ([Slot boards](#slot-boards)) |
| POST | `/api/plan/next` | Jump to the next plan (auto mode). `400` with Planning Center not configured. Answers the state, with `unreadBoards` when a board could not be read ([Slot boards](#slot-boards)) |
| POST | `/api/plan/mode` | `{mode: "auto" \| "manual"}`; anything else is `400`. Answers the state |
| POST | `/api/refresh` | Re-fetch from Planning Center. Answers the state, with `unreadBoards` when a board could not be read ([Slot boards](#slot-boards)). In auto plan mode, while the followed plan is held because its service type cannot be read, a `500` whose error reads `holding the followed plan: <type> could not be read — <reason>` ([Which plan the screens follow](../integrations/planning-center.md#which-plan-the-screens-follow)) |
| POST | `/api/live/next` | PCO Services Live: go to the next item (like PCO's timer). Answers `{ok: true}`; `400` with Planning Center not configured |
| POST | `/api/live/previous` | PCO Services Live: go to the previous item; `400` with Planning Center not configured |
| GET | `/api/pco/live` | Planning Center Live's current item and mode, fetched from Planning Center on each call — the payload the `pco:live` channel pushes. `null` with no credentials or no plan selected |
| POST | `/api/allowed-service-types` | Set the allowlist: `{ids: string[]}`, at most 500 ids of up to 64 characters each (`400` otherwise, an id that is not text included). Answers the state. A restore drops an entry that is not text or past those bounds, on a `[config-snapshot]` line |
| POST | `/api/plan-switcher-mode` | How the Mic slots page's plan switcher steps (`{mode: "within-type" \| "upcoming"}`). Editor-only — it changes nothing the screens follow |
| POST | `/api/slots` | Save the slots of the board a display shows (`{slots, displayId?}`; `400` when `slots` is not a [list of slots](#slot-boards), `404` for a `displayId` that names no display or a display showing no board, and the primary display when it is omitted). An alias onto the [board](#slot-boards). A board it could not read back is named in `unreadBoards` ([Slot boards](#slot-boards)) |
| POST | `/api/show-qr` | Toggle the connect QR on the display |

**Views, displays & layouts**

The name of a view, a screen, a saved layout or a saved group is one line of at
most 80 characters, with no control or text-direction character, on every route
here that takes one (and on `POST /api/devices/claim`); anything else is `400`
naming the field. A blank name on a create takes the default; a rename to blank
is `400`. A name stored before this limit saves back unchanged. A restore fits a
view's or a screen's name to the same rule, on one `[config-snapshot]` line.

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/views` | List views |
| POST | `/api/views` | Create a view (`{name, kind, surface?}`) — `201`, answering the state. A missing `kind` makes a slots view, and a missing `surface` a display; a `kind` this app does not have, or a `surface` other than `"display"` or `"console"`, is `400` naming it. `surface: "console"` is honoured for a custom view or a calendar; any other kind is created as a display |
| PATCH | `/api/views/:id` | Update `name`, `kind`, `ndiSource` (one line of at most 256 characters, or `null`; the source already set saves back as it is), `layout`, `surface`, `slotsLayout` (`{displayWidthIn}` with a positive number, or `null` for the default; anything else, an empty object or a width that is not a positive number included, is `400`: the view keeps `displayWidthIn`, and a `columnWidthIn` beside it is set on the view's board, which every screen showing that board shares), `serviceCueLayoutId` (also read as `scriptViewLayoutId`), `hideChrome` (boolean — hide the operator app's top bar and context bar while this view is open as a console), `showInSidebar` (boolean — `false` keeps a console out of the operator app's sidebar list; it still opens at `/consoles/:id`; absent means listed; a non-boolean is `400`), or `calendarSources` + `calendarTags` (both together, each an array of `{id, name}` strings, else `400`). Converting a bound view with `surface` here is refused, naming the screens; `POST /api/views/:id/surface` is the call that changes the view and its screens together. A console's `kind` may change only to one that can be a control surface (a custom layout or a calendar); another is `400` with the reason. The body is judged as it will be once all of it is applied: `surface: "display"` beside a `kind` takes any kind, and `surface: "console"` beside a `kind` needs one that can be a control surface. Every `kind` and `surface` refusal is decided before the first write, so a refused body writes nothing, a `name` beside it included. A Run an action Button in a saved `layout` is converted as the start-up pass converts it (a Button with a rule of its own, logged `[automation] converted N … on save`); if the rules cannot be saved the layout saves as sent. A stored layout entry that is not a layout object (a hand edit or a restore: `null`, or an object with no `config`) is left out of what the app draws and kept by a `layout` save: at the top level, and in each container the saved layout still has. Pass `layoutRev` (the whole number of the revision the editor opened) with a layout to get `409 {error, code, currentRev}` instead of overwriting somebody else's edit; one that is not a whole number of at least 0 is `400`. A field sent with the wrong shape (`kind` not a kind this app has, `surface` not `"display"` or `"console"`, `ndiSource`, `serviceCueLayoutId` or `scriptViewLayoutId` not text or `null`, `hideChrome` not true or false) is `400` naming it, never ignored; an `ndiSource` over 256 characters or of more than one line is refused, never cut to fit. A write to a view that does not exist, or was deleted, is `404` (logged `[stage-controller] <write> refused: view … not found`); a delete that arrives while a layout, kind, slots-layout or ServiceCue-layout write is in flight waits for it. Every refusal is decided before the first write, so a refused body (a stale `layoutRev`, an unknown `serviceCueLayoutId`, a kind or surface refused as above) writes nothing, a `name` beside it included |
| POST | `/api/views/:id/slots` | Save the slots of the board a slots view shows (`{slots, target?}`). An alias onto the [board](#slot-boards); `404` for a view that is not a slots view or shows no board. A board it could not read back is named in `unreadBoards` ([Slot boards](#slot-boards)) |
| PUT | `/api/views/:id/board` | Point a slots view at a board (`{boardId}`, or `{boardId: null}` for none). `404` for an unknown board, `400` for a view of another kind — a custom layout's slots-grid objects take their `boardId` in the layout |
| POST | `/api/views/resolve-slots` | Resolve a slot set without saving it — what the editor previews with. Body `{ slots, target? }`, where `target` is `{ serviceTypeId, planId }` and `planId: null` names the type's default board. Answers `{ slots, roster, reason? }`; `roster` is `live`, `plan`, `none` (a default board, resolved against nobody) or `unavailable` (Planning Center could not be read, and `reason` says why) |
| POST | `/api/layout-objects/:objectId/slots` | Save the slots of the board a slots-grid object shows (`{slots, target?}`). An alias onto the [board](#slot-boards). A board it could not read back is named in `unreadBoards` ([Slot boards](#slot-boards)) |
| GET | `/api/views/:id/slot-targets` | The service type's default board and a plan's own, plus the plan it belongs to. `?serviceTypeId=&planId=` names which pair to read (a `serviceTypeId` with no `planId` is that type's default); absent, it is the active type and plan. Also `/api/layout-objects/:id/slot-targets` |
| DELETE | `/api/views/:id/slots/override/:planId` | Revert that plan to the default on the view's board. `404` when the plan had no layout of its own. Also `/api/layout-objects/:id/slots/override/:planId`. A board it could not read back is named in `unreadBoards` ([Slot boards](#slot-boards)) |
| POST | `/api/views/:id/slots/promote` | Make a plan's layout the service type's default on the view's board (`{planId}`), clearing the plan's own. `404` when it had none. Also `/api/layout-objects/:id/slots/promote`. A board it could not read back is named in `unreadBoards` ([Slot boards](#slot-boards)) |
| POST | `/api/views/:id/surface` | Change what a view is for, and with it every screen showing it, in one call: a screen is a control surface exactly when its view is a console, so the view's surface is the one thing written. Body `{surface: "display"\|"console", screens?}`; a `surface` that is neither, or a `screens` that is not an array of screen ids, is `400`. `screens` is the ids of the screens the caller showed the operator before they agreed (`[]` when it asked nothing): when they are not, as a set, the screens showing the view now, nothing is written and the answer is `409 {error, code: "screens-changed", screens: [{id, name}]}` with the list as it is now, to ask again with. Without `screens`, every screen showing the view changes, whatever is there: the call for a script. A view already as asked changes nothing and is not an error. Only a custom view or a calendar may become a console (the only kinds with something to operate), and Home and an unknown view are refused: `400` with the reason, nothing written. Answers the state. A failure puts the view back, with the same `500` shape as `POST /api/outputs`. `PATCH /api/views/:id` with `surface` is the narrower call and refuses a view that screens are showing, in either direction, naming them. A view that does not exist is `404`. |
| POST | `/api/views/:id/duplicate` | Duplicate a view, optionally under `{name}`. `201`, answering the state plus `viewId`, the id of the copy this call made. The copy gets its own duplicate of each slot board the original shows; `{copyBoards: false}` points it at the same boards instead |
| GET | `/api/views/:id/export` | Download the view and anything it embeds as one file, `stage-utility-view-<name>-<date>.json` (`404` for an unknown view, `500` for any other failure). The file holds no OSC or RossTalk host address, and no more than an import reads (64 MiB less a margin): images that would pass it are left out, largest first, and named in the file's `omittedImages` ([Moving a view](../moving-a-view.md#what-comes-with-it)) |
| POST | `/api/views/import` | Merge an exported view or plan in; returns what landed and what needs rebinding. Body is the bundle, or `{bundle, serviceTypeId?, onClash?}` to land a plan export under a chosen service type (`onClash` is `keep`, the default, or `replace`). `include: {screens: string[], views: string[]}` beside `bundle` brings in only those, with the view each screen shows, what a kept view embeds and what they use; absent brings everything, and an id the file does not hold, or a choice of nothing, is `400`. A `stage-utility-screens` file also makes its screens, under new ids: `screens`, `linksLeftOff` (friendly links in use here) and `groupsMissing` (message groups not here) say what became of them, and an Embedded screen in the file follows its copy. `feeds: true` beside `bundle` adds the file's video feeds that are not here (anything but `true` or `false` is `400`; absent is `false`), and the report's `feeds` is `{added, used, needPassword, newPushPasswords}`; a feed list with a password in it, or whose new feeds would pass 200, is `400` with nothing written ([The video feeds they use](../moving-a-view.md#the-video-feeds-they-use)). `rebind` leaves out an Embedded screen whose screen is here and a Video widget whose feed is. A Button set to Run an action in the file lands as a Button that fires a command bound to a new rule of its own (see `ownedBy` under `/api/automation/rules`), logged as `[automation] converted N … on import`; if the rules cannot be saved the Button lands unconverted, drawn as **Needs converting** and doing nothing, and `skipped` says so. A slot board's name is cut to one line of at most 80 characters and its column width held to 48 inches, each named in `skipped`, rather than refusing the file; a view's name a rename would refuse is cut the same way and reported as a rename (`renamedFrom`). When the running server cannot re-read the views afterwards, `skipped` says so (a refused import's `400` says so after its reason) and the log has a `[view-import]` line: restart before editing them. A Button with no action chosen is never converted: it lands as it was and the log names it. A ServiceCue layout past a limit a layout save is held to is cut to fit, or left out when its id is too long or the list is full, each named in `skipped` and on one `[servicecue]` line. A view a config restore would have to clean or leave out (a kind this app does not have, a surface, flag, board, layout, calendar list or NDI source a save refuses), notes or images that are not an object, `missingImages` or `omittedImages` that is not a list of names, or a screen that shows a view not in the file or has a setting a screen does not take, is `400` naming the view and field, with nothing written. Once the views have landed, a later write that fails (video feeds, screens, notes, ServiceCue layouts, OSC or RossTalk targets) is named in `skipped` and logged on `[view-import]`, and the import answers `200` with what did land |
| GET | `/api/plans/export?serviceTypeId=…[&slots=type\|all&patch=1\|0&presets=1\|0]` (defaults: `slots=type`, `patch=1`, `presets=0`) | Download one service type's setup as one file — its slot boards, the views and layouts holding them, optionally the patch variant it is assigned to and the slot presets. `slots=all` also carries other types' boards on those views. Missing or unknown type, a bad flag, or Planning Center not being configured, is `400`; `503` when `patch=1` and `patch.json` cannot be read or was damaged and set aside |
| GET | `/api/plans/export/preview?serviceTypeId=…[&slots=type\|all]` | What that file would contain at that scope, for the export dialog's counts. `400` as above; `503` in the same cases as `patch=1`, since it counts the patch |
| POST | `/api/views/:id/copy-slots` | Copy the slots another view's board shows onto one target of this view's board (`{fromViewId, target?}`). An alias for `POST /api/boards/:id/copy-from`. A board it could not read back is named in `unreadBoards` ([Slot boards](#slot-boards)) |
| POST | `/api/views/reorder` | Reorder views: `{ids: string[]}` (`400` when `ids` is not a list of text) |
| DELETE | `/api/views/:id` | Delete a view. A delete that arrives while a write to the view is in flight, or a screen is being made on it (`POST /api/outputs`, a device claim), waits for it, and is judged after it: deleting a view that is gone is `404`, and the last view is still refused. Screens showing it are left with no view; each one that was a control surface is read-only from then on, and the server logs a `[screens]` line for it. `?ifUnshown=1` deletes the view only if no screen shows it, checked in the same turn that reserves the view for deletion (from then on no screen can be pointed at it, by routing or by a new screen, until the delete is done): when one does, nothing is written and the answer is `409 {error, code: "view-shown", screens: [{id, name}]}`. The Screens page sends it when a screen is removed together with its view |
| GET | `/api/outputs` | List physical displays |
| GET | `/api/outputs/export?screens=a,b&views=c,d` | Download any mix of screens and views as one file, everything they need carried once: `stage-utility-screens-<date>.json`, or `stage-utility-views-<date>.json` with no screens. Either list may be left out; both empty, or `home`, is `400`, and an unknown id is `404` naming it. While the server cannot read its saved passwords, a selection that plays a pull feed is `503` with the reason. `feeds` holds the video feeds the views play, with their network addresses and user names and never a password (`needsPassword: true` when one is stored here) ([Moving screens](../moving-a-view.md#moving-screens)) |
| POST | `/api/outputs` | Add a display — `201`, answering the state plus `outputId`, the id of the screen this call made. `{name?, viewId?, expectSurface?, newView?, viewKind?, layout?, slug?, showInSidebar?}`. `viewId` names an existing view of either kind; the screen is a control surface when it is a console and a read-only wall display otherwise, and with no view it shows nothing yet. `newView` (`"wall"` or `"control"`, instead of `viewId`) makes a view named after the screen. `viewKind` (only with `newView`) is the kind of a wall view: any view kind (`slots`, `dashboard`, `stage`, `transcription`, `custom`, `script`, `spl-rundown`, `calendar`), `custom` when absent. A control surface is made only as a custom layout, so any other `viewKind` with `"control"` is `400`. `layout` (`{canvas, objects}`, only with `newView` and a custom view) is the starting layout in place of the blank canvas; it is written as a step of the same create, so a layout that cannot be written takes the screen and the view back with it. A `viewKind` or `layout` without `newView`, or a `layout` for a kind that has none, is `400`. `expectSurface` (`"display"` or `"console"`, only with a `viewId`) is the kind of that view the operator was shown, checked in the same turn as the add: when the view is the other kind, nothing is made (no screen, no view write) and the answer is `409 {error, code: "surface-changed", surface}` with what the view is now; it is `400` with `newView`, without a `viewId`, or when it is not one of the two kinds. `showInSidebar` is written on the view a control surface shows, so it needs `newView: "control"` or a `viewId` naming a console; sent without one it is `400`, not ignored. A `mode` is `400`: a screen takes its role from the view it shows. Everything is validated before anything is written: a missing view, Home, a taken or reserved slug, `viewId` with `newView`, or a field of the wrong type is `400` with the reason and creates nothing. A write that fails part-way is rolled back, and the `500` says which step failed (`failed`) and what was and was not undone (`rolledBack`, `notRolledBack`). A `viewId` that names no view is `404`. |
| PATCH | `/api/outputs/:id` | Set `name`, `viewId` (routing), `blackout`, `locked`, `hideTopBar` (show or hide this display's kiosk top bar), `allowHls` (whether a Video widget here may play over HLS; `false` keeps it on WebRTC only), `videoQuality` (`"auto"`, `"full"` or `"720p"`, which stream a Video widget here plays of a feed with a [720p address](../integrations/video-feeds.md#a-720p-address), carried as `resolvedByOutput[<id>].videoQuality`; absent means `"auto"`; another value is `400`), `groups` (the [message groups](../features/stage-messages.md) this display is in, an array of group ids; every id must name a group in `/api/messaging`, and an unknown id is `400` naming it (a body that is not a list of ids is `400` too); stored deduplicated, in the groups' own order, and carried to every client as `resolvedByOutput[<id>].groups`, `[]` while it is in none), `textSize` (the ServiceCue text size this display shows, a number from 50 to 300, kept per display and carried to every client as `resolvedByOutput[<id>].textSize`, `null` while none is kept; another value is `400`), `rotation` (`0`, `90`, `180` or `270`, how far the [Mac output helper](../kiosk-devices.md#mac-output-helper) turns this screen's picture; absent means `0`; another value is `400`), `videoMode` (a mode name from the accepted list, `1080i50` through `720p60`, what a DeckLink port sends this screen in; absent means `1080p59.94`; any other string is `400` naming the list; both are fields of each entry in `GET /api/outputs`, which is where the helper reads them, and are not in `resolvedByOutput`), `slug` (`""` clears; validated against the reserved list — see [Display URLs](../display-urls.md)). A `viewId` of either kind is accepted: pointing a screen at a console makes it a control surface, and at any other view makes it read-only. `expectSurface` (`"display"` or `"console"`, sent with a `viewId`) is the kind of view the caller believes it is routing to, and is checked in the same turn as the write: when the view is the other kind, nothing in the body is written and the answer is `409 {error, code: "surface-changed", surface}` with what the view is now. The Screens page sends it after the operator confirms a screen going live (or stopping), so a view changed while the question was open is not routed to on the strength of the old answer. Without it the write is allowed, which is what Companion's route action and scripts do; it is `400` when it is not one of the two kinds, or comes without a `viewId` naming a view. Whenever a write changes whether a screen's buttons work the server logs a `[screens]` line. A `mode` is `400` with the reason (a screen takes its role from the view it shows); no field of an entry in `GET /api/outputs` is a role. An id naming no display is also `400` with the reason, for every field. A `viewId` that names no view is `404`. The body lands whole or not at all: every field is checked before any is written, so a refusal of one (a `400`, `404` or `409`) leaves every other field in the body as it was. A field sent with the wrong kind (a `blackout` that is not `true` or `false`, a `slug` or `viewId` that is not text) is `400` naming it, never ignored. |
| POST | `/api/outputs/reorder` | Reorder displays: `{ids: string[]}` (`400` when `ids` is not a list of text) |
| DELETE | `/api/outputs/:id` | Remove a display. Judged in its turn after any write to the displays in flight: removing the last display is `400` with the reason, and so is one that is not there (never was, or a remove queued first took it), as for `PATCH` |
| POST | `/api/action/invoke` | Run an automation action (`{actionId, params?}`; `400` without a string `actionId`, or when `params` fail the action's own checks — a blank, fractional or multi-line value — with the fields named in `error`) — what a console control does. Otherwise `200 {ok, detail}`: an unknown action or one that fails is `ok: false` with the reason, and is logged on `[action]`. Needs a command bearer token unless the request is a same-origin browser request. It is for scripts: nothing in the app calls it, because every Button press is a command and obeys Simulate, Disarm, the cooldown and the service guard, which this route does not |
| POST | `/api/notes` | Save a notes/checklist object's content (`{objectId, content}`, `content` an object whose `text`, if any, is text and whose `items`, if any, are rows of `{id, text, done}`; `400` otherwise). The write is awaited, so a failed save is a failed request. An imported view's notes are held to the same shape: what fails is left out and named in the import's `skipped` |
| GET | `/api/home/snoozes` | The problems snoozed on [Home's Needs attention](../features/operator-app.md#home), the snapshot `home:snoozes` also carries: `{rev, snoozes: [{key, severity, at, expiresAt}]}`, sorted by key. `severity` is the item's when it was snoozed (`"critical"` or `"warn"`); `expiresAt` is when it lapses whether or not a service has started: 7 days out with Planning Center configured (a backstop; a snooze normally clears when the service starts), 12 hours out without it |
| POST | `/api/home/snoozes` | Snooze one: `{key, severity}`. `key` is the item's `source:subject`, up to 140 characters of letters, digits and `_ . : -`. `201` with the snooze; snoozing a key again replaces it. A body that breaks a rule is `400` with which. Snoozes are shared by every browser, are not part of a configuration backup, and clear when a service starts. At most 500 are held: past that a new key is `400` |
| DELETE | `/api/home/snoozes/:key` | Unsnooze one (percent-encode the colon or not). `{ok: true}`; `404` when that key is not snoozed |
| GET | `/api/messages` | The [stage messages](../features/stage-messages.md) state, the snapshot `messages:state` also carries: `{rev, serverNow, groups, quickMessages, quickReplies, messages, alerts}`. `serverNow` is the server's clock in milliseconds when the snapshot was built; `messages` is today's, oldest first; `alerts` is every message whose alert is still running, newest first |
| POST | `/api/messages` | Send a message: `{to, text, alert?, from?}`. `to` is group ids from `/api/messaging`, or exactly `["everyone"]`; `text` is 1–280 characters once trimmed, and may break lines; `alert` (default `false`) holds the screens for 30 seconds; `from` (default `"Operator"`) is 1–60 characters on one line. Neither holds a control character or a text-direction override. `201` with the message; the server stamps `id`, `at` and `alertUntil`, and a body cannot choose them. A body that breaks a rule is `400` with the reason |
| POST | `/api/messages/:id/clear-alert` | End a running alert early (`{from?}` names who did). `200` with the state, also for an alert that is already over; `404` for an id nobody issued, `400` for one that is not a message id |
| POST | `/api/messages/:id/replies` | Answer a message from a [Messages widget](../features/stage-messages.md#replies-and-who-may-answer): `{text, objectId, outputId?}`. `text` is 1–60 characters once trimmed; `objectId` is the widget, found in the stored layouts (containers included), and `outputId` the screen it is drawn on when it is on one. `201` with the reply `{id, at, from, text}`. `from` is the server's: the screen's name, else the name of the view holding the widget; the body cannot set it. `403` when `outputId` names a screen that is not a control surface (its view is not a console) or does not draw that widget (in its routed view, or one that view embeds), when `outputId` is omitted and the widget has no groups of its own, or when the widget's groups (its own list, else the screen's) do not include a group the message went to and it was not sent to Everyone; this keeps honest clients honest and is not authentication, as the app has no logins; `409` when the message already has 20 replies, `404` for an unknown message (or one cleared at midnight), or an `objectId` that is not a Messages widget; `400` with the reason for a message id, `objectId` or `outputId` of the wrong shape, or text that breaks a rule |
| GET / PUT | `/api/messaging` | The groups (`{id, name}`), quick messages and quick replies, and the `version` they are at. `PUT` replaces all three — `{version, groups, quickMessages, quickReplies}`, `version` being the one the body was built from and a new group carrying no `id` — answers `200` with what is stored (at the next `version`), `409` with code `config-changed` when `version` is not the stored one (another window saved first; nothing is changed, so reload and make the change again), and `400` with the reason for a body with no `version` or past a limit: 20 groups of 1–40 characters on one line, names unique without regard to case and never `Everyone`; 24 quick messages of 1–280 (which may break lines); 12 quick replies of 1–60 on one line (none holds a control character or text-direction override, though one already stored saves back as it is); a group `id` the server never issued. A group left out of the body is deleted and comes off every screen that held it; if that last step fails the config is still saved and the answer is `500` with code `groups-not-cleared`, and the next `PUT` retries it, built from a fresh `GET`'s `version` (the `500` carries none, and a `PUT` with the old version is `409`) |
| POST | `/api/bar-items` | Set the context bar's items and order. `{items}` for the desktop bar, `{mobileItems}` for the phone's own set (empty = follow the desktop bar). Either may be omitted and is then left as it stands; a present one holds at most 100 item ids of up to 60 characters, or it is `400`. Answers the state |
| POST | `/api/sidebar` | Set how the [sidebar](../features/operator-app.md#customizing-the-sidebar) is arranged: `{sections, hidden}`. Each section is `{id, label, kind, members}`: `kind` is `top` (the unnamed group Home sits in, label `""`), `consoles` or `pages`; `label` is 1–40 characters once trimmed; `members` are page ids (`patch`, `stageplots`, `advanced`: each destination's stable id, never its path, so a renamed route keeps its place) or `console:<viewId>`, in order. `hidden` lists page ids taken out of the sidebar. A page in neither goes to its default section, and `{sections: [], hidden: []}` is the default arrangement. Answers the state; `400` with the reason for an unknown kind, a repeated section id or page, a page in Consoles or a console outside it, more than one top group or Consoles section (or a non-empty list missing either), Advanced or a console in `hidden`, or a label that is empty or too long. Console ids that are not a view on this server are left out of what is saved, and a refusal is logged on `[sidebar]`. A console is hidden with its view's `showInSidebar`, not here |
| GET / POST | `/api/layout-templates` | List / save a custom-layout template (`{name, layout}`, `layout` an object with an `objects` array, every object (children included) an object with a `config` object, and a canvas with numeric `width` and `height`; `400` otherwise, on `PATCH /api/layout-templates/:id`, a view's `layout` and a new screen's `layout` too). Saving answers `201` with the list |
| PATCH / DELETE | `/api/layout-templates/:id` | Update (`{name?, layout?}`, at least one) / delete a template. Both answer the list; an id that names no saved layout is `404` |
| GET / POST | `/api/layout-groups` | List / save a reusable object group (`{name, object}`, `object` an object with a `config` object and every child one too, else `400`; `201`, answering the list) |
| DELETE | `/api/layout-groups/:id` | Delete a group. Answers the list; an id that names no group is `404` |

**`target` on a slot write.** Optional, and picks which of a service type's two
layouts on a board the write lands on. Read by `POST /api/views/:id/slots`, `POST
/api/layout-objects/:objectId/slots`, `POST /api/views/:id/copy-slots`, `POST
/api/presets/:id/apply`, each entry of `POST /api/boards/slots`, `POST
/api/boards/:id/copy-from` and `POST /api/boards`. `POST /api/slots` does not read it.

| `target` | Lands on |
|---|---|
| omitted | the current plan's board if a plan is selected, else the type's default |
| `{"kind":"default","serviceTypeId":"…"}` | that service type's default |
| `{"kind":"plan","planId":"…","serviceTypeId":"…"}` | that plan's board only |

A `target` that is present but malformed is a `400`, not a fall back to the
default, and a `{"kind":"plan"}` target naming a service type the plan does not
belong to is a `400` as well. `serviceTypeId` and `planId` are Planning Center ids
(digits only), and a plan target's optional `sortDate` is a date of at most 40
characters. An unknown board, view, layout object or plan is a `404`; a board,
service type or plan id of `__proto__`, `constructor` or `prototype` is a `400`.
See [Mic slots](../slots.md#defaults-and-this-week).

**`slots` on a slot write.** Every route that takes a `slots` list (`POST
/api/slots`, `POST /api/views/:id/slots`, `POST /api/layout-objects/:id/slots`,
`POST /api/views/resolve-slots`, each entry of `POST /api/boards/slots`, `POST
/api/presets/import`, `PATCH /api/presets/:id` and the rows and saved layouts in
`POST /api/views/import`) holds it to one shape, and answers `400` naming the
first slot that breaks it: at most 500 slots, each an object with a text `id`
and a `link` of a known kind (`pco` by `person` with a text `personId`, or by
`position` with at most 50 `positions`; `static` with a text `label`; `empty`;
`spacer`), every text field one line of at most 200 characters, bindings
`{providerId, channelId}` or `null`, `chargeSource` one of `mic`, `charger` or
`off`, and `widthIn` more than 0 and at most 48. Other fields are kept. A slot
already saved that a reader cannot use is skipped on screen and in every reply,
left in the file as it is, and kept by every save to that list, after the slots
the save sends (see [Updates and logs](../ops/updates-and-logs.md)).

### Slot boards

A board is a named set of slot layouts that slots views and slots-grid objects
point at; several can show one board. The per-view and per-object slot routes
above are aliases onto the board their view or object shows. See
[Slots](data-model.md#slots).

**A board that could not be read.** A change that is made but leaves a board
it could not read answers `200` with the state and `unreadBoards`, one
`{name, why, shows}` per such board, never as a failure. That is every slot
write (a save, Save all, a copy, a saved layout applied, a revert, a Set as
default), a plan or service type change (`/api/plan`, `/api/plan/next`,
`/api/service-type`) and `/api/refresh`; the state is sent to the displays
first. `shows` is what the board shows instead: `saved`, the layout the write
left it with; `kept`, the rows it already had for the plan followed; or
`nothing` until it is read again, because what it had was another plan's.
`why` is the read's error, with no paths. A write reads back every board it
wrote that a screen shows. Each is logged on
`[slots]` ([Updates and logs](../ops/updates-and-logs.md)).

| Method | Path | Does |
|---|---|---|
| GET | `/api/boards` | Every board, by name: `[{id, name, columnWidthIn, createdAt, shownOn}]`. `shownOn` is `[{kind: "view" \| "object", id, name, viewId}]` — each slots view, and each slots-grid object with the view holding it |
| POST | `/api/boards` | Create one: `{name, from?, target?}`. `from` is `{boardId}` (a copy of every layout on that board, fresh slot ids) or `{presetId}` (a saved layout, placed under `target`, else the current service type's default). `201 {id, boards}`. A blank name, or one over 80 characters or of more than one line, is `400`; an unknown board or preset `404`; a saved layout holding a slot the server cannot read is `400`; a plan `target` is checked as a slot save checks it (`400` for a plan of another service type), and a refused body makes no board |
| PATCH | `/api/boards/:id` | `{name?, columnWidthIn?}` — rename, and set the charger column width in inches (`null`: not aligned). Answers the list. A blank name, a name over 80 characters or of more than one line, or a width that is not more than 0 and at most 48, is `400` |
| POST | `/api/boards/:id/duplicate` | A copy of every layout, fresh slot ids, named `{name}` or `<name> copy`. `201 {id, boards}` |
| DELETE | `/api/boards/:id` | Body `{replacement}`, a board id or `null`, required. Every slots view and slots-grid object showing the board is pointed at `replacement` (or at nothing), then the board and all its layouts are deleted. `400` without `replacement`, or when it is the board itself; `404` for an unknown one |
| GET | `/api/boards/:id/targets?serviceTypeId=&planId=` | The board's default and one plan's override, as the per-view `slot-targets` answers, with `defaultRev` and `overrideRev`: the revision of each |
| POST | `/api/boards/slots` | Save several boards at once: `{boards: [{boardId, slots, target?, rev?}]}`. Every entry is checked first and all land in one write; any refusal writes nothing, and its message starts with the board's name (`Board "Left": …`). One board named twice for one target is `400`. `rev` is the `defaultRev` or `overrideRev` read for that target; a board saved elsewhere since is `409`, naming every such board in the save, not the first: `{error, code: "boards-changed", boards: [{boardId, name, target}]}`, `target` as `default:<serviceTypeId>` or `plan:<planId>`, and the message `Boards "Left", "Right": …` when there is more than one. A board it could not read back is named in `unreadBoards` ([Slot boards](#slot-boards)) |
| DELETE | `/api/boards/:id/override/:planId` | Revert that plan to the board's default. `404` when it had none. A board it could not read back is named in `unreadBoards` ([Slot boards](#slot-boards)) |
| POST | `/api/boards/:id/promote` | Make a plan's layout the default (`{planId}`). `404` when it had none. A board it could not read back is named in `unreadBoards` ([Slot boards](#slot-boards)) |
| POST | `/api/boards/:id/copy-from` | Copy a layout into one target of this board: `{fromBoardId?, fromServiceTypeId?, fromPlanId?, target?}`. The source is `fromBoardId` (this board when absent) at `fromPlanId`'s override, else `fromServiceTypeId`'s default, else the same target as the destination — on a plan target with no override there, the source's default. Fresh slot ids. A source with no layout copies nothing: the target is left as it was and the server logs a `[boards]` line saying so. A board it could not read back is named in `unreadBoards` ([Slot boards](#slot-boards)) |
| GET | `/api/boards/check?serviceTypeId=&planId=` | This plan's check, every board a screen or widget shows read at that target (a board nothing shows is left out): `{serviceTypeId, planId, roster, reason?, unplaced, noPosition, noCapsule, prepTagsNobody?}`. `unplaced` is the people on the plan whose position some board's slot names but who are on no slot, each with the boards naming it; `noPosition` is every position slot that accepts no position. `noCapsule` is every filled slot with a mic (a bound receiver or an offline mic label) whose person carries no `Capsule:` [prep tag](../integrations/planning-center.md#prep-tags), `{boardId, boardName, slotId, name}` each; it is empty while no prep tag has been read at all and for a plan with no roster, since nothing is then known to be missing. `prepTagsNobody` (`{tagCount}`) is present only while the last tag read found prep tags with nobody on any of them, the Viewer-role symptom described under [prep tags](../integrations/planning-center.md#prep-tags); `noCapsule` is then empty for want of data. `roster` is as for `resolve-slots`; a type's default (no `planId`) has no people. Without `serviceTypeId`, the current type and plan |

A slots-grid object in a layout saved through `PATCH /api/views/:id` points at a
board with `config.boardId`; one naming a board that does not exist is `400`. A
grid in the shape from before boards (`source`, `sourceViewId`, `slotsLayout`) is
read as it was meant and stored with a `boardId`.

`GET /api/displays` returns each output joined with its routed view's kind, for
clients that want a flat list. `POST /api/displays/refresh` reloads connected
screens (`{id?}`; omit it for all of them). `GET /api/displays/presence` returns
`{connected: [outputId], rev, lastSeen: [[outputId, epochMs]]}` — the screens with a browser attached, and when each output last reported in, which each
display page reports by heartbeat to `POST /api/displays/presence` (`{outputId, …}`, or `{outputId, leaving: true}` when the page closes; answers `{ok}`, false without an `outputId`; a heartbeat for an id that is not an output is ignored). The same set
rides the `displays:presence` SSE channel; `rev` is what lets a client tell a
stale read from a fresh one. `lastSeen` is an array of pairs, one per screen that exists and has reported in (a
screen that never has no entry), and survives a screen leaving. An output is forgotten
after 30 days of silence, ids over 128 characters are ignored, and ids that are not
screens are never published. It is exact for an output that is not connected, which is
what it is for; for a connected one it is as of the last change, because a heartbeat
alone broadcasts nothing.

The heartbeat body may also carry `video`: an array of up to 32 reports, one
per Video widget instance on that screen currently showing a relay or
external feed's picture — `{feedId, via: "webrtc"|"hls", decoded, dropped,
stalls, width, height, jitterBufferMs?, stream?, moved?, substreamDown?}`,
`decoded`/`dropped`/`stalls` as deltas since that instance's last report, not
running totals. `jitterBufferMs` is the WebRTC receive-delay figure in
milliseconds: how long the average frame waited in the browser's jitter buffer
over that interval. It is `null` when the screen could not measure it, and
absent for HLS. `stream` (`"full"` or `"720p"`), `moved` (it plays 720p because it
dropped too many frames) and `substreamDown` (720p does not play there) are sent
only for a feed with a 720p address. A malformed array — not an
array, over 32 entries, or any entry with a non-string/empty `feedId`, a
`via` other than `webrtc`/`hls`, a `decoded`/`dropped`/`stalls` that is not
a whole number from 0 to 100000, a `width`/`height` that is not a whole
number from 0 to 16384, a `stream`, `moved` or `substreamDown` of another kind, or a `jitterBufferMs` that is neither
absent/`null` nor a number from 0 to 600000 — is refused whole and
read the same as no `video` field at all; the rest of the heartbeat (the
Connected dot, the screen-size read) still lands. A report naming a feed id
this build no longer holds is dropped on its own, without refusing the
others. See [Health from the screens](../integrations/video-feeds.md#health-from-the-screens).

**Presets** — every route answers the list of presets unless noted. A route naming a preset by `:id` answers `404` (`That saved layout no longer exists.`) when there is none, a `PATCH` that changes nothing included, and writes nothing; the log names the id (`[stage-controller] saved layout refused: … not found`).

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/presets` | List |
| POST | `/api/presets` | Snapshot the current slots under a name: `{name, boardId?}` saves what that board shows and records it as the layout's `boardId`; otherwise `{name, viewId?}` saves the board the view shows (`displayId` is read when `viewId` is absent; with neither, the primary display). A blank name, or one over 80 characters or of more than one line, is `400` |
| POST | `/api/presets/import` | Add one from data: `{name, slots, boardId?}`. `boardId` records the board the layout came from, which is where recalling it defaults; an unknown board is `404`, a blank one `400`. A blank name, or one over 80 characters or of more than one line, is `400` |
| POST | `/api/presets/reorder` | `{ids: string[]}` |
| POST | `/api/presets/:id/apply` | Write it onto the board a view shows: `{viewId, target?}` (`displayId` is read when `viewId` is absent), taking the same optional `target` as a slot save. Answers the state plus `appliedViewId`, the view that was written. `404` or `400` as a slot save refuses, and `400` for a saved layout holding a slot the server cannot read (nothing is written; save over it to replace that slot). A board it could not read back is named in `unreadBoards` ([Slot boards](#slot-boards)) |
| PATCH | `/api/presets/:id` | `{name?}` renames (a blank name, or one over 80 characters or of more than one line, is `400`); `{slots, boardId?}` replaces its slots (never with none: `400`) and records the board they came from, or `{overwriteFromDisplayId}` overwrites it from that view's current slots: the board a slots view shows, or the one a custom view's single slots widget shows (`400` when that is none, or no slots). A refused body writes nothing, a `name` beside it included |
| DELETE | `/api/presets/:id` | Delete |

**Integrations & wireless**
| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/integrations` | `{descriptors, states}`: each integration's settings schema, and its connection state |
| POST | `/api/integrations/:id/config` | Update config: `{config: {…}}` (`400` when `config` is not an object, when a `port` (or a ProPresenter instance's) that is set is not a whole number from 1 to 65535, or when Planning Center's `refreshIntervalMin` is not a whole number of minutes from 1 to 1440, or when a credential holds the mask's bullets with other text, which changes nothing). Secrets are encrypted. A body that changes where ProdCom, OBS, Smaart or ProVideoPlayer sends its credential (host, port, ProVideoPlayer's HTTPS) clears the stored one unless it carries it again; the state then shows the field empty. Answers the integration's state |
| POST | `/api/integrations/:id/enabled` | Enable / disable: `{enabled: boolean}`. Answers the integration's state. `409`, writing nothing, for an integration with no switch of its own: Companion (it dials in), and Wireless Gear, OSC and RossTalk, each `enabled` while any one of its connections or targets is; `/log` records `[integration-manager] refused to switch <id>` |
| POST | `/api/integrations/:id/test` | Test a connection |
| POST | `/api/integrations/youtube/connect` | Start a device-flow attempt using the SAVED client ID and secret. `409` with `{error: "Save the client ID and secret first"}` when either is blank or mode is not `oauth`. Otherwise the status below |
| GET | `/api/integrations/youtube/connect` | `{status: "idle" \| "pending" \| "connected" \| "error", userCode?, verificationUrl?, expiresAt?, message?, channelTitle?}` — never the device code. Open, like every other read in this app: any LAN reader can see a pending `userCode` while an attempt is running, which is acceptable because the code only grants read-only YouTube access and is only good for a few minutes |
| DELETE | `/api/integrations/youtube/connect` | Cancels a pending attempt, or clears a stale error back to idle. `{disconnect: true}` in the body instead clears the stored refresh token and channel title and stops the service. Answers the status above |
| GET | `/api/wireless/providers` | Available device drivers |
| GET / POST | `/api/wireless/connections` | List / add a device connection (`{name?, providerId?}`; adding answers `201` with the list) |
| PATCH / DELETE | `/api/wireless/connections/:id` | Update (`{name?, providerId?, enabled?, config?}`) / remove a connection. A password holding the mask's bullets with other text is `400` and changes nothing. An update that changes the host, port or provider clears a stored password it does not carry again, and a Spectera connection's remembered certificate. Both answer the list |
| POST | `/api/wireless/connections/:id/test` | Test a running device connection: `{ ok, message }`. Retries a connection in error at once; a Shure must answer a read-only `GET`, a Sennheiser passes on its connected state ([Wireless](../integrations/wireless.md)) |
| POST | `/api/wireless/connections/:id/trust-certificate` | Trust the certificate a Spectera base station presents in place of its remembered one ([Spectera's certificate](../integrations/wireless.md#specteras-certificate)). Body `{sha256}`: the fingerprint the operator was shown, 32 colon-separated upper-case hex bytes (`400` otherwise). The certificate is read again and trusted only if it is still that one, then the connection reconnects: `{ok: true}`. `409` with `error` when it is not (`certificateChange` then shows the one presented now), when the base station cannot be reached, when the connection is not running or is turned off during the read, when its provider remembers no certificate, or when the new certificate is in use but could not be saved (a restart would ask again); `404` for an unknown id |
| GET | `/api/integrations/wireless/channels` | Bindable channels — `{id, label, deviceType}` per configured channel, whether or not it has ever reported. For pickers; `deviceType` is what lets one offer mics without charger bays |
| GET | `/api/integrations/wireless/statuses` | Live telemetry — full `DeviceStatus` per RF channel (RF, battery, runtime, frequency, audio). Chargers excluded. For widgets |
| GET | `/api/integrations/wireless/chargers` | Every charger bay, `ChargerBayDTO[]` (battery, charging, cycles, health, temperature, time to full, fault, storage mode), the snapshot `wireless:chargers` also carries |
| GET / POST | `/api/wireless/meter-rate` | Get / set the polling interval, `{ms}`; `POST` takes a number from `100` to `60000` (`400` otherwise, nothing stored) and answers the value stored |

`PATCH /api/wireless/connections/:id` also accepts `POST`, and takes either the
fields themselves or `{patch: {…}}`. The same is true of `/api/osc/targets/:id`.

The three target lists (wireless connections, OSC targets and RossTalk targets)
take an edit the same way. A field that is absent is left alone; `name` must be a
string with text in it, one line of at most 80 characters (a blank name on an add
takes the next numbered one), `enabled` a boolean and `config` an object, or the
edit is refused with `400` and nothing is stored. A name or config text a target
already holds saves back with the rest of an edit even where it is past a limit
(a target saved before the limit). An OSC or RossTalk `config` also holds
only its own fields (`host` one line of text of at most 253 characters, `port` an
integer 1 to 65535, RossTalk's `family` `carbonite` or `ultrix`, OSC's
`subscribeAddress` text of the same kind and
`subscribeIntervalSec` a number from 1 to 60); a wireless connection's `config` is
whatever its provider declares, its `host` held to the same one line of at most 253
characters. An id the list does not hold answers `404` on an
update or a remove, and on a wireless or RossTalk test (an OSC test answers `{ok: false}`).

A wireless connection in the list (and in `wireless:connections-changed`) is
`{id, name, providerId, enabled, connection, message, cause, config}`, the passwords in
`config` masked. While a running driver is in `error`, `message` is the sentence
that says what is wrong and where to fix it, and `cause` the few words the badge
shows; `cause` is `null` or absent otherwise. A Sennheiser Spectera connection also carries `certificate`:
`{sha256, trustedAt}` for the base station certificate it remembers (colon hex,
ISO time it was first trusted), or `null` before its first connection; and
`certificateChange`: `{presentedSha256, presentedValidFrom, rememberedSha256,
rememberedAt}` while the base station presents a certificate for another key,
`null` or absent otherwise. Other providers carry neither. The certificate itself
is never sent.

**OSC** — targets are a list of their own rather than integration config.

| Method | Path | Purpose |
|--------|------|---------|
| GET / POST | `/api/osc/targets` | List / add a target (`{name?}`; adding answers `201` with the list) |
| PATCH / DELETE | `/api/osc/targets/:id` | Update (`{name?, enabled?, config?}`) / remove. Both answer the list |
| POST | `/api/osc/targets/:id/test` | Send a probe. UDP, so this proves the packet left, not that it arrived |
| POST | `/api/osc/send` | `{targetId, address, args?}` — what an OSC button fires (`400` without a string `targetId` and `address`, or when the send fails: an argument that is not an object `{type, value?}` with a `type` of `i`, `f`, `s`, `T` or `F`, naming its place, more than 32 arguments, an address of more than 256 characters, or a message past one datagram) |
| GET | `/api/osc/feedback` | The latest value seen per `targetId::address` |
| GET / POST | `/api/osc/feedback-port` | The UDP port incoming feedback is listened for on, `{port}`; `POST` takes `{port}` (a whole number from 1 to 65535, or a string of digits that reads as one; `400` otherwise) |

**RossTalk** — the entry point for a layout button, Companion and automation
alike. See [RossTalk](../integrations/rosstalk.md) for the command catalogue.

| Method | Path | Purpose |
|--------|------|---------|
| GET / POST | `/api/rosstalk/targets` | List (`{targets, simulate}`) / add (`{name?}`; `201`, answering the list) |
| PATCH / DELETE | `/api/rosstalk/targets/:id` | Update (the fields themselves in the body, not wrapped in `{patch}`) / remove. Both answer the list |
| POST | `/api/rosstalk/targets/:id/test` | Open the socket and send nothing |
| GET | `/api/rosstalk/commands?family=carbonite\|ultrix` | The commands that family accepts, with their parameters |
| GET / POST | `/api/rosstalk/simulate` | The global simulate switch (**on** out of the box): `{simulate}`; `POST` takes `{simulate: boolean}` |
| POST | `/api/rosstalk/send` | `{targetId, commandId, params}` or `{targetId, raw}` (`400` without a string `targetId`). Answers with the line that was sent — or would have been. A rejected command is `400` with the reason |

**Automation** — see [Automation](../automation.md).

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/automation/registry` | Every trigger, condition and action this build offers: `{triggers, conditions, actions, reservedCueNames}`, each definition `{id, label, params, help}` (a trigger also carries its `channel`). `reservedCueNames` is the sorted list of command names the app ships, which no rule may take |
| GET | `/api/automation/plan-items` | The current plan's items, for the item pickers: `{items: [{value, label, dueAt, exact}]}`, `value` the item's title. Empty, never an error, with no plan loaded |
| GET | `/api/automation/propresenter-instances` | Every ProPresenter a rule can address, as `{items: [{value, label}]}` |
| GET | `/api/automation/resi-encoders` | The watched Resi encoders, for the rule editor: `{items: [{value, label}]}`. Empty until the first read, and asks Resi nothing |
| GET | `/api/automation/propresenter-macros` | Macro names across every configured instance, unioned: `{items, unreachable}`. Empty, never an error, when one is unreachable, and `unreachable` names the instances that did not answer. A name only some instances have is labelled `DOORS (Main only)` — but only while every instance answered, since "only" is a claim about the machines that did |
| GET / POST | `/api/automation/rules` | List (`{rules, settings}`, each rule carrying its own `issues` — see below) / create a rule (`{name, trigger, action, …}`; `400` without those three, or for a duplicate or malformed command name). A `name` that is blank or only spaces is `400`, on a create and a `PATCH` alike, and so is one that is not one line of at most 120 characters (a name the rule already holds saves back unchanged). `trigger`, `action` and each of `conditions` are `{id, params}` objects (a missing `params` is `{}`); `conditions` may be left out on a create (saved as `[]`), but when sent it must be an array. A step of any other shape is `400` naming the field, e.g. `body.conditions must be an array`, on a create and on a `PATCH` alike. `enabled`, `oncePerService` and `confirmRequired`, when sent, are booleans and `cooldownSec` a number of seconds, 0 or more; anything else is `400` naming the field. Those, `name`, the three steps and `ownedBy` are the fields a body may set: any other key is `400` (`body.<key> is not a field of a rule`), except `id`, `issues` and `ownerMissing`, which the replies carry and a body may send back unread, so a rule read from the list can be saved whole. A step keeps only its `id` and `params`. A rule made from a Button carries `ownedBy: {viewId, objectId}` (`viewId` is `"home"` for a Button on Home); it must be Called by name, and a create or patch that gives it another trigger, or an `ownedBy` that is not two pieces of text, is a `400` with a sentence. The list adds `ownerMissing: true`, computed and never stored, to a rule whose Button is no longer on its view (or no longer names this rule's command); it is left off when `views.json` could not be read |
| PATCH / DELETE | `/api/automation/rules/:id` | Update / delete. `PATCH` answers the rule with its `issues`, `400` for an unknown id or a refused command name, and `404` when the rule is deleted while the change is saved; `{ownedBy: null}` releases the rule from its Button (the rule is then an ordinary command). `DELETE` answers the list of rules. A rule whose Button is deleted is kept, never deleted for it: the `[automation]` log line `<cue> belongs to a button that is gone (<view>); kept, delete it from Automation` |
| POST | `/api/automation/owned-press` | Make, or rewrite, the command that belongs to one Button, in one request: the Button editor's pick of a Companion button or an app action. Body `{owner: {viewId, objectId}, cue, label?, target: {name, action: {id, params}}, draftButtons?: [{viewId, objectId, cue}]}`. `cue` is the command the Button names now (`""` for none) and `draftButtons` the Buttons of an unsaved layout, which the stored views do not hold. Each text field (`viewId`, `objectId`, `cue`, `label`, `target.name`, and those of each draft Button) is at most 200 characters, and `draftButtons` lists at most 1000 Buttons. The server reads the rules, where each command is used and the manifest's names itself, then rewrites the owner's command in place (its name never changes), or, when another Button also names that command, leaves it with that Button and makes a new one. The same request points the Button at that command in its saved layout, when the stored view holds it (a Button only in an unsaved layout is bound by its editor). That moves the view's `layoutRev`, as a layout save does, so an editor opened before it is refused with `409` on its next save. Answers `200` (rewritten) or `201` (made) with `{cue, rule, layoutRev?, warning?}`, `layoutRev` being the revision after the bind when there was one (the editor that picked saves at it), `warning` saying the old command could not be given to the other Button, or the saved layout could not be pointed at the command; `400` with a sentence for a body that is not shaped so or over those limits, a refused command name, or a views file that cannot be read; `404` when the command being rewritten is deleted meanwhile; `409` with `code: "invalid-params"` for an action with a field left blank. Requests are handled one at a time. Sent as a keepalive request when the page closes with a typed field still waiting |
| POST | `/api/automation/rules/:id/run` | Run the action once, now: [Run by hand](../automation.md#run-by-hand). Body `{confirmed?: boolean}`. Bypasses the trigger, conditions, cooldown, once-per-service and the rule's own switch; honours simulate and the disarm switch. `200 {outcome: "fired" \| "simulated" \| "failed", detail}` (an action that fails is still `200`, outcome `failed`), `404` unknown rule, `409` disarmed, `428` a confirm-before-running rule without `confirmed: true`, `401` with no same-origin Origin and no bearer token. Built-in commands can be run by their id |
| GET / POST | `/api/automation/settings` | `{simulate, disarmed}`; `POST` takes either or both, as booleans, and answers the settings |
| GET / DELETE | `/api/automation/log` | Read (`{entries}`) / clear (`{ok: true}`) the Activity log |
| POST | `/api/automation/rules/import-pairs` | Create commands from Companion. `{pairs}` makes two per ON/OFF pair, `{buttons}` makes one per single button; either key, or both, in one request. A button carrying `stateVariable` is a [toggle](../integrations/companion.md#toggle-buttons) and makes a PAIR instead — two commands pressing that one button, bound on the `_on` half. `stateVariable` on a pair binds its `_on` half the same way; a pair sent without one whose connections have no verified row has its source [learned](../integrations/companion.md#learning-a-state-source) instead. Answers `{created, skipped}`. An offer with a dot-only state variable name or a command name already in use is skipped, and so is one the rule editor would not save: a page, row or column that is not a whole number in the grid, a command name over 60 characters, or text with a line break in it. Each skip carries its reason in `skipped`, and a pair or toggle is skipped whole. `400` with neither key. Every imported command carries a 3-second cooldown |

A rule's **issues** — see [Needs setup](../automation.md#needs-setup) — are an
array of `{step, index?, key, label, message}`: `step` is `"trigger"`,
`"condition"` or `"action"`; `index` is which condition, present only for that
step; `key` and `label` name the param; `message` is the reason, worded for
display. GET computes them fresh against the current build's registry on every
read — never stored on the rule.

POST and PATCH validate the same way and answer the rule itself with `issues`
attached — the same shape GET's list items carry, not a wrapper — so a script
reading the rule off the response is unaffected (POST is `201`). A submitted
`time.between` condition requires `from` and `to` as 24-hour `HH:MM` strings
(`00:00` through `23:59`). A submitted `time.day-of-week` condition takes
`days` as a comma-separated string of distinct integers from `0` (Sunday)
through `6` (Saturday), with no empty entries. Omit `days` or send `""` to
match every day. Invalid values for these conditions return `400` with an
`{error}` sentence before writing the rule.

Any other save with issues does not fail: it writes the rule with `enabled: false`
regardless of what was asked, and reports why. There are two refusals, both
`409` with `{error, code: "invalid-params", issues}` and nothing written: a
`PATCH` whose *entire* content is turning a rule with issues ON (`{enabled:
true}` and nothing else, which is what the rules list's switch sends), and a
`POST` that creates a rule with issues and asks for `enabled: true`. A rule
already enabled with issues (predates this build, or arrived from a restore) is
untouched by GET, by init, and by any write that does not go through this route
— see [Needs setup](../automation.md#needs-setup) for why that matters.

**Commands** — an automation rule called by name. See
[Companion](../integrations/companion.md#calling-a-command-by-name).

| Method | Path | Purpose |
|--------|------|---------|
| POST | `/api/cues/:name` | Run the command. `:name` is the command's current name or any of its former names (see [When a button is renamed](../integrations/companion.md#when-a-button-is-renamed)); a current name always wins. `200` dispatched — `{ok, detail, outcome}`, where `outcome` is `fired`, `simulated` (also flagged `simulated: true`) or `failed` (`ok: false`; an action that fails is still `200`), plus `state` (`on`, `off` or `unknown`) when the command is half of a pair with a **State variable**, and `{detail: "already on", skipped: true}` when the variable already says what the call asked for and nothing was pressed. From the moment a press is sent until eight seconds after it, the last press is what a repeat is compared against rather than the variable, which lags it: the same state is `{detail: "already on (just pressed)", skipped: true}` and carries no `state`, the opposite presses whatever the variable reads (see [The settle window](../integrations/companion.md#the-settle-window)). `202` confirm required (`?confirm=…`, or `confirm` in a JSON body, to complete), `401` no token (a same-origin browser, such as a Button on a console, needs none and is logged as `console`), `404` unknown, `409` refused with `{error, reason}`. `reason: "button-missing"` means the Companion button it presses is no longer in the export — nothing was pressed; `reason: "integration-offline"` means a built-in's integration is not connected (`pco_advance` while Planning Center is down) — nothing was sent |
| GET / POST | `/api/cues/tokens` | List callers, `{tokens}` (never a hash) / mint one (`{label}` — non-blank single line of at most 80 characters, `400` otherwise). Minting answers `201 {token, secret}`: the secret is returned once and never again |
| DELETE | `/api/cues/tokens/:id` | Revoke one caller. Answers `{ok, tokens}`, or `404` for an id nobody holds |
| GET | `/api/cues/home-assistant.yaml` | The Home Assistant fragment for every command — `text/yaml; charset=utf-8`, not JSON, with `Content-Disposition: attachment; filename="stage_utility.yaml"` so it downloads as a fixed name |
| GET | `/api/cues/manifest` | Every command as JSON, for an integration rather than a pasted config: `{version, server: {name, lanUrl}, switches, buttons}`. `version` goes up on any rule change and is the only thing worth comparing about it. A `switch` is an ON/OFF pair — `{id, name, room, on, off, toggle, state, reason?, settling?, commanded?, stateSource?, available}`, `state` one of `on`, `off`, `unknown`; `stateSource` is the Companion variable the state is read from, or an `app:<source>` such as `app:reaper.recording` for a pair Stage Utility answers for itself — treat it as opaque; `settling: true` with `commanded` (`on`/`off`) means a press was dispatched for that pair in the last eight seconds and `state` may still be from before it — show `commanded`, not `state`; a `button` is a lone command — `{id, name, room, cue, available}`; a command named `<base>_on` or `<base>_off` whose partner does not exist is neither, and is omitted from both lists, exactly as it is from the generated YAML. A switch or button the app ships rather than the operator made carries `builtin: true` (an integration can ignore it), and a switch may carry `tone: "live"` (ON means on air or recording). A command whose Companion button has gone missing, or a built-in whose integration is not connected (`pco_advance` while Planning Center is down; it is offered whenever Planning Center has credentials saved), is listed with `available: false`, never dropped; the connection coming or going moves `version` so a reader refetches, and never changes which commands are listed; a command whose **Home Assistant** switch is off is omitted entirely, and a hidden pair omits both halves rather than exposing them as buttons. `?all=1` lists hidden commands too, each carrying `hiddenFromHome: true`, for the app's own Buttons; an integration must not pass it. Open read; state comes from the same five-second cached read as `/api/cues/states`. Answers `503` rather than an empty list while `automation-rules.json` cannot be read, as do `/api/cues/states` and the YAML, and `?all=1` with them, so the app's own Buttons go too; an integration must treat a failure as "unknown", never as "no commands" ([When a store file cannot be read](../ops/reliability.md#when-a-store-file-cannot-be-read)). Pairs with the [`cues`](#channels) channel |
| GET | `/api/cues/usage` | Where each command is used: `{<cue>: [{viewId, viewName, objectId, label, home}]}`, one entry per Button (`cue-button`) that names it, in every view including Home (`home: true`, `viewId: "home"`) and inside containers. Keyed by what the Button stores, which for a pair is the pair's base. Sorted by command, then view id, then object id. Open read, worked out from `views.json` on each request (no cache); `503` while that file cannot be read, never an empty answer |
| GET | `/api/cues/states` | What each bound ON/OFF pair's device is actually doing: `{ok, checkedAt, states}`, `states` keyed by the pair's base — `{on, off, variable, value, state, reason?, settling?, commanded?}` with `state` one of `on`, `off`, `unknown`. `settling: true` with `commanded` (`on`/`off`) means a press was dispatched for that pair in the last eight seconds and `value` may still be from before it — Companion polls the device on its own interval (see [The settle window](../integrations/companion.md#the-settle-window)); that one variable is re-read every second until it agrees. `ok` is false when any pair is unknown. Open read. Reads the bound sources on demand, in parallel, and serves the whole answer for 5 seconds — a Companion variable (custom, or a module's own), or an `app:<source>` this app answers itself, such as `app:reaper.recording` off the REAPER transport poll; only pairs with a **State variable** are in it, and an install with none reads nothing at all. A pair whose **Home Assistant** switch is off is still here, carrying `hiddenFromHome: true` — the app's own rules page reads this route for every pair's state, and the generated Home Assistant sensor lifts only the bases the YAML listed, which are the shown ones. The [`cues`](#channels) channel drops those rows |

**Companion** — reading the connected Companion's own configuration.

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/companion/buttons` | Every pressable button and the page list (`{ok, buttons, pages, cachedAt}`). Each button carries `page`, `pageId`, `pageName`, `row`, `col`, `label`, `drives`, `actionIds`, and `bg` and `fg` (its own background and text colours as CSS hex, `null` when it has none or Companion holds an expression) — the page's opaque id and the button's sorted action ids are its identity, and survive being renumbered or dragged to another key. `pages` is every page, `{page, name, labelled}`, `labelled` being its buttons that carry a label (0 is an empty page). Icons are not in this list: they are in the page. Answers `200` with `{ok: false, reason}` when Companion is unreachable, so a picker can say which |
| GET | `/api/companion/pages/:n` | One page as a picker draws it: `{ok, page, name, cols, rows, keys}`. `cols` and `rows` are the extent the page uses, never fewer than 8 by 4 (not the declared grid, which Companion sets to 18 by 8 on every page). Each key is `{row, col, kind, label, text, size, halign, valign, vars, bg, fg, icon, pickable, target?}`: `kind` is `button`, `reference` or `page-control`; Disabled style layers are skipped. A broken borrowed-style chain uses the last button it reached. The `label` is the key's text with whitespace collapsed (identity and search), `text` is the text as Companion draws it, line breaks kept, with each `$(label:name)` variable it names replaced by its live value when Companion can answer for it (read on demand, cached briefly, at most 100 distinct variables per page) and left as the raw `$(…)` text when it cannot; `vars` lists those variables as `label:name`, distinct; `size` is Companion's own text size as a percentage of the key's height, `null` for auto-fit; `halign` is `left`, `center`, `right` or `null`, and `valign` is `top`, `center`, `bottom` or `null`; `icon` is a `data:image/` URI or `null` (Companion's own `$(image:…)` names are not images); a `reference` is drawn as the key it points at and carries that key's own `target: {page, row, col}`, which is where a press goes; a page control, an empty key and a reference to nothing are `pickable: false`. `404` for a page Companion does not have; `200` with `{ok: false, reason}` when Companion is unreachable |
| POST | `/api/companion/buttons/refresh` | Drop the five-minute cache, re-read, and re-check every command's button against it. `{ok, buttons, pages, cachedAt, reconcile}`, where `reconcile` is `{applied, failed, superseded}` — `failed` names each command whose new status could not be saved (`{ruleId, label, detail}`), and `superseded` is `true` when a new host or another Refresh read Companion again mid-check, so this one stopped writing. Answers `ok: false` when any status failed to save, or `{ok: false, reason, buttons: [], pages: []}` when Companion could not be read at all |
| GET | `/api/companion/pairs` | The import dialog's whole offer: `{ok, pairs, buttons, customVariables}` — ON/OFF pairs, the labelled buttons that are not half of one, and the names of Companion's custom variables (what a pair's state can be bound to; empty on an install with none) — each offer with its proposed command name (`slug`) and whether that name (or any command's former name) already exists (`exists`). A pair also carries `suggested`, true when its buttons drive a utility device such as a projector or a light and the dialog ticks it by default; single buttons are never suggested. A pair carries `stateSource` (the verified module variable its button drives, or `null`) and `learnable: true` when nothing in the table covers it and its state source will instead be [learned](../integrations/companion.md#learning-a-state-source) from a press. One request, because deciding which buttons are unpaired needs the pairs, and because the two lists share a namespace. Clashing names get a page prefix and, if needed, a leading number. Answers `200` with `{ok: false, reason, pairs: []}` when Companion is unreachable — no `buttons` key |

**ProPresenter & ProdCom**
| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/propresenter/thumbnail?k=…&i=…` | Live slide thumbnail (JPEG proxy; `k` cache-busts per slide in the browser, and `i` picks the ProPresenter instance, the primary when absent or `default`). Sixteen thumbnails are kept, by instance and slide (presentation, arrangement and index, never by `k`), so screens showing one slide share a fetch. `503` when ProPresenter is not connected or has no active slide, `502` when it will not give the image: anything but a `200` carrying a JPEG, PNG, WebP or GIF of at most 4 MB within 5 seconds; never cacheable (`no-store`) |
| GET | `/api/propresenter/status` \| `/api/propresenter/instances` | Latest slide/timer state / every configured instance |
| GET | `/api/prodcom/transcript` | Recent transcript buffer (backfill for a freshly-loaded Captions display). Text that matched a ProdCom keyword marked sensitive is already replaced with asterisks; such a line carries `redactions`, the number of hidden runs. Never gated — a display carries no token |
| GET | `/api/prodcom/transcript/raw` | The same buffer with nothing hidden, for reviewing what a keyword covered up. Token-gated by `STAGE_UTILITY_LOG_TOKEN`, exactly like `/api/log`: unset means open, set means `?token=…` or a `401` |
| POST | `/api/prodcom/transcript/clear` | Empty the buffer everywhere at once |
| GET | `/api/prodcom/channels` | ProdCom's own channel list (id, name, color) — every channel it has, whether or not it has spoken. Backs the Transcription colors panel |

**SPL (Smaart) & rundown**
| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/spl/metrics` | Latest live SPL reading per meter (device/channel) |
| GET | `/api/spl/history/current` | The active service's per-item SPL record (live) |
| GET | `/api/spl/history` | List saved past-service SPL records |
| GET | `/api/spl/history/:key` | One record, by key — the recorder's own live copy when that service is the one currently recording (so a record too new for the persist debounce, or mid resume-rebuild, still answers), else the stored one |
| GET | `/api/spl/history/:key/series?metric=…&bucketSec=5` | The record's raw samples, down-sampled for a chart. `404` when the service has no raw rows |
| GET | `/api/spl/summary` | One row per recording: per Smaart metric, the service-level `leq`, its loudest single reading `max`, and the sample `count`. Either figure may be null; a metric with neither is left out. A recording made before per-metric stats existed is reported under its own `metricKey`, from the per-item fields. What the Trends chart's sound measure plots, so a year of recordings is one request rather than one per service |
| GET | `/api/pco/plan-items` | Ordered plan items + note categories (ServiceCue / SPL Rundown) |
| GET | `/api/pco/checklist` | The active plan's checklist, read from its plan notes, with ticks applied |
| GET | `/api/pco/checklist-sources` | Note categories + team names this service type offers (settings picker). `502` when Planning Center cannot be read for either, never an empty list for it; a failed read is held 30 seconds |
| GET | `/api/pco/calendar?viewId=…[&month=YYYY-MM]` | A month as a six-week grid of days, bucketed in the app time zone and filtered by the view's calendars and tags. Omit `month` for the current one. 400 if `month` is malformed or more than 36 months away; 502 if Planning Center cannot be reached |
| GET | `/api/pco/calendar-sources` | The organisation's calendars and tags (settings picker) |
| POST | `/api/pco/checklist/tick` | `{ key, done }` — tick one row; answers with the whole list. Ticking a key of more than one line or over 1000 characters, or a new tick past the 1000 a plan keeps, is `400`; an untick is never refused |
| POST | `/api/pco/checklist/clear` | Untick every row on the active plan |

**People, attendance, timeline & baptism**
| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/people/count` | Live building occupancy (SenSource) |
| GET | `/api/sensource/locations` \| `/api/sensource/zones` | Pickers for the SenSource config. `502` with the reason when Vea cannot be read |
| GET | `/api/attendance/history` \| `/history/:key` \| `/history/current` | List / one (`null` for a key nothing recorded) / live attendance record. `?summary=1` (or `true`) on the list leaves each finished record's `samples` out, for a page that shows only its stored figures; a record still recording keeps them. `0`, `false` or no `summary` sends them whole, and any other value is `400`. One record answers the recorder's live copy when that service is recording, else the stored one |
| GET | `/api/service-timeline` \| `/:key` \| `/current` | List / one (`null` for a key nothing recorded) / live per-item timing record (`null` with none recording). One record answers the recorder's live copy when that service is recording, else the stored one |
| GET | `/api/obs/status` \| `/api/reaper/status` | Whether that recorder is rolling, and for how long |
| GET | `/api/pvp/status` | ProVideoPlayer layer state — what is on each layer, and how far in |
| GET | `/api/resi/status` \| `/api/youtube/status` | Whether that platform is live, and since when |
| GET | `/api/resi/devices` | The watched Resi encoders and decoders with their latest readings: `{connected, updatedAt, devices, rev}`. `devices` is `null` while nothing is reading them and no history is being recorded, and this request does not start it. See [Device readings](../integrations/resi.md#device-readings) |
| GET | `/api/resi/feeds` | What every encoder and decoder on the Resi account is running, for the [video feeds](../integrations/video-feeds.md#resi-stream) of them: `{account, encoders, decoders, rev}`, each device `{id, site, state, event, stream, format}`. `account` is `off`, `unread` (nothing has asked, and this request does not), `unreachable` or `connected`. `state` is `live`, `off-air`, `stopped-reporting` or `no-stream`. `stream` changes when the device is on another stream, and is not its address |
| GET | `/api/resi/history?minutes=` | What the [Resi history](../integrations/resi.md#history) kept over the last `minutes`, 1 to 43200 (default 15): `{sampleSec, devices: [{id, samples: [{at, mbps, cpu, tempC, memUsed, memTotal, bufferSec, inputPresent, channels}]}], unreadable}`, oldest first. A minute with no reading has no sample. `unreadable` lists the UTC days whose file could not be read |
| GET | `/api/resi/playback?kind=&id=` | Where a browser can play what a device is sending or playing: `{dash, hls}`, each an address on `resi.media` or `null`. `kind` is `encoder` or `decoder`. `404` when no running stream was found for it at the last read. An unwatched device has one only while something names `resi:feeds` |
| GET | `/api/resi/inventory` | Every encoder and decoder on the Resi account, for the settings picker: `{encoders: [{id, name}], decoders: [{id, name}]}`. Asks Resi each time. `502` with the reason when it cannot be read |
| GET | `/api/scores/status` | Followed teams' live scores + the last scoring change |
| GET \| POST | `/api/scores/favourites` | Read / replace the followed teams: `{favourites: [{league, teamId, displayName, abbreviation, logo, color}]}`. `400` when it is not an array, holds more than 100 teams, or an entry has a league this build does not know, a `teamId` that is not 1 to 32 letters, digits, `-` or `_`, a one-line `displayName` over 100 characters or `abbreviation` over 20, a `logo` that is not an `http(s)` URL of at most 500 characters (or `null`), or a `color` that is not `#rrggbb` (or `null`). Other fields are not stored and a team named twice is kept once. A list already stored is read back as it is, and an entry identical to a stored one saves back without being checked again, so an old list the rules now refuse can still be added to; a list already over 100 teams can be saved back or shortened, not lengthened |
| GET | `/api/scores/teams?league=<id>` | One league's teams, for the picker. `400` for an unknown league, `502` when ESPN cannot be read |
| GET | `/api/baptism` \| `/api/baptism/sessions` | Live baptism state / saved sessions (the timer's actions are below) |
| GET | `/api/baptism/lane?serviceKey=<key>` | One service's session lane: each testimony and baptism in real time, from its raw rows (`400` without `serviceKey`) |

**The SPL series**

`GET /api/spl/history/:key/series` reads the service's raw `spl.csv` rows — a
reading per second per metric — and returns them bucketed, because a two-hour
service is thousands of rows per metric and no plot is that wide:

```json
{ "serviceKey": "…", "metric": "SPL A Fast", "metrics": ["LAeq 1", "SPL A Fast"],
  "bucketSec": 5, "buckets": [{ "t": 1789675200000, "max": 94.1, "avg": 88.4 }] }
```

`t` is epoch ms at the bucket's start. `max` is the loudest single reading in
it; `avg` is the bucket's **energy** average (Leq), not an arithmetic mean —
decibels are logarithmic. Both are rounded to two decimal places, which is what
a meter reports. Buckets are anchored to the earliest row, so a service
beginning at 19:47:13 does not open with a part-empty one, and a bucket the
meter said nothing in is absent rather than zero. One bucket is emitted once
however the rows are ordered on disk — rolled files and merged services do not
arrive in time order.

`bucketSec` in the answer may be **wider** than the one asked for: the series is
capped at ~2,000 buckets and the width grows to fit rather than the window being
truncated. `metric` may differ from the one asked for — an unknown metric falls
back to the record's own, then to the first recorded — and `metrics` lists every
metric these rows carry, so a client can offer a switch without a second
request.

`500` means the rows are there and could not be READ — an unreadable directory,
a half-written file. The reason is logged server-side on a `[spl-series]` line;
the History chart says the samples are unavailable rather than falling back.

`404` means the service has **no raw rows at all**: a record from before the raw
layer existed, or one whose archive was pruned. That is not the same as a silent
meter, and the History chart falls back to a per-item step only for the 404.

**Correcting a recording**

A recording is one thing stored in three places — per-item timings, SPL and
attendance — all keyed by the same `serviceKey`. These routes treat it as one
thing. Each edit below (delete, window, recalc, rebuild, item-counted,
item-times, merge), and `POST /api/baptism/rebuild`, waits its turn behind another
one and behind an [archive export or import](../data-archive.md#export-and-import),
for up to four minutes, so allow a request five. It answers `409`, and is not
applied, when the wait runs out or a write to a raw file has not answered for 30
seconds.

| Method | Path | Purpose |
|--------|------|---------|
| DELETE | `/api/service-timeline/:key` \| `/api/attendance/history/:key` \| `/api/spl/history/:key` | Delete the recording. Any of the three deletes **all three**; the response is `{ deleted, records }` naming what was removed |
| GET | `/api/history/live?serviceKey=<key>` | Read-only (`400` without `serviceKey`): `{ live }`, whether any recorder is actively writing this key right now — the check `assertNotLive` refuses on first (it also refuses a record still open with no live item lately, which reads `false` here: see below) for the routes in this section that edit a recording (not every route here checks it — milestones and `/api/log/client` never do, and Reset pacing requires the opposite, a LIVE service). A client asks this before offering an action the server would otherwise 409, rather than guessing from a record it already holds |
| POST | `/api/history/window` | Move a recording's start/end, trimming items and samples outside it: `{serviceKey, startedAt?, endedAt?, trim?}`, ISO date-and-time strings, stored as the instant in UTC (`2026-09-17T15:10:00-05:00` is stored as `2026-09-17T20:10:00.000Z`), one with no zone read in the app time zone; an absent stamp is left as it is. An edit that would delete any timeline item, SPL item, attendance sample or item time correction is refused with `409` and `{ error, code: "trims-data" }`, the message naming what would go, and nothing changes; send it again with `trim: true` to apply it. When another change or an import had its turn since that refusal (or, with none, since the request arrived), it is refused again with what would go now. `400` without a string `serviceKey`, for a stamp that is not a time, or for an end not after the start (`code: "invalid-window"`); `404` when the service has no recording. Answers `{ok: true}` (see the note on `taperNotResumed` below) |
| POST | `/api/history/recalc` | Re-derive attendance aggregates from the stored samples: `{serviceKey}`. `404` when the service has no attendance recording. Answers `{ok: true}` |
| POST | `/api/history/rebuild` | Recompute the timing, SPL, attendance and baptism summaries for `serviceKey` from the [raw rows](../data-archive.md). Answers `{ timeline, spl, attendance, baptism, baptismDetail?, failed, gapRepair, itemTimeEditsRemoved }`, each of the first four `{ rebuilt, items, missing }`, `itemTimeEditsRemoved` the item time corrections the rebuilt timeline no longer takes and left out, each `{run, item, startedAt?, endedAt?}` (empty when none), and `gapRepair` what the boot repair's rule then did to a gap a boot-time close left (`none`, `repaired`, `left`, `waiting` while an attendance record cannot be read, or `failed`; see [What gets recorded](../features/attendance-and-history.md#what-gets-recorded)); `409` while the service is recording, while its record is still open with no live item lately, or when there are no raw rows at all — each carries a body of `{ error, code }`, `code` being `"live"`, `"recording-open"` and `"no-raw-rows"` (see `/api/baptism/rebuild` below and the notes after the History routes) — `500` for any other failure (no detail in the body — the reason is on the server's own log) |
| POST | `/api/history/item-counted` | Override whether one item counts toward the service timers: `{serviceKey, itemId, counted}`. `404` when the service has no recording, or the item is not in it. Answers `{ok: true}` |
| POST | `/api/history/item-times` | Correct one run of one item's recorded start/end. `{ serviceKey, itemId, sequence, startedAt?, endedAt? }` — ISO date-and-time strings, stored as the instant in UTC, one with no zone read in the app time zone, `null` clears that override, an absent field leaves it alone. Answers the updated record with the correction applied |
| POST | `/api/history/merge` | Merge `sourceKey` into `targetKey` and delete the source, raw samples included. Answers `{ok: true, …}` with what each of the three stores did, and `readersNotTold`: rows recorded for either service while the merge held its folder are written when it lets them through, and a reader that could not be told of them (the Baptisms lane's redraw) is listed as `"<folder> (<source>)"`, an empty list when every reader was told. The merge itself succeeded either way; a page showing the service may be out of date until it is reloaded. It also names the item time corrections it did not keep: `itemTimeEditsDropped`: the source's item time corrections it did not apply, `[{serviceKey, runs, corrections}]` under the target's key as the import names them, each correction `{run, item, startedAt?, endedAt?}` (its `itemId#sequence`, the item's title, and the times it set as stored) so it can be entered again (empty when none); and `ownItemTimeEditsDropped`, the same for the target's own corrections the merged record could not keep (no run in it, or no longer inside its window or span). `400` when the two keys are the same or one is empty, `404` when `targetKey` names no recording or `sourceKey` has nothing to merge. `archivesMoved` is whether this run moved raw samples: false when one side has no service date, or a stopped merge run again found them all moved already. A merge that stops part-way through the raw samples answers `500` with `{ error, code: "merge-stopped-part-way", moved, inBoth, notMoved, cause }`: the sentence names both services by key, which kinds have all moved with this run and which have a file still to move (`notMoved`, though some of their files may have moved), then the cause; `moved` and `notMoved` name the kinds (`spl`, `attendance`, `events`, `baptism`), `inBoth` is always empty, and `cause` is the failure's own sentence alone, for a page that says the rest in its own names for the two services. The same request again finishes it. Until then a delete, `rebuild`, `POST /api/baptism/rebuild` and any other merge of either service answer `409` with what to finish first, and why the last try stopped. `409` too when every row of one of the source's files is in the target already, or the target has no file number left; `404` naming the target when the source has already been merged; `503` to all of these while `history-merges.json` cannot be read, until a restart ([A merge that stopped part-way](../data-archive.md#a-merge-that-stopped-part-way)). None of these refusals changes anything. A `[history]` line says the same (see [Data archive](../data-archive.md)). One that stops before anything moved answers as any failed write does. A record that cannot be written stops the merge there with a `500` whose message names the records that had already merged; the `[history-edit]` log line has the cause |
| POST | `/api/log/client` | `{ tag, message }` — one line onto the server log, so a browser-side failure reaches [`/log`](../ops/updates-and-logs.md). `tag` is a short lower-case word (`history`), written as `[history] …` at `warn`. Both fields are scrubbed, the message is cut at 300 characters, a bad `tag` or a blank `message` is `400`, a success answers `{ok: true}`, and a client is cut off after ten lines a minute with `429` — the cut-off writes one line of its own, so a throttled browser does not read as one that stopped failing |
| GET | `/api/history/milestones` | The operator's dated marks for the Trends chart |
| POST | `/api/history/milestones` | Add or replace one. `{ date, label, serviceTypeId? }`, plus `id` to replace. `400` with the reason for a `date` that is not a real `YYYY-MM-DD` day, a blank, over-60-character or multi-line `label`, an `id` that is not 1–64 letters, digits, `-` or `_`, or a `serviceTypeId` nothing has recorded — each would store a mark nobody would ever see. Answers the whole list |
| DELETE | `/api/history/milestones/:id` | Remove one. Answers the whole list, or `404` when there is no such id |
| GET | `/api/history/trends-prefs` | The Trends card's organisation setting, the snapshot `trends:prefs` also carries: `{rev, soundMetric}`. `soundMetric` is the Smaart metric the Sound measure plots (`"LAeq 2"`), or null when nobody has chosen and the card uses its default |
| POST | `/api/history/trends-prefs` | Choose it: `{soundMetric}`, a metric name of 1-48 letters, digits, spaces and `. _ + ( ) / -` that starts with a letter or digit, or `null` to go back to the default. `400` with the reason for anything else, including a body with no `soundMetric`. Shared by every browser, and part of a configuration backup. A choice already in force writes and broadcasts nothing |
| POST | `/api/service-timeline/current/reset-pacing` | Reset the Service pacing readout on the LIVE record: items that started before now stop counting toward it. 409 if no service is recording |

Two things to know:

- **A service that is recording right now cannot be edited or deleted** — these
  answer `409`. That includes the attendance record of the arrival ramp before
  the service starts, which is sampled with nothing yet live. The recorder holds the same record and would write its own copy
  back over any change, and releasing it only makes the next live tick start a
  fresh empty record in its place. Correcting a recording is a post-hoc repair.
  A record still open with no live item in ten minutes is refused too, with
  `code: "recording-open"` (a service actively recording answers `code: "live"`)
  and a sentence that names the cause: Planning Center switched off, no
  plan selected, Planning Center not answering, or none of those (the last says
  to restart). A tick that closes the record clears the first three; after a
  restart History allows the edit, and a service still running in Planning
  Center then records as a new recording. `GET /api/history/live` answers
  `false` for such a record.
  A service whose record a recorder could not save yet is refused the same way,
  with `code: "unsaved"`, until the retried save lands: see
  [When a recorded service cannot be saved](../ops/reliability.md#when-a-recorded-service-cannot-be-saved).
- **An item time correction is an overlay.** The recorded stamps are never
  rewritten: the edit is stored on the record as `itemTimeEdits` and applied to
  `startedAt`, `endedAt` and `actualDurationSec` on every read, so a rebuild from
  the raw rows cannot undo it and clearing it restores what the recorder saw. An
  edited item carries `editedFrom` with the recorded values. `400` if the end is
  not after the start or either time falls outside the recording's own window.
  Neighbouring items are not moved. A merge carries each correction onto its
  item's new place, a source's correction of a run the target also recorded
  onto the target's run when the two runs overlap in time and the edit route
  would take it on the merged record (see
  [Editing a recording in History](../data-archive.md#editing-a-recording-in-history)).
  One it does not apply is named on a `[history]` line.
- **Deleting a recording keeps its raw samples.** The
  [data archive](../data-archive.md) is the source of truth the records are
  derived from; removing it is a separate, irreversible decision. A merge does
  move the raw samples, because otherwise a later rebuild would undo the merge.

**ServiceCue**
| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/servicecue/rundown?serviceTypeId=…[&planId=]` | Resolved rundown (items, the service type's note categories and item colors, service times, timezone). With no `planId`: the app's plan for the active service type, else the nearest upcoming one. `isDefaultPlan` says whether the plan returned is that one |
| GET / POST | `/api/servicecue/layouts` | List / save global layouts. `POST` takes `{layouts: [...]}`, every entry with a text `id` and `name`, and answers the list as stored (a field a layout does not have is dropped, on a `[servicecue]` line naming it), with the `slug` the server gave each layout (a `slug` in the request is ignored; see [layouts](../features/servicecue-and-baptisms.md#layouts)). `400` `{error}` with the reason for a malformed list (a field of the wrong type), for a value the save adds or changes past a limit (an id, name or slug over 200 characters, a column or accent over 500, more than 200 columns, or a save that makes the list longer than 200), or for a name or id that is blank, "All columns", another layout's ignoring case and punctuation, or held by a stored layout this build cannot read, or for an id two layouts in the list share; nothing is saved. A value already stored saves back as it is, whatever its length, and so does an id already stored on two layouts |
| GET / POST | `/api/servicecue/config` | Get / set which service types show on the landing page: `{serviceTypeIds}`, at most 200 Planning Center ids (1 to 20 digits; a repeat is stored once). `400` otherwise, and nothing is saved |
| GET | `/api/servicecue/note-categories?serviceTypeId=…` | A service type's note categories, as the Category roles section and the layout preview read them |
| GET / POST | `/api/servicecue/roles` | List / save [category roles](../features/servicecue-and-baptisms.md#category-roles): `{roles}`, each with a text `id` and `name` and a list of text `members`. Every `id` is non-empty and differs from the others' (layouts name roles by id); an id already stored on two roles saves back as it is. For what the save adds or changes: at most 500 roles, an `id` of at most 200 characters, a `name` and each member of at most 500, at most 200 members. `400` otherwise, and nothing is saved; a role already stored saves back as it is |
| POST | `/api/servicecue/roles/seed` | One role per note category on a service type that no role covers, `{serviceTypeId}`; answers with every role. Adds only; never rewrites a role you have. **Make a role for each** calls it once per landing-page type, one at a time. Each call writes a `[servicecue]` line: the roles made, or why none were (Planning Center not connected included). A Planning Center read that fails is a `502` with a `[pco]` line, or a `400` for an id that is not a Planning Center id |
| GET | `/api/servicecue/publish` | The [public link](../features/servicecue-and-baptisms.md#on-the-web): `{enabled, url, token, status, deploy, generating}`. `url` is the page's origin. `token` is `"••••"` when one is stored for that address and `""` when none is; the token itself is never returned. `status` is `{enabled, state, lastSentAt, lastError, sourceProblem, counts: {types, plans, layouts}, now}`: `state` is `"off"`, `"publishing"` or `"problem"`, `lastSentAt` the last request the page accepted (epoch ms, `null` before the first), `counts.plans` the upcoming plans, `now` the server's clock when it was built, `lastError` is `{kind, status?, message}` while `state` is `"problem"` and `null` otherwise, and `sourceProblem` is `{message}` while a Planning Center read for the page failed the last time it ran (`null` while it works, while publishing is off, and while Planning Center is not connected). `sourceProblem` does not change `state`: the page is still reached. `kind` is one of `auth`, `blocked`, `limited`, `no-token`, `server`, `rejected`, `redirect`, `unreachable`, `intercepted` (a certificate this server would not trust, as a firewall or web filter that intercepts TLS presents), `protocol`, `config`. `deploy` is how keeping the page itself up to date stands: `{state, accountId, token, bundle, noBundle, runningVersion, page, files, waitingFor, waitingUntil, liveReasons, error, now}`. `state` is `"off"` (no Cloudflare API token for this page), `"unchecked"` (a token, and the page's build not read yet), `"current"`, `"updating"`, `"waiting"` (a service is under way, the service window around one is open, or the live state is not known yet after a restart: `waitingFor` is `"live"`, `"window"` or `"unknown"` while waiting, `null` otherwise, and `waitingUntil` the epoch ms the window closes while it is `"window"`, `null` otherwise), `"failed"`, `"newer"` (the page was deployed from a newer version than `runningVersion`, and is left alone), `"other-build"` (deployed from `runningVersion` by another build, and left alone) or `"no-bundle"` (this build carries no copy of the page, or its bundle failed: `noBundle` says why). `accountId` is the Cloudflare account ID and `token` is `"••••"` when an API token is stored for this page's address and `""` when none is, the token never being returned. `bundle` is `{build, version}` of the copy this build carries and `page` is `{build, version, at}` of what the page serves (`version` is `null` for a page deployed by hand; a version made by setting a secret on the Worker, such as **Generate new token**, is read as the build it runs, and `at` is when that build went live). `liveReasons` is what updating the page now would interrupt, as `GET /api/update/lock` names it (`["A PCO service is live", "SPL is recording"]`), read with this status, or `null` when no service is under way. `files` is `{uploaded, held}`: the files the last deploy uploaded (the number to upload while `state` is `"updating"`) and the files Cloudflare already held. `error` is `{message, code, status, step, at, refused, retryAt, unsure?}` for the last failure, with Cloudflare's own error code and words (`retryAt` is `null` once `refused`, a `401` or `403`, which is not tried again until the token changes; `unsure` is `true` when the deploy got no answer and what Cloudflare holds could not be read either, so the page may have taken it, and absent otherwise) |
| POST | `/api/servicecue/publish` | `{enabled?, url?, token?}`; a field left out is left alone. `url` must be `https://` (`http://` for `localhost` and `127.0.0.1` only when the server runs with `STAGE_UTILITY_PUBLISH_ALLOW_LOCAL=1`), and is kept as its origin. The token is stored encrypted with that address, has to be 32 or more printable ASCII characters with no space, and is never read back for another address: a `url` that differs from the saved one, in a request with no `token`, clears it. A token with no address, a request that would leave publishing on without both, or a token or address the rules refuse is `400` naming the rule and changes nothing. Clearing the `url` switches publishing off. A `token` of `"••••"` means "leave it". Saves are applied one at a time. Switching off, or moving to another address, asks the old page to drop what it was sent, and the answer carries `dropped: {ok: true}` or `{ok: false, message}`. Moving to another address, or clearing it, also removes the Cloudflare account ID and API token saved for the old one, and the answer then carries `deployRemoved: true`. `503` with `{error}`, changing nothing, while a config restore is landing. Answers the same shape as `GET`. Saving another address also moves every published [stage plots](../features/stageplots.md#publishing) venue to it under a new link, and removes the old links from the old page with its token, in the background; what that could not do is `notice` on `GET /api/stageplots`. |
| POST | `/api/servicecue/publish/test` | `{url?, token?}`. Asks the page for its status and answers `200` either way: `{ok: true, message}` naming how many documents and images it holds, or `{ok: false, kind, status?, message}` with the `kind`s of `lastError`. `config` is an address or token that was never sent, a saved token the publishing rules refuse included. With neither field it tests the saved address with the saved token, which is only ever sent to the address it was saved with: testing another `url` needs a `token` in the request |
| POST | `/api/servicecue/publish/deploy-credentials` | `{accountId?, token?}`: the Cloudflare account ID (32 hex digits) and API token the server [keeps the page up to date](../ops/servicecue-on-the-web.md#keeping-it-up-to-date) with, saved encrypted for the page's address (`400` when none is set) and never returned. A field left out is left alone, a `token` of `"••••"` means "leave it", an `accountId` sent alone changes the account and keeps the token, a token with no account (or the reverse) is `400`. A `token` of `""`, or an `accountId` of `""`, clears both: updating the page from this server stops. Changing the page address with `POST /api/servicecue/publish` drops them. Answers the same shape as `GET /api/servicecue/publish` |
| POST | `/api/servicecue/publish/generate-token` | No body. "Generate new token": makes a publishing token (32 random bytes), sets it as the page Worker's `PUBLISH_TOKEN` with the saved Cloudflare credentials, asks the page's status with it up to five times over about 30 s, and saves it for the page's address once the page takes it. The token is never returned. Answers the publish `GET` shape with `generate`, the outcome: `200` `{kind: "ok", at}`; `400` `no-address` (no page address) or `no-cloudflare` (no Cloudflare credentials for it); `409` `busy` (one is under way) or `no-bundle` (this build has no copy of the page, which names the Worker); `503` `restoring` (a config restore is landing); `502` `refused` (Cloudflare refused the API token, `401` or `403`) or `cloudflare` (any other Cloudflare failure), each with `message`, `step`, Cloudflare's `code`, the HTTP `status` and `unsure` (`true` when Cloudflare gave no answer or a `5xx`, so it may have set it), and nothing else changed; `502` `not-accepted` (`tries`, `afterSec`, and `reached`, `false` when no try got an answer: set on the Worker, not taken by the page, not saved, so publishing stops); `500` `save-failed` (`reason`: the page took it, and saving it failed twice or a config restore began, so publishing stops). Every refusal also carries `error` and `code` (the `kind`). While one runs, the `GET` answer's `generating` is `{step, tries}` (`step` `"secret"`, `"check"` or `"save"`), and `null` otherwise. One at a time with the other settings writes |
| POST | `/api/servicecue/publish/deploy` | `{confirmDowngrade?, override?}`: "Update the page now". One deploy at a time: a request during one joins it. Answers the publish `GET` shape when the page was deployed (with `serviceState: "unknown"` added when it went ahead on this request with the live state unknown, as after a restart or with Planning Center unreachable; a service under way is gone ahead of only with `override`), with `already: "current"` added when it already was this build and nothing was uploaded; one request in a minute deploys, and another answers `429` with `code: "too-soon"` and a `Retry-After`. `400` `{error, code: "no-token"}` with no credentials; `409` with `code` `"no-bundle"` (this build has no copy of the page), `"service-live"` (a service is under way, as `GET /api/update/lock` reports it, with its `reasons`; `{"override": true}` deploys anyway, as `POST /api/update/apply` does, and is logged; the service window alone does not refuse), `"newer"` (the page was deployed from a newer version, with `pageVersion` and `runningVersion`) or `"other-build"` (the same version, another build, with `pageBuild` and `pageVersion`); a body of `{"confirmDowngrade": true}` replaces a page left alone; `502` with `code: "failed"` and Cloudflare's words, and an `error` that ends "It is unchanged.", or "Whether the page took it is not known." with `deploy.error.unsure: true` when the upload got no answer and what Cloudflare holds could not be read to tell. Every refusal carries `deploy`, the status above |

Requests to `/api/scriptview/…` answer `308` with the same path and query under
`/api/servicecue/…`, keeping the method and body, so a script written against the
old paths still works once its client follows redirects.

The routes above, the live state and the live position are also what the **public**
ServiceCue page asks a Cloudflare Worker for, and what a server sends out to it:
[ServiceCue publishing protocol](servicecue-publishing.md). Those are the Worker's
routes, not this server's.

**Patch sheet** — see [Patch sheet](../patch-sheet/README.md).

| Method | Path | Purpose |
|--------|------|---------|
| GET / POST | `/api/patch` | The whole patch file (the seed sheets when there is no `patch.json`, or it was damaged and set aside; `503` while it exists and cannot be read) / replace it with `{file, base}`. `base` is the `updatedAt` of the file the page loaded; when the stored file is newer the save is `409` with code `stale` and the stored `updatedAt`, logged on `[patch]`, and writes nothing. A save with no `base` (a client that predates the field, or one that leaves it out) is not checked, said on `[patch]` once a run; a `base` that is not text is `400`. A save whose variants, overrides, assignments or endpoints are not the shape the editor writes (an override that is not an object, a null where a list or object belongs, an endpoint's label, console channel, mic, feed type, notes, owner or rack id that is neither text nor a number, which reads as its digits) is `400` naming the first, logged on `[patch]`, and saves nothing, and so is a save that gives two sheets one name where the stored file did not (a name the stored file already repeats is saved as it is, logged on `[patch]` once); a `patch.json` already holding one is read without it, each value left out logged on `[patch]` once. A save writes each linked stage plot point's last name and colour from the devices it holds; if that step fails the patch is still saved and announced and the answer is `500` with code `plot-links-not-updated`, logged on `[patch]`, and the next save retries it, devices the failed save removed included (the server remembers them until it restarts) |
| GET | `/api/patch/export?sheetId=…&format=csv\|xlsx[&variantId=&includeUnused=1&planId=&serviceTypeId=]` | One sheet as a file. Unknown sheet, variant or format is `400`. `503` while `patch.json` cannot be read, or was damaged and set aside and nothing has been saved over it: the seed sheets are not this install's patch, so no file is made (a file that does not exist is an unset-up patch, and exports as the seed sheet) |
| POST | `/api/patch/parse-xlsx` | Read a spreadsheet into `{headers, rows}` for the import mapper. Writes nothing. Reads the first sheet only. A file over 5 MB, one whose parts unpack past 8 MB (counted as they unpack, not as the zip declares), or that holds parts its index does not list, a first sheet reaching past 5,000 rows, 100 columns or 100,000 cells (by the farthest cell holding something; empty rows and cells do not count), more than 4 MB of text, 100,000 shared strings or 64,000 cell styles, more than 100,000 cells holding something, a tag with more than 64 attributes or nested more than 64 deep, or one part named for two jobs (the sheet and its shared strings, say), is `400` naming the limit and what to do, logged on `[patch]`; a file that cannot be read is `400` too |

**Baptisms** — the timer's actions are one `POST` each under `/api/baptism/`,
and each returns the new timer state: `start`, `baptized`, `start-baptisms`,
`next`, `advance`, `undo`, `finish`, `pause`, `resume`, `reset`,
`dismiss-save-error` (clears the note a failed session save leaves), and `mode`
(`{mode: "grouped"|"per-person"}`; anything else is `400` and the mode stays). `advance` dispatches to whichever action is
legal for the timer's current phase — meant for a caller (an automation,
Companion) that should not have to track phase to drive the timer forward. The
operator panel itself calls it only while armed ("First person in"); once a
phase is running the panel already knows which specific action applies and
calls that one directly. `GET` and `POST /api/baptism/triggers` read
and set which plan items start each phase, for one plan: `?planId=…` on the read, and
`{planId, testimonyItemId, baptismItemId}` on the write (`planId` may also come in the
query; `400` when it is in neither). The read answers what is stored for that plan, or
`{}`. `DELETE /api/baptism/sessions/:id` removes one saved session and answers
`{deleted}`.

`GET /api/baptism/lane?serviceKey=<key>` answers `{ spans }`, each
`{ kind: "testimony"|"baptism", person, startedAt, endedAt }`, oldest first,
derived from the service's `baptism.csv`. A span is one run of one clock: a pause
splits a testimony in two, and the stretches between spans — the armed wait, a
pause, a press that was undone — are time nobody was timed for. The last span's
`endedAt` is `null` while its clock is still running. A session reset before it
finished is not in the lane, because it was never recorded. `{ spans: [] }` for a
service with no baptism archive; a `500` when the archive exists and cannot be
read.

`POST /api/baptism/rebuild` takes `{ serviceKey }` rather than acting on the
live timer: it replays that service's `baptism.csv` and MERGES the result into
the stored sessions, never replacing them — see
[Baptisms are merged, never replaced](../data-archive.md#baptisms-are-merged-never-replaced).
Answers `{ rows, sessions, updated, added, unchanged, newer, disagreeing,
invalid, kept, full, restoredIds }` — see
[Baptisms are merged, never replaced](../data-archive.md#baptisms-are-merged-never-replaced)
for what each of the eight outcome categories means; `restoredIds` names the
sessions this call actually added or updated. `400` for a body
with no `serviceKey`; `409` while that service is recording (`"live"`) or its
record is still open with no live item lately (`"recording-open"`), and a
DIFFERENT `409` when it has no `baptism.csv` at all (a session recorded before
the raw layer existed has a timeline record but none) — each carries a body of
`{ error, code }`, `code` being `"live"`, `"recording-open"` or
`"no-raw-rows"`, since a client cannot tell 409s apart by status alone;
`500` for any other failure, with no detail in the body. `/api/history/rebuild`
runs the same merge as its own baptism leg, and its 409s carry the same
`code` (see below), since both routes throw the same errors through the
same dispatcher.

A window, recalculate, rebuild, item-counted or item-times edit made while the
service is in its attendance taper hands the record back to the recorder when it
ends (see [Ramp and taper](../features/attendance-and-history.md#ramp-and-taper)).
If the edit saved but that failed, it answers its usual `200` body with one more
field, `taperNotResumed`: a sentence saying the change was saved and the people
count is not sampled for the rest of the window. Absent otherwise.

**Updates, backup and the archive** — see
[Updates and logs](../ops/updates-and-logs.md) and
[Data archive](../data-archive.md).

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/update/status` \| `/api/update/notices` | Where the updater is (`lastResult.log`, the tail of the last run's output, with file paths and any user and password in a URL taken out (through the last `@` of the URL's word, or of a later word on the line that a host follows, so an address in its path or query, or later on its line, goes too: the scrub removes too much rather than too little), and, when the scripts cut it, without a first partial line that could be the end of a credential); `lastResult.untried: true` when the run changed nothing because it could not read or download (a checkout's `git fetch`, a one-line install's release, archive or checksum read, a Homebrew tap refresh, a tap with nothing newer), which holds nothing; when the last update started here failed, on any install kind, `failedUpdate: {tag, failedAt, dismissed, unfinished?, halfInstalled?}` names the release (`unfinished: true` when the run left no result: `failedAt` is then when it started) (`halfInstalled: {pagesFrom, unsure?}` when the server restarted onto that release's code before its build finished, so the pages are still `pagesFrom`'s build; `unsure: true` when the build record could not be read, so they only may be), which the schedule does not apply again ([After an update fails](../ops/updates-and-logs.md#after-an-update-fails)); `unpublishedTag`, the newest tag on the track, newer than what runs, that GitHub lists no published release for (not offered); while a check cannot be completed, `checkIncomplete: {since, lastCompleteAt, cause, status?}` (`lastCompleteAt` null when no check has completed since start; `cause` is `no-answer`, `error` with its `status` code, `rate-limit` or `unreadable` from GitHub, `fetch` for the fetch of the tags, `tags` for listing them, or `check`), during which nothing unconfirmed is offered and the schedule applies nothing; `autoApplyBlocked: {why, tag?}` whenever the updater holds the schedule, on every install kind, `why` being `failed` or `restart` (with the release's `tag`), `check`, `record`, `setaside`, `unreadable` or `unwritable` (with the record's `file` and the OS `error`), `orphan` or `build` (a checkout's build record unreadable) ([When automatic updates wait](../ops/updates-and-logs.md#when-automatic-updates-wait)) / `{justUpdated}`, the notice waiting to be shown (`null` once dismissed, or once the update it names failed or stalled; a notice for a version other than the one running is discarded, with an `[updater]` log line, and never returned) |
| POST | `/api/update/check` | Ask now. Unlike the scheduled check, this always reports. One check runs at a time: asked while one runs (the hourly one included), it answers that check's result |
| POST | `/api/update/apply` \| `/api/update/track` | Install / switch tracks (`{branch: "main" \| "beta"}`; `400` without a string `branch`). Either takes `{override: true}`, below |
| GET | `/api/update/lock` | `{active, reasons}` — why an update would be refused right now: a service under way, or, with Planning Center set up, a service state not yet known (`"A PCO service, if one is live (Planning Center's service times or live state have not been read since the server started, or a read of them is failing)"`) |
| GET | `/api/update/may-restart` | `{mayRestart, reasons}`: asked by an update script just before it restarts the server, whatever time it is. `mayRestart` is `false` exactly when `GET /api/update/lock` is `active`, with the same `reasons`; a held restart is logged on `[updater]`, and the script leaves the new build installed with a restart pending |
| POST | `/api/update/exit-for-update` | The update script asking the server to stop for its restart, so the way out ([Stopping and restarting](../ops/reliability.md#stopping-and-restarting)) runs instead of a forced kill. Answers only a request whose socket is on this machine's loopback address (no header counts, and the machine's LAN address is refused), during this server's own update run, carrying that run's token in the `X-Stage-Update-Token` header. The token is made when the update starts, handed to the script in its environment, kept in memory only and good for one request. `{exiting: true}`, then the server exits as a restart does. A refusal is `{error, reason}`: 403 with `reason` `not-local` (another machine) or `bad-token` (a missing, wrong or spent token); 409 with `no-update` (no update is running) or `restart-held` (the [update lock](../ops/updates-and-logs.md#the-update-lock) holds). The scripts leave the restart pending only for `restart-held`. Only a script that asks is given a token: a Homebrew update's never is. Each refusal is logged on `[updater]` |
| GET | `/api/update/release-notes` | The running release's notes, for What's new. Always `200`. Found: `{ok: true, version, releaseUrl, source, notes, lines, intro}`, where `source` is `kept` (the notes kept after a Dismiss or an earlier fetch), `notice` (the post-update notice not yet dismissed) or `fetched` (the GitHub release for the running tag, read now and kept), and `keepFailed` (a reason) appears when fetched notes could not be kept, so the next read fetches again. Never the release an update would install. Not found: `{ok: false, version, releaseUrl, reason}`, the reason also logged on `[updater]`; a release whose notes list no changes answers this way too. Reading never dismisses or brings back the post-update dialog |
| POST | `/api/update/failed/dismiss` | Hide the failed-update notice (`failedUpdate.dismissed` becomes `true`); the release stays offered, and the schedule still does not apply it. Answers the update status |
| POST | `/api/update/notices/dismiss` \| `/api/update/restart` \| `/api/update/auto` | Dismiss the post-update dialog (`{ok: true}`); its notes stay for What's new / restart (takes `{override: true}`, below; the reply is the update status, plus `relaunchFailure` when this server could not arrange its own relaunch on launchd) / set the automatic-update mode and window (see Settings above) |
| GET | `/api/config/export` | The config snapshot as a download, `stage-utility-config-<date>.json`, the date in the app time zone. Credentials are excluded; each published stage plot's secret link is included. `503` naming the file when a config file cannot be read or does not parse: a backup never leaves a store out. `409` while a restore is landing, when it would read some files from before the restore and some from after, and from a restore that lands until the server restarts |
| POST | `/api/config/import` | Apply a snapshot (the bundle itself, or `{bundle, replacesOriginal?, override?}`), then **restart**; `409 locked` while a service is under way (below), and `409` with an `error` (no `locked`) while another restore or recall is landing, or has landed and the server is about to restart, or while a server that has just started is still reading Planning Center, or while a backup is being written (automatic or **Back up now**; the restore does not wait for it, as its destination may never answer), changing nothing: one lands at a time. This server keeps its own `serverId` and screen bindings unless `replacesOriginal` is `true` in the `{bundle}` wrapper; any other value, and a bare bundle whatever it carries, keeps them ([Restoring a config snapshot](../ops/reliability.md#restoring-a-config-snapshot)). Every file and image is checked first, with the rules its settings routes apply on a save; if any fails, the reply is `400` with `error` naming each and the reason, and nothing is written or cleared ([Restoring a config snapshot](../ops/reliability.md#restoring-a-config-snapshot)). A write that fails is `503`, and so is a config file on disk that cannot be read, to see where a stored credential was entered for or before it is replaced (the file and the error named; nothing changed): before any file was replaced nothing changed; after, every file already replaced is put back byte for byte, every file the restore created removed and every credential it cleared put back, and `error` says which, naming any file it could not put back by what that file holds, and any credential that stays cleared because its file was not put back as it was, or the put-back could not be written. A credential field saved again while the restore ran is kept as saved, not put back over (the credential's other fields still go back), and `error` names the credential and field as kept. A snapshot carries no credentials, so once every file is written beside its place, and before any is put in place, the restore clears each stored one it would send to a new address (an integration, a wireless connection or a pull feed moved, removed, or turned into another kind, or a Spectera connection whose remembered certificate the bundle replaces with one for a different key, or gives one it did not have), logged on `[config-snapshot]`. A Spectera connection the bundle carries with no certificate at the same address keeps the one this server remembers, and its password. The reply is `{ok, applied, restarting}`, plus `relaunchFailure` (a reason) when this server could not arrange its own relaunch on launchd, and `leftOut` when the restore left a view out whole: a list holding one sentence that names every view it left out (the first five, then a count), such as `Left out view "Name": this version does not know its kind. It is still in the backup file.` or `Left out 7 views this version does not know: "A", "B", "C", "D", "E" and 2 more. They are still in the backup file.`; `kept` when it restored an entry as it is that its store keeps aside and nothing reads (an OSC target with no config, a null rule; [An entry a store cannot use](../ops/reliability.md#an-entry-a-store-cannot-use)): a list holding one sentence per file, such as `osc-targets.json: kept as it is, and read by nothing until it is fixed or removed: entry 2 (id "…", "Lectern"): no config.`, apart from `leftOut` since nothing was left out; and `credentialsCleared` when it cleared a stored credential that can be entered again: `[{name, reason}]`, `name` as its `[config-snapshot]` line says it (`OBS Studio`, `Sennheiser Spectera connection "Base 1"`, `video feed "Lobby"`) and `reason` why it was cleared: `moved` (its address changed, or a new pull feed took its slot), `unreadable` (the live file that placed it did not parse) or `certificate` (a Spectera connection kept its address and the certificate it requires changed); never a value. One whose connection or feed the restore removed, or turned into another kind, is left off: there is nothing to enter it in |
| GET / POST | `/api/config/snapshots` | List / save a named snapshot on this machine (`{name}`, one line of at most 100 characters, or `400`; saving answers `201`, `409` once 50 are saved, or while a restore is landing or the server is restarting after one, or `503` naming a config file that cannot be read or does not parse). Each is `{id, name, createdAt, appVersion, fileCount, serverId, carriesScreens, carriesBindings}`: `serverId` is the id of the server it was saved on, or `null`, and the two booleans say whether it holds `settings.json` and `kiosk-devices.json`. A file in the snapshots folder that cannot be read, does not parse or has no creation date is left out of the list and named on `[config-snapshot]` |
| POST / DELETE | `/api/config/snapshots/:id/recall` \| `/api/config/snapshots/:id` | Apply one (then restart, with the same reply as an import, the same `409 locked` unless `{override: true}`, and the same `409` while a restore is landing or a backup is being written; an optional `{replacesOriginal: true}` body takes its server id, as for an import) / delete one (`404` for an id that names no snapshot, a malformed one included). A snapshot whose file is not valid JSON, or cannot be read (permissions, a disk fault), answers `503` naming it and changes nothing, and the cause is on `[config-snapshot]` in the log |
| GET / POST | `/api/backup/schedule` | The automatic-backup schedule. `POST` takes any of `{enabled, includeArchive, destination, intervalDays, keep}`; a `destination` that is not blank and not an absolute path, is over 1,024 characters, or holds a control character (a line break included) is `400` and nothing is saved. A change saved while a backup runs is kept when the run records its result. Answers also `lastRunAt` and `lastError` for the last run, and `countedFrom`, the time the interval is counted from (the last run by hand, else the first) |
| POST | `/api/backup/run` | Run one now. Answers the schedule, with `lastError` set when the run failed; a call while a backup is already running starts no second one and answers when that one finishes, with its result; `409` while a restore is landing or the server is restarting after one, running nothing |
| GET | `/api/archive/export` | The raw sample archive as a zip. `X-Archive-Findings` counts what an import of it would flag or refuse; each is on an `[archive] export:` log line. Never refused for them. Waits its turn behind a History change or an import for up to four minutes, then `409` ([Export and import](../data-archive.md#export-and-import)) |
| POST | `/api/archive/inspect` | Read a zip and report what it holds: `newServices`, `identicalServices`, `differingServices`, `newBaptismSessions`, and `openServices`, the services whose recording is open now and of which an import would write something (records, raw files or baptism sessions), those of a History merge that is part-way, and those merged away here, each as in the import's `leftOut` plus `inEveryMode`: `true` for one an import leaves out whatever the mode (a new service, one with baptism sessions new to this server, an identical one missing a raw file here, or one in a merge), `false` for one that only differs, left out under `merge` or `replace`, and for one merged away whose target `replace` sets back, left out under `skip` or `merge`. `identicalMissingFiles` counts the services already here and identical, not open, that lack a raw file the archive holds (what a failed raw write leaves): an import in any mode brings those files in. `newBaptismSessions` counts every session new to this server, an open service's included; each `openServices` entry's own `newBaptismSessions` is what leaving it out takes off that count. Writes nothing. Refuses what the import refuses, with the same `400` |
| POST | `/api/archive/import` | Apply it. `X-Archive-Mode: skip\|merge\|replace` decides what happens to services recorded differently here (`skip` when absent; any other value is `400`, before the zip is read). `409` while another import runs; otherwise it waits its turn, and is refused, [as a History change is](../data-archive.md#export-and-import) |

The import answers what it did and, separately, what it could not do:
`added`, `merged`, `replaced` and `skipped` list service keys, and `leftOut`
the services it left out whole (any it
would have written records, raw files or baptism sessions of), each
`{serviceKey, serviceDate, label, reason, newBaptismSessions}`, `reason` being
`recording` (a recorder has its record open), `taper` (the people count still
samples it after it ended; the entry adds `endedAt` and `countingUntil`, ISO
times, the service's end and when the count stops) or `baptism` (a baptism
session on it is running), and `newBaptismSessions` the archive's sessions of
it left out with it; and, in every mode, each service of a History merge that is
part-way, `reason` `merging`, and each one a finished merge on this server took away,
`reason` `merged`, which adds `into: {serviceKey, label}`, the recording it is in now,
and `notHere`, how many of its raw rows in the archive that one does not hold (`null`
when they could not be compared); under `replace` one whose `into` is replaced comes
back instead, in `added`; see
[Export and import](../data-archive.md#export-and-import). A left-out service
is in none of the other four lists. `stoppedServices` lists the services an
import stopped at its deadline left with raw files unwritten: their records were not written
either, and they too are in none of the four lists. So are the services whose merged-in raw
files could not be read or set aside, one that comes back while the file a merge had moved
is still in its target, and those waiting for a service merged into them that
did not come back whole; the `[archive]` log line says which. Import again in the same mode.
`mergedFilesSetAside` names the raw files a History merge had moved into a service the import
set to the archive's and that it moved out of the archive, each `{file, serviceKey, label, to, rows, heldBy: {serviceKey, label}}`, `to` being its
path under the data folder and `heldBy` the service that is back and has every row.
`mergedFilesLeft` names those it left, each `{file, serviceKey, label, twice}`, `twice` being
how many of its rows are in a service that is back too.
`leftoversSetAside` names the raw files of a service with no record here, as a delete in
History leaves them, that it moved out of the archive before writing the archive's (`skip` and
`replace`), each `{file, serviceKey, label, to, rows, lacking}`, `lacking` being how many of
its `rows` the archive's file of that name does not have, which may be nowhere else; see
[Files set aside](../data-archive.md#files-set-aside).
`readersNotTold` lists, as `"<folder> (<source>)"`, readers that could not be told of rows recorded while the import held a service's folder and written when it let go, an empty list when every reader was told: the import itself succeeded, and a page showing such a service may be out of date until it is reloaded.
`rawFilesFailed` names archive members it could not write, each `{file, reason}`, with `stopped: true` for one an import stopped at its deadline left out and `keptHere: true` for a failed write over a file this server already had, which keeps its own copy (one without it is missing here, and the next import brings it in); and
`itemTimeEditsDropped` names per service, as `{serviceKey, runs, corrections}` with each correction `{run, item, startedAt?, endedAt?}` (as the History merge reply carries them), the archive's item time corrections the import did not keep, in any mode: their run was gone after the merge, the correction did not fit the run it would land on (a new or replaced record's included), or this box has its own, different
correction for it. `ownItemTimeEditsDropped`, the same shape, names this box's own
corrections the imported record no longer takes (no run in it, or outside its
window once an open record is closed). The archive's correction of a run both recorded comes
across when this box has none, by the rule History's merge uses (see
[Editing a recording in History](../data-archive.md#editing-a-recording-in-history)).
A correction this box already carries (the same times, whenever each was
made), and one a later correction for the same run superseded, are not
dropped. `itemTimeEditsCheckFailed` is why the check of a record's corrections
after the import closed it could not run or save, else `null`. The lists and
the rest above are empty on a clean import. `gapsRepaired`
names imported services whose records a boot-time close had left half-closed,
repaired by the boot repair's rule (see
[What gets recorded](../features/attendance-and-history.md#what-gets-recorded)),
and `gapRepairFailed` is why it could not run or save, else `null`.
`openRecordsClosed` names imported services whose records arrived still open
(exported mid-service), closed at their last witness by the rule the boot
reconcile closes an orphan with, unless a recorder on this server began
writing that service after the import reached it; `openCloseFailed` is why the close could not finish, else `null`,
and the next start closes what is left.
`splOnlyServices` names imported services that, as they now stand here, hold
sound-level readings and no timeline or attendance record, so History does not
list them; the readings are kept.
`filled` names the services already here and identical whose missing raw files
the import brought in; their records were not written, so they are in none of
`added`, `merged` or `replaced`.
`recordsFlagged` lists records and baptism sessions stored as they came
although a field is not what the store keeps, each `{file, key, reason}`, and
`samplesLeftOut` the attendance samples a merge left out because they were not
readings, `{serviceKey, count}` per service; both empty on a clean import.

Inspect and import answer `400 {error}` for an archive refused whole: more than
10,000 files or files its directory does not list, more than 1 GB unpacked or
128 MB in one file, a file packing past 100 to 1, or something that would
corrupt a store (see [Data archive](../data-archive.md)). The error names the
file, service and field; nothing is written. They answer `503 {error}` when the
server cannot unpack the archive into its scratch folder (`tmp/` in the data
directory: full, or not writable), with the cause on an `[archive]` line.

**`/api/update/apply`, `/api/update/track`, `/api/update/restart`, `/api/config/import` and
`/api/config/snapshots/:id/recall` answer `409`** —
`{error: "locked", locked: true, reasons}` — while a service is under way, as
`GET /api/update/lock` reports it. Pass `{override: true}` to go anyway. A refusal
and an override are each logged on `[updater]`, once, with the reasons (an override's line also names the recorders with a record open). A config import reads `override`
only from the `{bundle}` wrapper, as it does `replacesOriginal`.

**Kiosk devices** — see [Kiosk devices](../kiosk-devices.md).

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/devices` | `{scanning, bound, seen, matches, health, updates, updatesListeningFor}`. Device secrets are stripped. A device that is one output of a Mac output helper carries its `output` (`{kind, name, port, modes?}`) in `bound` and `seen`. `health` lists what each helper output last reported, `{deviceId, fps, repeated, dropped, latencyMs?, at, receivedAt, struggling}`, for the ones still reporting; it is never stored. `updates` lists each Mac helper and Windows kiosk that has checked for updates in the last 20 minutes, `{machine, platform, host?, have, want, state, target?, detail?, at?, checkedAt, update, reason, waitingOn?, waitUntil?}`, also never stored; `updatesListeningFor` is how many milliseconds the server has been answering checks |
| GET | `/api/machine-updates/check` | Asked every five minutes by a Mac's or a Windows kiosk's updater, and once by the Windows installer for its launcher's SHA-256: [Keeping the helper on the server's version](../kiosk-devices.md#keeping-the-helper-on-the-servers-version). Query: `machine` (its device id), `platform` (`macos` or `windows`), `have` (the helper's version, or the launcher's SHA-256), `host?` (one line; cut to 128 characters), `state?` (`idle`, `updated`, `failed`, `retrying`, `no-session`, `not-running` or `local-network`; what it last did), `target?` (one line) and `detail?` (what that was about, and why; put on one line and cut to 200 characters), `at?` (when, in unix seconds by the machine's clock, so a new failure is told from the same one reported again). Answers `{version, update, reason}`, where `version` is the server's version, or for Windows its launcher's SHA-256: `update` is true when the machine is behind and nothing holds it (for a Mac: a live service, the service window, or Planning Center's times or live state not known, as just after a start or while it cannot be reached; for both: the switch, and a version that failed there before). `400` naming the field for a check that is not one, a `host` or `target` of more than one line, a `machine` over 128 characters and a `have` or `target` over 64 included; `500` for a Windows check when the server cannot read its launcher. Not authenticated: what a machine says is shown and logged, and drives nothing else |
| POST | `/api/machine-updates/request` | Update now, or Try again: `{machine}`. Overrides the switch, the service window and a past failure at the machine's next check, never a live service. `404` for a machine that has not checked in the last 20 minutes. Answers `{ok}` |
| POST | `/api/machine-updates/auto` | `{enabled}`: whether Mac helpers and Windows kiosks update with this server. Answers the state |
| POST | `/api/devices/scan` | Open or close the scan window. `{holder?, stop?}`: a Screens page holds one while it is open. A scan is what makes the server answer a device that is not set up; devices are listed in `seen` whether or not one is open. Answers `{scanning}` |
| POST | `/api/devices/claim` | Bind a device to an output. `{deviceId, outputId}` binds it to that screen; an `outputId` that names no screen is `400`. `deviceId` is 1 to 128 characters and not a reserved name such as `__proto__`; an optional `label` is one line of at most 128 characters with no control or text-direction character; anything else is `400`. With no `outputId` it makes a new screen first, from the same fields as `POST /api/outputs` (`name`, or `newName`, else the device's hostname; `viewId` (with `expectSurface`, which refuses as above with a `409` that makes no screen and binds nothing) or `newView` (with `viewKind` and `layout`), `slug`, `showInSidebar`; a `mode` is `400`), validated before anything is written. Binding the device is the last step of making the screen, so a binding that fails puts back everything before it (the screen, a view made for it, a sidebar listing written on an existing view) and answers the same `500` as `POST /api/outputs`. Those fields with an `outputId` are `400`. A device already bound is not made a new screen: with no `outputId` it is `409` naming the screen it shows (moving it is a claim with that screen's `outputId`). Answers `{ok, displaced, outputId}`. A `viewId` that names no view is `404`. |
| POST | `/api/devices/release` | Unbind it. The screen keeps its view and slug, and every screen reloads. A `deviceId` that is not set up is `404`, and nothing reloads |
| POST | `/api/devices/enabled` | Switch one output of a Mac helper on or off: `{deviceId, enabled}`, `enabled` a JSON boolean. Stored on the device (only `false` is stored, so a device with no value is on) and read by the helper in the answer to its next health post. `400` for a missing `deviceId`, an `enabled` that is not a boolean, or a device that is not an output of a Mac helper; `404` for a device id that is not set up. Answers `{ok, enabled}`. `GET /api/devices` lists `enabled: false` on a bound device that is off |
| GET | `/api/devices/for-output/:outputId` | Which device drives this screen |
| POST | `/api/devices/:id/health` | An output helper reports how one output is doing, every ten seconds: `{fps, repeated, dropped, latencyMs?, at}`. `fps` is frames per second over the window (0 to 1000); `repeated` the percent of that window's frames that repeated the one before because the page was late (0 to 100); `dropped` the whole number of frames the card has dropped since the output opened (cumulative, so a lower number than last time means it was reopened); `latencyMs` optional, a DeckLink output's measured delay from render to air in milliseconds (a number from 0 to 10000; `null` or absent until the helper has one, and then absent from the stored reading and from `GET /api/devices`; any other value is `400` naming the field); it is shown in Screen settings and is not part of the struggling rule; `at` the helper's own clock in ms since the epoch, which the server does not trust: a report is dated by when it arrives. Authenticated by the device's own secret, the one `/enroll` checks, sent in the `x-device-token` header, not by the same-origin rule a browser is held to. An id this server holds no binding for, a binding that has no secret pinned yet, and a missing or wrong secret are all `401`, so the route does not say which ids exist; a body that is not a report is `400` naming the field. Also takes `enabled`, a JSON boolean (any other value is `400`): whether the Mac holds this output on. A helper that sends `enabled: false` sends no figures, and `fps`, `repeated`, `dropped`, `at` and `latencyMs` are then `400` if present. It is stored with the reading and listed in `health`, which an output that is off keeps refreshing so it can be told to come back. `changed`, text of 1 to 64 characters and valid only with `enabled`, is the id of a change just made to the switch on the Mac itself and is the one post that overrides what Screens set; the server takes each id once, so a post sent again after a lost reply, or replayed, changes nothing; every other post only echoes the Mac's value. An output that is off is never marked struggling. Answers `{ok, enabled}`: what Screens wants this output to be, which the helper applies. A helper older than the field never sees it. A reading older than 60 seconds is dropped |

**Settings** — one `POST` each, all answering the updated `StageState`. A body of
the wrong shape is `400` with the reason unless noted, a wrong-typed field
included (above).

| Path | Body |
|---|---|
| `/api/show-qr` | `{show: boolean}` |
| `/api/onboarding-dismissed` | `{dismissed: boolean}` |
| `/api/ndi-enabled` | `{enabled: boolean}` |
| `/api/kiosk-discovery` | `{enabled: boolean}` — whether the server answers devices looking for one |
| `/api/server-id/new` | No body. Gives this server a new `serverId` and answers the state, logged on `[stage-controller]`. Only while another server answers discovery with this server's id (`serverIdentity.duplicates` in the state); otherwise `409` with `code: "no-duplicate-server"` and nothing changes ([Two servers with one id](../kiosk-devices.md#two-servers-with-one-id)) |
| `/api/public-url` | `{url: string \| null}` — the address used for the connect QR and display links; blank or `null` clears it. Taken as `http://` when it names no scheme; anything that is then not an http or https address, or that has an `@` in it (a user name or password), is refused |
| `/api/timezone` | `{timezone: string \| null}` — an IANA zone, or `null` to follow the host clock; anything else (an unknown or blank zone, a missing or non-string `timezone`) is `400` and changes nothing |
| `/api/hour-cycle` | `{hourCycle: "12h" \| "24h"}` |
| `/api/reconnect-schedule` | any of `{enabled, leadMin, tailMin, dormantMin}`, the numbers rounded and clamped (lead and tail 0–1440, dormant 1–1440 minutes) |
| `/api/taper-window` | any of `{preMin, postMin}`, whole minutes clamped to 0–240 |
| `/api/update/auto` | any of `{mode: "manual" \| "auto-install" \| "auto-full", dayOfWeek: 0–6 \| null, hour: 0–23}`; out-of-range numbers are clamped, and `null` is any day. On a Homebrew install, whose update restarts the server when it installs, `mode: "auto-install"` is `400` and changes nothing, and a stored `auto-install` is read as `auto-full` (logged once on `[updater]`); `GET /api/update/status` then carries `canDeferRestart: false` |
| `/api/baptism-auto-start` | `{enabled?: boolean, testimonyKeyword?: string}`, at least one; the keyword is cut at 80 characters. A stored rule with no keyword or no switch reads as the default, off |
| `/api/saved-colors` | `{color: string, keep: boolean}` — save (`true`) or forget (`false`) one color. A color kept is one the picker reads (`#rgb`, `#rrggbb`, `#rrggbbaa`, `rgb()` or `rgba()`) of at most 64 characters, else `400`; a color already stored can be forgotten whatever it holds. A restore drops a saved color that is not one on one `[config-snapshot]` line |
| `/api/icon-color` | `{key, color}` — `color` is `#rrggbb`, or `""` to clear. `key` names a screen or page |
| `/api/icon-glyph` | `{key, glyph}` — an icon name (a letter, then letters and digits, up to 64), or `""` to clear |
| `/api/caption-colors` | `{channel, color}` — a hex color for one transcription channel; `null` or blank reverts it to automatic. Any other value is `400` and the channel keeps the color it has. A `channel` that is missing, blank, not one line of at most 64 characters or a name that reaches the prototype chain is `400` too (a channel already saved past that can still be cleared or recolored). A saved color that is not a hex color is left out on load, on a `[settings]` line |
| `/api/caption-colors/follow-prodcom` | `{on: boolean}` — whether a channel with no color of its own follows ProdCom's |
| `/api/checklist-sources` | `{categories?, teams?}`, below |
| `/api/bar-items` | `{items?, mobileItems?}`, above |
| `/api/sidebar` | `{sections, hidden}`, above |

**Host names** — the names this server answers to; see [Host names](#what-is-protected-and-what-is-not).

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/security/host-names` | `{enforce, automatic, accepted, waiting, dismissed}`. `automatic` is this machine's name and the Public address (`{name, source}`); `accepted` is the list (`{name, source: "added" \| "accepted" \| "seen", at}`); `waiting` (up to 50, newest first) and `dismissed` are names that reached the server and are not on it (`{name, firstSeen, lastSeen, count, lastFrom, client}`); a dismissed name the seen list has since forgotten has empty times and address and a `count` of 0 |
| POST | `/api/security/host-names` | One change, answering the view above: `{enforce: false}`; `{enforce: true, names: [...]}`, which turns refusal on with exactly those names on the list; always-answered names in `names` (IP addresses, `localhost`, no-dot and `.local` names and the like) are ignored, a listed name this machine or the Public address also answers for stays listed, and it is `400` while refusal is already on (a name that has not reached the server and is not listed, or an IP, is `400` with the reason, and nothing changes; without `names` it is `400`); `{add}` or `{accept}` a name (a pasted address keeps its host; an IP, a name that is always answered, one that is not a host name, or a list already holding 200 is `400` with the reason); `{remove}`; `{dismiss}` a waiting name (anything else, or a full dismissed list of 200, is `400`); `{undismiss}`. Any other body is `400`. `403` unless the request's own `Host` is answered without the list. `409` with the reason, changing nothing and logged on `[security]`, for a change that would stop answering the name the request's own `Host` names: turning refusal on without it in `names`, or `{remove}` of it while refusal is on (an IP address, an always-answered name, this machine's name and the Public address never are). |

`/api/checklist-sources` takes `{categories}` and `{teams}` — plan-note category
and team names, not ids. Either may be omitted and is then left as it stands; a
present one must be a list of at most 200 names, each one line of at most 100
characters, and `[]` clears that list. A body naming neither, or a list past
those bounds, is a 400 and changes nothing.

**Video feeds** — see [Video feeds](../integrations/video-feeds.md)
| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/video/state` | `{rev, relay, kinds, ports, binaryPresent, archivePresent, feeds, screens}` — the same snapshot `video:state` pushes. `relay` is the switch/relay status the page's own line reads: `{state: "off"}`, `{state: "downloading", receivedBytes, totalBytes}`, `{state: "starting", version}`, `{state: "running", version, ports}`, or `{state: "failing", reason, kind, retryAt, placeArchiveAt?, assetName?}` — see [Video feeds](../integrations/video-feeds.md#the-relay-and-its-switch). `kinds` is the source kinds this build offers, matching the editor's **Source** dropdown. `ports` is the SAVED set (what the next start uses); a running relay's own ports are under `relay.ports` and can differ for the moment between a ports save and the restart it triggers. `binaryPresent` is whether the pinned MediaMTX binary is already extracted on this machine and runnable, checked fresh on every read — it is what tells the Video feeds page's "off" status line apart: the download-size sentence only ever shows before the FIRST download, never again once it has one. `archivePresent` is whether the pinned archive is already in `video-relay/downloads` (placed by hand, say), extracted or not; with it, the "off" line says the relay sets up from it instead of naming a download. `feeds` is each feed's wire view — id, name, kind, source, how it plays, and its live status — never a password; a pull or push feed also carries `audioConversion` (`auto`, `off` or `always`), `audioSourceUrl` (`""` when none) and `audio`, `{state, listenPath?, reason?}` with `state` one of `none`, `unknown`, `direct`, `converted`, `pass-through` or `unavailable` and `listenPath` the relay path to play; see [Feed states](../integrations/video-feeds.md#feed-states). `screens` is every (screen, feed) pair a presence heartbeat has reported playback for in the last rolling minute — `{outputId, feedId, via, struggling, droppedInWindow, decodedInWindow, stallsInWindow, lagging, jitterBufferMsInWindow, width, height, reportedAt, episode, laggingEpisode}`, struggling or not. It is change-driven, the same as every other field this route and `video:state` share: `screens` is re-read only when a pair appears, leaves or flips `struggling` or `lagging`, a struggling pair's `episode` moves, a lagging pair's `laggingEpisode` rises by a tenth of a second, or a feed is removed. Between those, every other field of a pair — `via`, `width`, `height`, `droppedInWindow`, `decodedInWindow`, `stallsInWindow`, `jitterBufferMsInWindow` and `reportedAt` — is as of the last re-read, not a live meter, struggling or not: a screen playing cleanly for minutes can read a `reportedAt` several minutes old though it still heartbeats every 10 seconds, and a WebRTC-to-HLS fallback with no struggle publishes nothing, so `via` can still read `webrtc` on a screen now playing HLS. `episode` is the worst window since `struggling` last turned true — `{droppedInWindow, decodedInWindow, stallsInWindow, width, height}`, frozen at whichever report made the window worst, not the live one; `null` while not struggling. `lagging` is a separate flag from `struggling`: the window's worst `jitterBufferMs` went over 1000 ms, held for 60 seconds after the last report that did. `jitterBufferMsInWindow` is a diagnostic for reading the raw figure: the worst over the window, `null` when no report in it carried one (HLS, or a browser that cannot measure it), and stale until the next change publishes, like the other window totals; `laggingEpisode` is `{jitterBufferMs}`, the worst since `lagging` last turned true, `null` while not lagging. See [Health from the screens](../integrations/video-feeds.md#health-from-the-screens) |
| GET | `/api/video/probe` | `{feeds: {[feedId]: {state, codec?, width?, height?, reason?, checkedAt, since?, busy?}}, at}` — the same snapshot `video:probe` pushes: what asking each pulled camera to describe its stream found. `state` is `checking` (no answer yet since a page began watching), `ready` (with `codec` and `width`/`height` when the camera's description gives them), `failed` (with `reason`, an operator-readable sentence naming the camera's host, and `since`, when the current run of failed answers began) or `unchecked` (an SRT address, which cannot be asked without streaming it). `checkedAt` is when the camera was last asked, in ms since the epoch. Only pulled feeds appear, a feed's 720p address under `<feedId>_720p`, and none of them while the Video feeds switch is off. The server asks only while a client has NAMED `video:probe` in its reported channel filter (`POST /api/events/subscribe`) — a client with no filter, such as curl or a display that has not reported one yet, does not count, though it receives every channel — every 15 seconds, and once at once on the first one, and drops everything when the last leaves, so this reads `{feeds: {}}` with nobody watching. `at` is the server's clock when the snapshot was made, ms since the epoch; `at - checkedAt` is an answer's age without the viewer's clock. A `checking` entry carries `busy: true` once the camera was reached but was busy answering another request. Never carries a password. See [Checking pulled feeds](../integrations/video-feeds.md#checking-pulled-feeds) |
| GET | `/api/video/feeds` | `{feeds}` |
| GET | `/api/video/ffmpeg` | `{path, status}` — `path` is the ffmpeg path saved in Advanced (empty finds it automatically); `status` is `{ok: true, version, source}` for a usable ffmpeg (`source` is `automatic`, `homebrew` or `configured`), or `{ok: false, reason, hint}` naming what is missing or refused and the platform's install command. It names no folder: the full paths are in the server log. Checked once and remembered until the path is saved again. See [Video feeds](../integrations/video-feeds.md#ffmpeg) |
| PATCH | `/api/video/ffmpeg` | Saves the ffmpeg path and checks again. Body: `{path}` — empty, or an absolute path on one line whose file name is exactly `ffmpeg` (`ffmpeg.exe` on Windows, any case, and on a drive: no network share or `\\?\` path); `400` with the reason otherwise, and `403` for a cross-origin write, as for every video setting. `200` with `{status}`, the same shape as above. Saves go one at a time, and an unchanged path saved again within 10 seconds answers with the last check. The path is saved in `video-ffmpeg.json`, never backed up |
| PATCH | `/api/video/ports` | Saves the relay's seven ports and restarts it if it is running. Body: `{rtmp, srt, webrtcUdp, webrtcHttp, hls, api, rtsp}`, every value a whole number from 1024 to 65535 and all seven different — `400` naming the rule otherwise. `rtsp` may be left out (a body from before it existed), keeping the saved one. `200` with `{ports}` |
| POST | `/api/video/feeds` | Add a feed (`400` once the server keeps 200). `{name, source, audioConversion?, audioSourceUrl?}` (the audio fields apply to pull and push feeds only; see [Listening to a feed's audio](../integrations/video-feeds.md#listening-to-a-feeds-audio)); a pull `source` is `{kind: "pull", url, username, substreamUrl?}`, `substreamUrl` being its [720p address](../integrations/video-feeds.md#a-720p-address), on the same scheme and host as `url`; `201` with `{feed}`. `400` with the reason for a body that fails validation — a name that is not 1 to 60 characters of text, a kind this build does not offer, an address carrying a username or password |
| PATCH | `/api/video/feeds/:id` | Update a feed; answers `{feed}`. Any field omitted from the body keeps its current value (`audioSourceUrl: ""` clears the address); a field present is validated as on POST. A pull feed moved to another host, or from `rtsps`/`https` to a plain scheme, loses its stored password unless the body carries one; the feed it answers then reads `hasPassword: false`. `404` for an unknown id |
| DELETE | `/api/video/feeds/:id` | Remove a feed (`{ok: true}`, or `404` for an unknown id). A layout still pointed at it keeps the binding and renders it as offline |
| GET | `/api/video/feeds/:id/usage` | `{layouts}` — every layout with a Video widget bound to this feed, for the editor's used-by line and the delete confirmation; `404` for an unknown id |
| GET | `/api/video/feeds/:id/push?protocol=srt\|rtmp\|whip` | A push feed's paste-ready address: `{protocol, address, password}`. `?protocol` previews another protocol with the SAME stored password, without saving anything; omitted or invalid falls back to the feed's own saved protocol. `404` for an unknown id or a feed that is not `push`; `403` for a cross-origin browser request (unlike every other GET here, this one answers a live secret) |
| POST | `/api/video/feeds/:id/push/new-password` | Replaces the feed's publish password (`404` for an unknown id or a feed that is not `push`), reconciles the relay, and kicks whoever is currently publishing so the old password stops working at once. `{protocol, address, password, applied, kicked}` — `applied` is false only if a running relay's reconcile itself failed; `kicked` is `"dropped"` once a connected publisher actually was, `"none"` if nobody was publishing or no relay was running to ask, and `"failed"` only if a publisher was there and dropping it did not work |
| GET | `/api/video/export?feeds=a,b&ports=1&passwords=1` | The feeds as a download, `stage-utility-video-feeds-<date>.json`: `{kind: "stage-utility-video-feeds", version, appVersion, createdAt, source, feeds: [{id, name, source, password?, audioConversion?, audioSourceUrl?}], ports?}`. Feeds keep their ids. `feeds` is a comma-separated list of ids (omitted: every feed); `ports=1` adds the relay ports; `passwords=1` adds each pull feed's camera password and push feed's publish password, as stored (none is made for the file). `400` naming the reason for an unknown id or a flag that is not `1`, `0`, `true` or `false`; `403` for a cross-origin browser request with `passwords=1`. See [Moving feeds between servers](../integrations/video-feeds.md#moving-feeds-between-servers) |
| POST | `/api/video/import/preview` | Body is the file (8 MB at most; a file of more than 200 feeds is `400`). Compares each feed in it with this server's without writing anything: `{server, createdAt, hasPasswords, feeds: [{id, name, kind, status, differences, error?, filePassword?, here}], absent, ports?}`. `status` is `new`, `same`, `differs` or `invalid` (a feed this build cannot take; `error` says why). `differences` is `[{field, here, file}]` for `name`, `kind`, `url`, `substreamUrl`, `username`, `protocol`, `player`, `ref`, `audioConversion` or `audioSourceUrl`, and `{field: "password"}`, with no values, whenever the file sets a password: it is never compared with the stored one, and importing replaces it. `filePassword` is true when the file carries a password for that feed (the password itself is never returned). `absent` names this server's feeds the file lacks; `ports` is `{file, here, same}` and present only when the file carries ports. `400` for a file of the wrong kind or version, with `feeds` not a list, a bad or repeated id, or unusable ports. Accepts up to 64 MB |
| POST | `/api/video/import` | `{bundle, choices?, expect?, ports?}`: lands the file's feeds under their own ids; `400` when its new feeds would take this server past 200. `choices` maps a feed id to `replace` (the default) or `keep` for a feed that differs; `expect` maps a feed id to the `here` fingerprint the preview gave it (this server's feed under that id as the review saw it, `""` for none, keyed per server process and never a hash of a password); a feed edited, added, deleted or given a new password here since, is skipped with "Changed on this server since the review. Review the file again." rather than written, and a caller that sends no `expect` still gets that check against what was there when the import started. `ports: true` also saves the file's relay ports. Never removes a feed and never changes the Video feeds switch. Passwords go to the secrets store, never to the feed file. `200` with `{added, addedIds, replaced, kept, same, skipped: [{name, reason}], newPushPasswords, passwordsCleared, passwordsLeftBehind, passwordsWritten, portsApplied, portsError?}` (feed names); `newPushPasswords` names push feeds that got a new publish password because the file had none, and `passwordsCleared` pull feeds whose address moved to another camera (or off an encrypted scheme), so the password stored for the old one was cleared, and `passwordsLeftBehind` new feeds whose id still held an earlier feed's password, which was cleared rather than reused. `400` as for the preview or for a malformed `choices`, `expect` or `ports`. A secret that cannot be written undoes the whole import and answers `500`. Accepts up to 64 MB |

Playback is proxied on Stage Utility's own origin, not under `/api`, because
the relay's own HTTP listeners are loopback-only: `POST /video/<feedId>/whep`,
`PATCH`/`DELETE /video/<feedId>/whep/<session>`, `POST /video/<feedId>/whip`
(OBS's Authorization Bearer token forwarded through),
`PATCH`/`DELETE /video/<feedId>/whip/<session>`, and
`GET /video/<feedId>/<file>.m3u8|.mp4|.m4s`. A feed whose audio status is
`converted` or `pass-through` also answers `POST /video/<feedId>-listen/whep`
and that path's session `PATCH`/`DELETE`: the same video with Opus audio, which
the Listen button plays. A feed with a 720p address answers the same WHEP and HLS
requests under `/video/<feedId>_720p` for that stream. Nothing else under `<feedId>-listen` is served, and a
session made there whose feed's audio status has since changed can no longer be
`PATCH`ed or `DELETE`d through the proxy (`404`): it ends at the relay's ICE timeout,
or when the browser tears the connection down. `404`
for an unknown feed id, a kind the feed's own source cannot serve
(embed/external have no relay path; WHIP needs a push feed whose own protocol is
WHIP), a `-listen` path of a feed whose audio is not converted or passed through
(a direct feed reads its own path), WHIP or HLS on a `-listen` path, or a file
name outside the HLS pattern; `413` for a WHEP/WHIP body over 64 KB; `502` if the relay
answers a redirect off the feed's own path (its own redirects are rewritten onto this origin), refuses the connection or the exchange times out (15 s for WHEP/WHIP, past the
relay's own 10-second dial of a pull feed's device so its reason comes
through, 30 s for HLS — an LL-HLS blocking playlist reload can legitimately hold that
long); `503` while the relay is not running, or in the moment after it
starts, before it has been given the feed.

**Branding & events**
| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/branding/source?target=app\|empty\|avatar\|icon` | Original (un-cropped) upload and saved crop for the logo, empty-slot image, default avatar or tab and home-screen icon: `{original, crop}`, plus `art` (the square the sizes are drawn from) for the icon. Images come back as `/branding-images/…` references |
| POST | `/api/branding` | Update branding; any of `{name, monochrome, accentColor, logo, logoOriginal, emptyLogo, emptyLogoOriginal, avatar, avatarOriginal, logoCrop, emptyLogoCrop, avatarCrop, icon, iconBackground, iconTabBackground}`. `name` is one line of at most 80 characters once trimmed, else `400`. `accentColor` is `#rrggbb` or `null`; each image is a PNG, JPEG, GIF, WebP or SVG data URL (under about 1.5 MB) or `null` to clear, and an `…Original` may instead be the `/branding-images/…` reference `/api/branding/source` returned, if that file is stored; each crop is `{scale, x, y}` with a positive finite scale and finite coordinates, or `null` to clear the crop. A malformed crop returns `400` and leaves the saved crop intact. `icon` is `null` to remove the custom tab and home-screen icon, or a complete set `{art, original, crop, background, tabBackground, apple, any192, any512, maskable}`: `background` (the home screen's) is `#rrggbb`, never `none`; `tabBackground` is `#rrggbb` or `none` (the logo alone; also what an omitted field means); `original` (a data URL or a stored reference) and `crop` may be `null`, and the same crop rules apply to `icon.crop`. Every other image is a PNG data URL, `apple` exactly 180 x 180, `any192` 192 x 192, `any512` and `maskable` 512 x 512, `art` any square size. An incomplete set or a wrong size is refused whole. A new PNG, JPEG, GIF or WebP upload with an unreadable dimension header, more than 8000 pixels on either edge, or more than 64 million canvas pixels returns `400` with a sentence naming the field. The server reads the header without decoding the image. SVG uploads are subject to the byte limit. `iconTabBackground` (`#rrggbb` or `none`) changes only the tab icon's background, which the browser draws from the stored art, so none of the images change. `iconBackground` (`#rrggbb` only) changes only the home-screen colour: the four images keep the colour they were drawn in (state's `appIconDrawnBackground`) until Branding next opens, sees the two differ and saves a whole `icon` drawn in the new one. Each is `400` with no custom icon set and when sent beside `icon`, and each is small enough to go out as a keepalive request when the page closes. Anything else is `400` naming the field. Up to 24 MB of body. Answers the state |
| GET | `/api/events` | Multiplexed Server-Sent Events stream — see [Channels](#channels). With 256 streams already open the server answers `503`, `too many event streams are open on this server`, until one closes |
| POST | `/api/events/subscribe` | Set the channels a connection wants (`{cid, channels: string[]}`). Answers `{ok}`, false when either is missing, in which case nothing changes. `400` for a `cid` that is empty or over 128 characters, more than 128 channels, or a channel name over 64 characters. A report waits for the stream or poll client with its `cid`. One still unclaimed after a minute is dropped by the next report to arrive, and at most 256 wait at once; a client whose report was dropped is sent every channel |
| GET | `/api/events/poll?cid=&since=` | The same channels, collected by polling — see [Polling](#polling). With 64 poll clients held, a new `cid` is `503`, `too many poll clients on this server`; a `cid` already held is still answered |

### Stage plots

Venues, their plots and the backgrounds plots draw on. See
[StagePlots](../features/stageplots.md). Ids in a path are the ones these routes
issue; an unknown one is a `404`. A create or an edit answers with the thing it
made or changed, a delete with `{ok: true}`, and each broadcasts the whole document
on `stageplots:updated`. An edit that changes nothing writes and broadcasts
nothing. A body that is not a JSON object is a `400`.

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/stageplots/patch` | The [patch](../patch-sheet/README.md) file, as `GET /api/patch` answers it, for [linked connection points](../features/stageplots.md#patch-link). `503` while `patch.json` cannot be read, or was damaged and set aside with nothing saved since, never the seed sheets `GET /api/patch` falls back to for a damaged file |
| GET | `/api/stageplots` | `{venues, backgrounds, plots, overrides, pendingRemovals, notice?, landing?}`, never a secret: a published venue's `publish` has every field but its link's `secret` (the crew's `/stageplots` reads this and `stageplots:updated` too); `notice` is `{at, message}`, what following the last Public link save could not do, until the next save (and absent after a restart); `landing` is `{at, message}`, why the page's landing page does not show the venues listed on it, until a list gets through; a published venue's `publish.listed` says whether it is listed there; `pendingRemovals` lists each [old link](../features/stageplots.md#old-links) waiting to be removed as `{origin, since, reason}`, never its secret; each background carries `url` (its converted WebP) and `sourceUrl` (the source it was converted from: the upload, or the rendered PDF page, at most 2400 px on its long edge with its metadata dropped) |
| GET | `/api/stageplots/venues/:id/link` | `{url}`: the venue's public link, `<origin>/stageplots/<secret>`, or `null` while it is not published; `404` for an unknown venue. Sent `Cache-Control: no-store`. The one stage plots answer that carries a secret, read by the editor's Publish card |
| POST | `/api/stageplots/venues` | `{name, kind, notes?}`, `kind` `home` or `offsite`. `201` with the venue, its `slug` (its [address](../features/stageplots.md#its-own-address)) made from its name, with `-2`, `-3` added while another venue answers to it, and `oldSlugs` empty; `400` past 50 venues. A venue, plot or background name is one line: a line break, control character or text-direction override in it is `400` on create and rename alike (a name already stored with one still loads) |
| PATCH | `/api/stageplots/venues/:id` | Any of `{name, kind, notes, plotIds, slug, oldSlugs}`. `plotIds` is the venue's plots in a new tab order and must name each of them exactly once; anything else is `400`, changes nothing and is logged on `[stageplots]`. `slug` is a new address: lower-case letters, digits and single hyphens, 1 to 60 characters, not `edit` or `manage`, not shaped like a venue id (`v-` and twelve hex digits), and not one another venue answers to by its id, address or an old one; the address it replaces is added to `oldSlugs` (at most ten, the oldest dropped), and an old address taken back leaves that list. `null` is refused once the venue has an address. `oldSlugs` may only leave some of the current ones out. A refused address is `400` saying why ("Chapel already uses that address") and is logged on `[stageplots]`; a rename never changes the address |
| DELETE | `/api/stageplots/venues/:id` | The venue, its plots and its plans' overrides. A published venue is unpublished first; when its link could not be removed (no page set up, the page refused), it waits as an [old link](../features/stageplots.md#old-links) and the answer is `{ok: true, notice}` saying so. `503` while a config restore is landing, deleting nothing |
| POST | `/api/stageplots/venues/:id/default` | `{plotId}`, one of the venue's plots, becomes its default |
| POST | `/api/stageplots/backgrounds?name=` | The body is a PNG or JPEG, raw (12 MB, 50 megapixels). Converted, then `201` with the background. `400` naming why for anything else, including a PDF, before any conversion; `400` past 50 backgrounds |
| POST | `/api/stageplots/backgrounds/pdf?name=` | The body is a PDF, raw (25 MB). Kept, never served; `201` with `{originalHash, bytes}`. `409` while five PDFs already wait for their page |
| POST | `/api/stageplots/backgrounds?name=&original=&page=&pages=` | The body is a PNG of page `page` of `pages` of the PDF `original` names, as the browser rendered it. `201` with a background whose original is that PDF; `400` when the server does not have it |
| PATCH | `/api/stageplots/backgrounds/:id` | Any of `{name, cleanup}`; a change to `cleanup` converts again from the kept source, `409` when that source is missing |
| DELETE | `/api/stageplots/backgrounds/:id` | `409` with `{error, plots}` naming each plot that uses it as `"Venue · Plot"`; otherwise removed, and its files once nothing names them |
| POST | `/api/stageplots/plots` | `{venueId, name, backgroundId?}`. A venue's first plot becomes its default. `201` with the plot; `400` past 20 plots in the venue |
| POST | `/api/stageplots/plots/:id/duplicate` | An independent copy named `"<name> copy"`, placed after the original. `201` with the copy; `400` past 20 plots in the venue |
| PATCH | `/api/stageplots/plots/:id` | Any of `{name, backgroundId, bgFade}`, `backgroundId` an existing background or `null`, `bgFade` 0 to 1. Bumps the plot's `version`. A background that makes the plot shorter moves any item that no longer fits wholly on it up until it does (a cable's points below the new edge come up to it) |
| DELETE | `/api/stageplots/plots/:id` | Removes every plan's override naming it, and answers `{ok: true, clearedPlans, defaultPlotId}` with those plans' ids. Deleting the venue's default makes the first plot left in tab order the default: `defaultPlotId` is the venue's default after the delete (the plot that took over, or the unchanged default when another plot was deleted), and is `null` only when no plot is left |
| PUT | `/api/stageplots/plots/:id/items` | `{version, items}`: the plot's whole item list, saved against the `version` it was loaded at. `200` with `{plot}`, its `version` one higher; an unchanged list saves nothing and keeps the version. `409` with `{error: "changed elsewhere", version}` when the plot changed since, storing nothing. `400` naming the first item that breaks a rule (see [Items](#stage-plot-items)), or a `version` that is not a whole number. A linked point's name and colour are the patch's as it is now, or, for a device gone from the patch, the ones already stored: a draft opened before a patch save never puts an older name back, unless it unlinked or relinked the point. Each refusal is logged on `[stageplots]` |
| GET | `/api/stageplots/drafts` | `{drafts: [{plotId, baseVersion, items, savedAt}]}`: the editor's [kept drafts](../features/stageplots.md#save-and-discard), one per plot. A draft whose plot is not in the document is left out and logged on `[stageplots]`, and never deleted by this read: a `stageplots.json` that cannot be parsed reads as no plots at all |
| PUT | `/api/stageplots/plots/:id/draft` | `{baseVersion, items}`: keep the plot's unsaved items as its draft, replacing any. The items are held to a save's rules and limits (`400` naming the first that breaks one), `baseVersion` is the plot version the draft was drawn on, and an unknown plot is `404`; each refusal is logged on `[stageplots]`. `200` with `{plotId, baseVersion, savedAt}`. A draft never changes the plot, never broadcasts `stageplots:updated` and is never published. A saved item list (`PUT …/items`, changed or not) deletes the plot's draft; a rename, a fade or a background change that moved no item carries the draft's `baseVersion` to the new version |
| DELETE | `/api/stageplots/plots/:id/draft` | Delete the plot's draft (Discard). `{ok: true}`, also when there is none. Deleting a plot or a venue deletes the drafts of the plots it removed. A saved item list deletes its plot's draft, and a rename, fade or background change that moved no item moves the draft onto the new version; when the drafts file cannot be written then, that save, rename or delete still answers `200`, with `draftNotice` saying what was left undone (also logged on `[stageplots]`) |
| PUT | `/api/stageplots/overrides` | `{planId, venueId, plotId, planDate?}`: Planning Center plan `planId` shows `plotId`, one of the venue's plots, in that venue instead of its default; `plotId: null` hands the plan back to the default. `planDate` is the plan's sort date (an ISO date and time, stored as the instant in UTC, one with no zone read in the app time zone) or `null`; a save without one keeps the date already stored. Answers the whole document. The same plot again, or removing an override that is not there, saves nothing. `404` for an unknown venue, `400` for a plot of another venue, a plan id that is not 1 to 80 letters, digits, `-` or `_`, a date that is not one or has no time of day, or past 2000 overrides; each refusal is logged on `[stageplots]` |
| POST | `/api/stageplots/venues/:id/publish` | Puts the venue on the public page behind a new secret link (see [Publishing](../features/stageplots.md#publishing)). Answers the venue, its `publish` holding the link's origin (never its secret: `GET …/link` reads the link), when it was published, when the link itself was made (`linkAt`: a publish, regenerate or move, never a republish), the last error, and which backgrounds are and are not published yet. `409` when it is already published or no page address and token are saved, `502` with the reason when the page refused or did not answer (the venue stays unpublished), `400` for a plot too large to publish |
| POST | `/api/stageplots/venues/:id/regenerate` | Publishes the venue under a new secret, every background the old link has included, then moves the old link to the [old links](../features/stageplots.md#old-links) and removes it. A failure keeps the old link on the venue (`502`, recorded as the venue's last error); an old link the page will not remove yet waits there and is tried again on every change, `publish-now` and Remove now |
| POST | `/api/stageplots/venues/:id/unpublish` | Deletes the venue's link from the page, then clears `publish`. A delete the page refuses is `502` and leaves the venue published. With no page set up, or the venue on a page other than the one set up, `publish` is cleared, the link waits as an old link, and the answer adds `notice`, saying it is left on that page until the page is set up again |
| POST | `/api/stageplots/venues/:id/publish-now` | Sends the venue again, every background included, and removes the old links waiting on the page. A venue on a page other than the one set up moves to it under a new link. When the list of old links cannot be read, the answer carries `notice` saying so |
| POST | `/api/stageplots/venues/:id/listed` | `{listed}`, true or false: show the published venue on its page's [landing page](../ops/servicecue-on-the-web.md#the-landing-page), or take it off. Answers the venue once the page has been sent the new list; when the page could not take it (a Worker from before landing pages, a page that refused), the listing is still saved and the answer adds `notice` saying why. `409` when the venue is not published, `400` for a `listed` that is not a boolean, `503` while a config restore is landing |
| POST | `/api/stageplots/pending/remove` | **Remove now**: drops every old link waiting on the page set up. Answers `{removed, left, waiting}`: removed now, still failing, and waiting for another page to be set up. `503` with `{error}` when the list cannot be read (never an answer that it is empty) |

Each of the four answers `404` for an unknown venue; `regenerate`, `unpublish` and `publish-now` answer `409` for a venue that is not published, and `publish` for one that is; `publish`, `regenerate` and `publish-now` answer `409` when no page address and token are saved, and `publish` and `regenerate` when 200 old links are waiting or the list of them cannot be read. All four, and Remove now, answer `503` while a config restore is landing; `publish`, `regenerate` and a `publish-now` that moves the venue also answer `503` when the page took everything and the write that saves the new link failed, the new link then taken back from the page (or left as an old link when it will not go). A success answers the venue, with `notice` beside its fields only when there is something the operator should know (above). Every refusal is logged on `[stageplots]`.

#### Stage plot items

An item is `{id, type, x, y, w, h, rotation, label, color, notes, inputs}` in plot
units: the plot is 1000 wide and as high as its background's aspect ratio makes it
(16:9 without one). `x`, `y` is the top-left of the unrotated box, inside the plot;
`w` and `h` are 8 to 1000 (a cable's are its points' bounding box, from 0 to the
plot's width and height); `rotation` is degrees in (-180, 180], about the centre.
`type` is one of `box`, `circle`, `zone`, `cable`, `conn` (a connection point),
`symbol` or `text`. A `symbol` carries `symbol`: `amp`, `camera`, `console`,
`drumkit`, `keyboard`, `micstand`, `piano`, `speaker` or `wedge`. A `text` carries
`textKind`: `label`, `callout` or `dimension`. A `cable` carries `points` (2 to 50
`[x, y]` pairs inside the plot) and `dashed`; the server sets its box to its points'
bounding box and its rotation to 0, whatever was sent.
`color` is one of the patch sheet's ten swatches, or `null`. `label` is up to 60
characters, `notes` up to 500, `inputs` up to 64 names of up to 40 characters. A
`conn` may carry `patchLink`: `{sheetId, deviceId, lastName, lastColor}`, the patch
sheet and device it [follows](../features/stageplots.md#patch-link), each id 1 to 100
characters with no control characters, `lastName` up to 60 characters and `lastColor` a
swatch or `null`. It is never checked against the patch, so a link to a device that is
gone saves; on any other type it is a `400`. A plot holds up to 500 items, each `id`
once. Any other field is dropped.

## Channels

`GET /api/events` is one stream carrying everything, filtered per connection.
Pass `?cid=<your id>` and then `POST /api/events/subscribe` with the same `cid`
and the channels you render; until you do, you are sent all of them. Each report
replaces the last, and reports sent at once can be handled in any order, so send
one at a time and wait for the answer before the next. A `cid` over
128 characters is ignored, so that stream is sent everything. A stream
marked `?client=companion` (or with an `X-Companion-Module` header) is counted
toward the Companion integration's connected-client total.

A heartbeat goes out every 20 seconds, as an event named `sse:heartbeat` with data
`{}` rather than an SSE comment, so a page can tell a quiet stream from one that has
stopped: the app takes a stream it has heard nothing on for 50 seconds as down and
reopens it once, since a connection that died without a reset never errors. It
is sent to every stream whatever its channel filter; a client that does not listen
for it by name never sees it. A client whose socket backs up past 2 MB is dropped
rather than buffered.

Both transports are counted on [`/log`](../ops/updates-and-logs.md), at most one
line every 10 seconds and always the count they settled on:
`[events] 3 streams, 1 poll client (was 2 streams, 1 poll client)`. A poll client
is counted until 30 seconds pass with no poll from it. A client refused past
either cap is `[events] event streams: refused one, 256 are open, the most this
server holds` (or `poll clients: refused one, 64 are polling, …`): the first at
once, then a reminder with the count every five minutes while refusals go on, and
`[events] event streams: recovered …` once clients have been taken again for two
minutes. Reports nothing
claimed are counted on `[events] dropped N channel reports …` when the report
that drops them arrives: the first such line at once, then at most one a minute.

### Polling

`GET /api/events/poll` carries the same channels for a client that cannot hold a
stream open. A browser page opts in with `?transport=poll` on its URL
([Display URLs](../display-urls.md#polling-transport)); this is the endpoint
underneath it.

| Parameter | |
|---|---|
| `cid` | **Required.** The same client id `/api/events/subscribe` is keyed by, so one channel filter serves both transports. A request without it, or with one over 128 characters, is a 400. |
| `since` | The `seq` from the previous response. Omit it to ask for a snapshot. |

```json
{
  "now": 1789923805519,
  "seq": 148,
  "resync": false,
  "frames": [ { "channel": "pco:live", "data": { "mode": "item" } } ]
}
```

`frames` are in the order they were broadcast, and `data` is the same payload the
stream would have sent on that channel. `seq` is what to send as the next
`since`.

`now` is the server's clock in epoch milliseconds, stamped as the answer is sent.
A client that measured its own round trip places the server's clock at `now +
rtt/2`, which is the correction that keeps a polling display's countdowns on
time: a frame can sit in the buffer for the whole interval, so a timestamp
*inside* a frame says when it was broadcast, not when it was sent.

With no `since`, the response is the connect-time snapshot — the same channels
the stream hydrates, `server:hello` first — and `resync` is `false`, because
nothing was missed.

`resync: true` means the request's `since` is no longer covered. The frames are a
fresh snapshot rather than a continuation, and the client should drop its
position and ask for a snapshot again rather than resume from the returned `seq`.
Three things cause it:

- the server keeps only the last 500 broadcasts, and only for 60 seconds, so a
  client that stopped asking has a gap it cannot fill;
- a `since` ahead of the server's own counter — a client that outlived a server
  restart;
- a `cid` that had expired and come back. Nothing is buffered while no client is
  polling, so the counter does not move while you are away and your `since` can
  look perfectly current when it is not. The registry is what knows otherwise.

Channel filtering applies to the buffered frames, so a client that reported a
narrow set through `/api/events/subscribe` is not sent the rest of the firehose.
It does **not** apply to the snapshot: the SSE hello burst is unfiltered too, and
for the same reason — a client caches every hydrated channel at connect so that a
component mounting later is served from that cache rather than waiting for the
channel to change.

The server holds at most 64 poll clients. Past that, a request with a new `cid`
is `503` (`too many poll clients on this server`) until one expires, and a `cid`
already held is answered as usual. Event streams are capped at 256 the same way
(`GET /api/events`). The app's pages treat either `503` as a failed connection
and retry with a backoff; a client of your own should do the same.

A `cid` that has not polled for 30 seconds is dropped. Poll clients count as
subscribers exactly as open streams do, so a producer that only runs while
something is watching starts for a polling client and stands down when it
expires.

**Hydrated on connect** — these carry state rather than events, so the stream
opens with a full snapshot of each and a display is never blank waiting for
something to change:

`server:hello` · `stage:state-changed` · `pco:live` · `propresenter:status` ·
`propresenter:instances` · `spl:metrics` · `spl:history` · `attendance:history` ·
`service-timeline:history` · `baptism:state` · `obs:status` · `reaper:status` ·
`pvp:status` · `scores:status` · `resi:status` ·
`resi:devices` · `resi:feeds` · `youtube:status` ·
`update:status` · `companion:signals` · `osc:feedback` · `people:count` ·
`wireless:channels` · `wireless:chargers` · `calendar:grid` · `displays:presence` · `video:state` ·
`video:probe` · `messages:state` · `home:snoozes` · `trends:prefs` · `boards:changed` (the last
write to the slot boards, `{epoch, seq, boards: [{id, meta, targets}]}`; see
[Network traffic](../ops/network-traffic.md#slot-boards)) · `servicecue:lists` (the last save of
the ServiceCue layouts or roles, `{epoch, seq}`: a page reads both lists again on a frame)

**Pushed only when something happens:**

`pvp:time` (`{layers: [{uuid, remainingSec}]}`, each playing clip's time left, once a second while a clip plays; sent only while a client names it in its channel list, and not on a read that sent `pvp:status`) · `prodcom:transcript` · `prodcom:channels` · `slots:devices` · `integrations:state-changed` ·
`wireless:connections-changed` · `osc:targets-changed` ·
`rosstalk:targets-changed` · `scores:favourites-changed` ·
`rosstalk:simulated` · `automation:rules` · `cues` · `cues:all` ·
`automation:settings` · `automation:log` · `patch:updated` · `stageplots:updated` (the whole stage plots document, as `GET /api/stageplots` answers) · `stageplots:drafts` (`{drafts: [{plotId, savedAt}]}`, which plots have a kept draft, never the items; the editor reads `GET /api/stageplots/drafts` on mount) · `kiosk:devices` (`{scanning, seen, health}`; the Screens page and the sidebar's count of screens not set up refetch `/api/devices` on each, and a steady output's health does not push one) ·
`display:refresh` · `settings:allowedServiceTypeIds-changed` · `baptism:rebuilt` ·
`attendance:removed` · `service-timeline:removed` ·
`update:notice` · `propresenter:status:<id>` · `security:host-names`

`attendance:removed` and `service-timeline:removed` are `{serviceKey}`: that
service's attendance or timing record is gone from its store, so a list holding
it drops the row. Sent by a History delete, by a History merge for the record
it merged from, and, on `attendance:removed`, for an arrival-ramp record a
service going back emptied and removed (see
[Back-to-back services on one plan](../features/attendance-and-history.md#back-to-back-services-on-one-plan)).
Not sent for SPL records, which no page keeps a live list of. A browser keeping
the last `attendance:history` or `service-timeline:history` frame to hand a
page that subscribes later asks for the matching removal channel, and drops
that frame when a removal names its record. A removal sent while the stream is
down is never heard, so when a stream connects again its hello burst replaces
every frame still kept for a later page, read or not, and a tab drops a kept
frame no page in it reads when the stream it shares with other tabs comes back,
or when it goes back onto that stream from its own.

`security:host-names` is `{waiting, enforce}`, sent when a new name reaches the
server or the list or the switch changes; the Host names card and the sidebar's
count refetch `/api/security/host-names` on it. A name already waiting does not
push one per request.

`update:notice` is `{tag, count}`: a new release has appeared, sent once per
release and only while a browser is subscribed to it, so a release found
overnight with nobody connected is announced the next time somebody is. It is
not replayed on connect. `propresenter:status:<id>` is the status of one
ProPresenter instance other than the first, in the same shape as
`propresenter:status`; `propresenter:instances` lists them. Ross TSL and RossTalk
are outputs and publish no channel.

`baptism:rebuilt` fires once a baptism rebuild — the Baptisms page's own, a
save-failure note's, or History's whole-service rebuild — actually writes a
session, and when a History merge moves sessions onto the service it keeps:
`{serviceKey, ids}`, `ids` naming the sessions added, updated or moved.

Every status snapshot carries a `rev` counter so a hydrate read cannot overwrite
a newer push — see [Integrations](../integrations/README.md#the-snapshot-version).

`cues` is for a Home Assistant integration and carries two kinds of message:
`{type: "state", id, state, reason?, settling?, commanded?}` when a bound ON/OFF
pair's device changes — or when it enters or leaves its
[settle window](../integrations/companion.md#the-settle-window), which is a
change in what the reading is worth — and `{type: "manifest", version}` when the
rules change and
`/api/cues/manifest` should be re-read. `id` is the pair's base, as in
the manifest, and only pairs the manifest lists are pushed — a pair whose
**Home Assistant** switch is off is absent from this channel exactly as it is
from the manifest, though `/api/cues/states` still carries it. While at least
one client is subscribed the bound Companion variables are read every five
seconds and only changes are pushed; with nobody subscribed there is no timer
and nothing is read. A value that lands while a
pair is settling is read and pushed at once rather than at the next tick.

`cues:all` is the same two messages for the app's own Buttons, carrying
every pair including those hidden from Home Assistant (each with
`hiddenFromHome: true`). An integration reads `cues`; a panel reads `cues:all`.
Either channel having a subscriber starts the five-second read.

## Outside `/api`

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/photos?u=…[&s=N]` | Cached Planning Center photo proxy. `u` must be an `https` URL on `planningcenteronline.com`; anything else, and any redirect, is refused — it is not a general-purpose proxy (`400` without `u`, `404` for a photo it will not serve, `500` for a failed read). The `200` is `public, max-age=31536000, immutable`, except a full-size photo standing in for a smaller one Planning Center would not give, which is `no-cache`. `s` is the longest side the photo is drawn at, in device pixels, rounded up to 128, 192, 256, 384, 512 or 768; it scales `u`'s geometry down, never up, and anything else is ignored. Of `u`, only the host, path and a `g` of 1 to 1000 pixels a side are used; other parameters are dropped. The cache holds 250 MB and 5,000 files at most, enforced as each photo is written. See [Photos](../integrations/planning-center.md#photos) |
| GET | `/log` | The server's recent output, as a page, with a health strip and level/source filters. Token-gated when `STAGE_UTILITY_LOG_TOKEN` is set |
| GET | `/logs` | Redirects to `/log`, query string intact. Same gate, checked before the redirect — an unauthorised request is a 401, never a 302 into one |
| GET | `/api/log[?since=N]` | `{ lines, reset, latestSeq, checks }`. Same gate. Omit `since` for the whole buffer; pass the previous `latestSeq` to get only what is newer. `reset: true` means replace rather than append — you asked for everything, the buffer rolled past your cursor, or your cursor is above the newest line, which means it came from before a restart (`seq` is per-process and starts again at 1). `checks` is the health snapshot the page draws: version, uptime, app time zone, warning and error counts, and one entry per configured integration |
| GET | `/enroll?device=…&token=…` | Where a kiosk device asks which screen it is. Redirects to that screen on this server (`/<output id>?device=…`), or shows a holding page. A binding whose screen no longer exists gets the holding page and a `[kiosk]` line until it is released with `POST /api/devices/release` (Screens has no card for it) |
| GET | `/kiosk/install-linux.sh` \| `install-macos.sh` \| `install-windows.ps1` | The kiosk agent installers, with this server's address already in them |
| GET | `/kiosk/kiosk-windows.ps1` \| `kiosk-update-windows.ps1` | The [Windows kiosk's launcher](../kiosk-devices.md#the-windows-kiosks-launcher) and its updater, which the Windows installer downloads. The launcher's SHA-256 over these bytes is what `GET /api/machine-updates/check` compares a PC's with |
| GET | `/kiosk/StageUtilityOutput-arm64.zip` \| `StageUtilityOutput-x86_64.zip` | The Mac [output helper](../kiosk-devices.md#installing-the-mac-output-helper) for that architecture. Fetched once from the GitHub release matching this server's version, checked against the SHA-256 the releases API lists for that asset, cached under the data directory and served from there. `404` with the reason when it is not cached and the release cannot be reached, does not exist or does not list the zip; `502` when the release host answers any other status, the release lists the zip with no digest or a malformed one, or the download fails its checksum or the size limit or does not finish |
| GET | `/kiosk/StageUtilityOutput-arm64.zip.sha256` \| `StageUtilityOutput-x86_64.zip.sha256` | That zip's SHA-256, one `shasum` line (`<hex>  <zip name>`) built from the release's digest and cached per version; the release has no such file. The installer verifies the zip against it. Same `404` and `502` as the zip's for a release that cannot give the digest |
| GET | `/kiosk/StageUtilityOutput-arm64.zip.sig` \| `StageUtilityOutput-x86_64.zip.sig` \| `kiosk-windows.ps1.sig` | The release's [signature](../kiosk-devices.md#signed-updates) of that payload (RSA-3072, PKCS#1 v1.5, SHA-256, 384 bytes), which an updater verifies against the key it was installed with. Fetched once from the release matching this server's version, checked against the SHA-256 the releases API lists for it, cached beside the zips and served as it is. `404` with the reason when the release lists no signature or cannot be reached; `502` for any other answer, a mismatched digest or a file over 16 KiB |
| GET | `/kiosk/release-signing.pub.pem` \| `release-signing.pub.xml` | The public key release payloads are signed with, from `scripts/kiosk/release-signing.pub.pem` in this build: as PEM for a Mac, and as .NET's `<RSAKeyValue>` for Windows. The installers write it beside the updater they install. `500` when this build's file is not an RSA-3072 public key |
| GET | `/layout-images/:name` \| `/branding-images/:name` \| `/stageplot-images/:name` | Uploaded images, content-addressed and served immutable, with a `Content-Security-Policy` that sandboxes the file and allows no script: an SVG opened directly runs nothing |
| GET | `/manifest.webmanifest` | The web app manifest, built per request: `name` and `short_name` are the app name, so renaming the app renames the home-screen label on Android. `no-cache` |
| GET | `/apple-touch-icon.png` \| `/icon-192.png` \| `/icon-512.png` \| `/icon-maskable-512.png` | The home-screen icons the pages and the manifest name. The operator's own [tab and home-screen icon](../features/operator-app.md#branding) when one is set, else the built-in file, and the built-in file too when the stored one is missing. A query string is ignored. `no-cache`, so a new icon reaches the next install. The operator's icon carries the uploaded images' `Content-Security-Policy` |
| POST | `/api/layout-images` | Store an image and return its URL |
| GET | `/api/history/export` | The service report as a spreadsheet (`?from=&to=&include=…`, `include` a comma-separated choice of `services`, `attendance`, `items`, `spl` and `baptisms`; names it does not know are ignored). `from` and `to` are inclusive `YYYY-MM-DD` days, either left out or empty for an open end; anything else, including a day that does not exist, is a 400 |

Everything else is the app itself: `/<display id>` and `/<slug>` render a
screen, and the operator pages render the app — see
[Display URLs](../display-urls.md).
