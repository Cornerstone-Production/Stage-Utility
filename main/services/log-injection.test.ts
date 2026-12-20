// Nothing that arrives in an HTTP request reaches a log line unscrubbed.
//
// `/log` is a LAN-visible page, one record per line. A newline in outside data
// forges an entry that is indistinguishable from one the server wrote —
// precisely when the log matters most, with an operator reading it to work out
// what went wrong mid-service. `scrub()` exists for this and is deliberately
// written in a shape static analysis recognises as a barrier.
//
// It was applied across the route handlers and the Planning Center client and missed entirely
// in stage-controller, where 28 interpolations went straight to the console —
// including `setTimezone`, which CodeQL found as js/log-injection because the
// time zone comes off an HTTP body. The repeated-pattern drift CLAUDE.md calls
// this repo's most expensive recurring mistake.
//
// WHAT THIS FILE USED TO MISS, because the same drift happened to the guard:
//
//   - it read one LINE at a time, so a call wrapped as `console.log(` on one
//     line and the `${…}` on the next matched neither test. Run over
//     stage-controller.ts it reported 0 offenders against 22 real ones,
//     including the plan title on the auto-select line.
//   - integration-manager.ts, which folds a config object straight off an HTTP
//     body and warns with the rejected KEY, was not in the list at all.
//   - the list was held to `length > 8` while holding 24, so fifteen could
//     vanish in silence — the floor-with-slack CLAUDE.md names.
//   - `console.info` was absent, though log-buffer.ts captures it.
//   - only interpolations were checked, so moving the value into an ARGUMENT
//     stepped around the rule. routes/context.ts carried a comment saying
//     exactly that.
//
// The scan itself now lives in console-scan.ts, shared with
// pco-link-safety.test.ts, because these two had already drifted apart once.
//
// SCOPE, stated so the gap is deliberate rather than forgotten: this covers the
// files that see HTTP REQUEST data. The wireless drivers log device replies from
// the LAN — around 200 more interpolations — which is a different threat model
// (a mic receiver, not a browser) and a different change. They are not covered
// here and this file does not pretend otherwise. ProdCom is the exception: its
// frames carry text people type into an intercom, so prodcom-service.ts is
// scanned.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";

import ts from "typescript";

import { consoleCalls, describeOffender, formatStringOffenders, logOffenders } from "./console-scan.js";
import { REPO, scanSource } from "./fixtures/ast-scan.js";
import { scrub, scrubError } from "./scrub.js";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * The files an HTTP request's own data can reach, by path under main/services.
 *
 * Paths, not basenames: the walk below and this list now name a file the same
 * way, so `routes/context.ts` cannot be confused with a `context.ts` beside it
 * and a nested file reads as nested.
 *
 * Written out rather than counted, because a count says only how many there are
 * and this list's failure mode is one going missing. A new request-facing file
 * fails here until somebody adds it, which is the moment to ask whether its log
 * lines are scrubbed.
 */
const REQUEST_FACING = [
  // Converts Run an action Buttons on start, on a layout save and on
  // POST /api/views/import; a Button's label and action arrive in that body.
  "action-button-migration.ts",
  // Its refusal line names the actionId, which arrives verbatim in the body of
  // POST /api/action/invoke, and the detail can carry whatever a provider or an
  // action's own guard said back. It logged nothing at all until a refused
  // press started being surfaced on /log, which is when it acquired the
  // exposure.
  "action-invoke.ts",
  // Its import and export lines name service keys, session ids and reasons
  // out of the archive uploaded to POST /api/archive/inspect and /import.
  "archive/archive-bundle.ts",
  // Its refusal line names entry names, service keys and session ids out of
  // the archive uploaded to POST /api/archive/inspect and /import, scrubbed.
  "archive/archive-unzip.ts",
  // Its one warning names the serviceKey GET /api/baptism/lane was asked for,
  // verbatim off the query string.
  "archive/baptism-lane.ts",
  // Its title-fallback warning names a plan item TITLE read back out of the raw
  // archive, and POST /api/history/rebuild is what runs it.
  // Its one summary line names the serviceKey the replay was given, which
  // arrives verbatim in an HTTP body wherever a rebuild is triggered.
  "archive/rebuild-baptism.ts",
  "archive/rebuild.ts",
  // Its one line names the service keys it moves arrival counts between, built
  // from Planning Center ids, which arrive in an HTTP response body.
  "attendance-recorder.ts",
  "automation-engine.ts",
  // Its success line names the backup destination, typed into
  // POST /api/backup/schedule (and carried by a config restore).
  "backup-scheduler.ts",
  // Its one line carries the error the boot-time record repair rethrew, which can
  // quote a stored record: a service key, a file name, the text that failed to parse.
  "boot-reconcile.ts",
  // Its suppression line names the STORED rule that owns a built-in's cue name
  // — both the rule's name and the cue name are typed into an HTTP body.
  "builtin-cues.ts",
  "button-ownership.ts",
  // Fed by POST /api/events/subscribe with any cid; its one line is a count.
  "channel-reports.ts",
  "checklist-ticks-store.ts",
  "companion-reconcile.ts",
  // Its lines name a cue pair's base — a rule param typed into an HTTP body —
  // and the Companion variable names and VALUES it read back off a connection
  // whose label came out of Companion's own export.
  "companion-state-probe.ts",
  // Its read failure line carries whatever cue-states could not read, which
  // reaches Companion over HTTP with a variable name typed into a rule.
  "cue-live.ts",
  "cue-manifest.ts",
  // Logs the Companion variable name a cue is bound to, which arrives as a rule
  // param over HTTP.
  "cue-states.ts",
  "cue-tokens.ts",
  "event-poll.ts",
  // Reached by GET /api/events and POST /api/displays/presence; its lines are a count of open
  // streams, one the heartbeat could not record and one for the streams a refused name held,
  // all scrubbed.
  "event-stream.ts",
  // Its rebuild lines name a serviceKey, which arrives verbatim in an HTTP
  // body, and rebuildTimelineRecord reaches it with plan item titles.
  "history-edit.ts",
  // Its one line names how many undated baptisms a date-bounded export left out,
  // from POST/GET /api/history/export's range; scrubbed at the logger.
  "history-export.ts",
  // Its orphaned-edit warning names a serviceKey and the item ids inside it.
  "history-item-times.ts",
  // Its one line names a milestone LABEL, typed into an HTTP body by the
  // operator (POST /api/history/milestones).
  "history-milestones-store.ts",
  // Its one warning names a cue pair's base, which comes from a cue name typed
  // into an HTTP body.
  "home-assistant-yaml.ts",
  // Its snooze and unsnooze lines name the key, typed into POST /api/home/snoozes
  // (and the DELETE path); scrubbed, and the key must also match a fixed shape.
  "home-snoozes.ts",
  // Every line names a Host header: whatever name the sender chose, verbatim.
  "host-names.ts",
  "integration-manager.ts",
  // Its lines name a device id and the figures of a health report, both taken from
  // POST /api/devices/:id/health (the path and the body), and an output name and
  // hostname taken from a UDP probe.
  "kiosk-presence.ts",
  // An unauthenticated update check: a machine's own host name, versions and
  // failure reason, off the query string.
  "machine-updates.ts",
  // Its sent line names the groups, the sender and the TEXT of a message, all
  // typed into POST /api/messages; its refusal line carries the reason, which
  // can name an id off the wire.
  "messages-service.ts",
  // Its one warning counts the stored messages it could not read.
  "messages-store.ts",
  // Its one warning names the stored groups and quick messages that break a
  // limit, text the operator typed into PUT /api/messaging.
  "messaging-store.ts",
  // Names the OSC targets a view import switched on, from the body of POST /api/views/import.
  "osc-store.ts",
  // Every line names a file it serves (an allowlisted name) and what the release
  // host or the disk said back, which is text from outside.
  "output-helper-download.ts",
  "patch-store.ts",
  // The transport's lines name the URL asked for and what Planning Center said back.
  "pco-http.ts",
  // Its lines name a live item's title and the plan times' failure, read from Planning Center.
  "pco-live.ts",
  // Names a tag value and a tag-group error typed into Planning Center and read
  // back over HTTP, and a person id off a response body; scrubbed at the logger.
  "pco-prep-tags.ts",
  // Logs the outage lines its callers build from Planning Center's answers and the
  // names in them: service types, plans, a rundown part.
  "pco-read-cache.ts",
  "pco-services-api.ts",
  "person-directory.ts",
  // GET /photos?u= hands the caller's string to every one of its log lines: the
  // refusal, the redirect, the status, the size cap and the failed attempt each
  // name the URL, and the URL parser drops a newline before it checks the host,
  // so one with a newline in it is still fetched and still logged.
  "photo-cache.ts",
  // Its one line names the origin of a request URL a caller built wrongly, and a
  // credentialed fetch is handed URLs made from a host or id the operator typed
  // into Settings over HTTP.
  "pinned-origin.ts",
  "plan-export.ts",
  // Its lines name a channel, a frame's type and keys, an entry's source, the raw
  // PRODCOM_DEBUG frame and the error text ProdCom sends back, all off its socket
  // or REST replies.
  "prodcom-service.ts",
  // The request handler itself: its lines name a request's method and path, the
  // path a handler threw on and the error it threw.
  "remote-server.ts",
  // Its one line carries the error text a route's reply was shortened from, which
  // can be anything a request caused: scrubbed at the logger.
  "reply-error.ts",
  // restoredAround names a field and the value it held in a restored bundle, which
  // POST /api/config/import takes from anyone on the LAN.
  "restore-check.ts",
  // Names a wireless connection or a feed out of a restored bundle, which
  // POST /api/config/import takes from anyone on the LAN.
  "restore-credentials.ts",
  // The path is one of four fixed keys and the reference is read from settings,
  // but both are scrubbed: settings.json is a file an operator can edit by hand.
  "routes/app-icon-routes.ts",
  "routes/archive-routes.ts",
  "routes/automation-routes.ts",
  // Its save-all refusal names the board, whose id and name arrive in the body.
  "routes/board-routes.ts",
  "routes/branding-routes.ts",
  "routes/calendar-routes.ts",
  // Its two lines carry a tag and a message posted by a BROWSER — the most
  // request-facing thing in the tree. Both are scrubbed.
  "routes/client-log-routes.ts",
  "routes/context.ts",
  "routes/cue-routes.ts",
  // Logs nothing: it answers a path with a redirect or hands the request on.
  "routes/dev-clean-urls.ts",
  "routes/display-settings-routes.ts",
  "routes/history-routes.ts",
  // Logs nothing itself; the lines for a snooze are home-snoozes.ts's, above.
  // Listed because every routes/ file is.
  "routes/home-routes.ts",
  "routes/host-name-routes.ts",
  "routes/integration-routes.ts",
  "routes/kiosk-device-routes.ts",
  // Logs nothing: it redirects an API path and echoes the path and query into a
  // Location header, which Node refuses to write if either carries a control
  // character.
  "routes/legacy-api-routes.ts",
  // Logs nothing: it reads the request path and query and echoes them into a
  // Location header, which Node refuses to write if either carries a control
  // character.
  "routes/legacy-page-routes.ts",
  "routes/log-paths.ts",
  "routes/log-routes.ts",
  // Logs nothing itself; the lines for a send, a refusal and a cleared alert are
  // messages-service.ts's, above. Listed because every routes/ file is.
  "routes/messages-routes.ts",
  "routes/operator-paths.ts",
  "routes/plan-routes.ts",
  "routes/preset-routes.ts",
  "routes/proxy-routes.ts",
  "routes/rosstalk-routes.ts",
  "routes/route-harness.ts",
  // Logs nothing: it reads a creation body and answers a failure.
  "routes/screen-write.ts",
  // Logs nothing: it reads the page address and token off POST /api/servicecue/publish and
  // hands them to servicecue-publisher.ts, whose lines are below.
  "routes/servicecue-publish-routes.ts",
  "routes/servicecue-routes.ts",
  // Its lines name a background's name, which arrives on the upload's query
  // string, and ids off the path; every one is scrubbed.
  "routes/stageplots-routes.ts",
  "routes/state-routes.ts",
  "routes/status-routes.ts",
  "routes/system-routes.ts",
  // Logs nothing: it answers an unknown target id off the path as a 404 and
  // rethrows everything else.
  "routes/unknown-target.ts",
  // Its one outage line names the feed id off the proxied URL (validated
  // against the feed list first, so it is never an attacker's raw string)
  // and whatever the relay's own error said back.
  "routes/video-proxy-routes.ts",
  // Logs nothing today — every routes/ file is walked, so a new one forces this
  // decision rather than being found the day it first logs a feed name or a URL
  // typed into a POST /api/video/feeds body.
  "routes/video-routes.ts",
  "routes/view-routes.ts",
  // Its one line names a target or rule whose removal or switch-off was not
  // saved; the name arrives in the body of the request that made it.
  "saved-list.ts",
  // Its one warning names the screen whose embedded views run past the cap; the id is
  // scrubbed, and a reply request is what asks the question.
  "screen-reach.ts",
  // Both recorders (this one, and spl-recorder.ts after the next entry) name a
  // Planning Center PLAN ITEM TITLE on their re-run and carry-over lines. A title
  // is typed into Planning Center and arrives here in an HTTP response body —
  // outside data by every measure this file uses, and the same exposure
  // pco-http.ts, pco-live.ts and pco-services-api.ts are scanned for.
  "service-timeline-recorder.ts",
  // Its line names stored service type ids it leaves out, which arrived in the body of
  // POST /api/servicecue/config before that route checked them.
  "servicecue-config-store.ts",
  // Its lines name a build id and version read out of what Cloudflare holds, and Cloudflare's own
  // error words, which echo what a request carried. It never names a token.
  "servicecue-deployer.ts",
  // Its line names the fields a layout save or import dropped: keys of an HTTP body or of an
  // imported view file.
  "servicecue-layout-shape.ts",
  // Its lines name the host of the page address typed into POST /api/servicecue/publish,
  // a document key built from Planning Center ids, and whatever the page or the network
  // said back. It never names the token.
  "servicecue-publisher.ts",
  // Names the settings.json keys a restore dropped, out of a bundle anyone on the
  // LAN can post to POST /api/config/import.
  "settings-restore-check.ts",
  // Its one line names why a saved arrangement was refused, and the reason
  // quotes ids and headings a config restore put in the file.
  "sidebar-config-store.ts",
  // Names a stored slot it skips; see requestFacingFiles().
  "slot-shape.ts",
  "spl-recorder.ts",
  "stage-controller.ts",
  // The tidy runs after DELETE /api/stageplots/backgrounds/:id and a clean-up
  // PATCH; its lines name files on disk and error text, all scrubbed.
  "stageplots-files.ts",
  // Run by POST /api/stageplots/venues/:id/publish and the rest: its lines name a venue's
  // name, the page's host and whatever the page or the network said back. Never the secret.
  "stageplots-publish.ts",
  // Its one line names a build file it could not read, a path under the build
  // directory taken from a GET's URL.
  "static-files.ts",
  "timers.ts",
  // Its change line names a metric typed into POST /api/history/trends-prefs;
  // scrubbed, and the value must also match a fixed shape.
  "trends-prefs.ts",
  // The ffmpeg path is typed into PATCH /api/video/ffmpeg and reaches its
  // "not found at" and "found at" log lines.
  "video/ffmpeg-system.ts",
  // A feed NAME is typed into POST/PATCH /api/video/feeds and reaches this
  // file's own "is live"/"went offline"/B-frames log lines on a transition.
  "video/video-service.ts",
  "view-import.ts",
  // Counts the entries of a views.json, restorable from an uploaded backup,
  // that are not views.
  "views-store.ts",
  // A connection's name and an update's patch keys arrive in the body of
  // POST/PATCH /api/wireless/connections. It also logs what the drivers report,
  // which is why it was filed under DEVICE until a body reached its lines.
  "wireless-manager.ts",
  // The channel title on a successful Connect comes back from Google, not the
  // operator, but it is still external data reaching a log line.
  "youtube-connect.ts",
];

/**
 * Every non-test `.ts` under main/services that actually makes a console call,
 * or calls a logging helper that makes one for it, relative to this directory.
 *
 * Matched with the shared scan rather than on the word "console", so a file that
 * only talks about logging in a comment is not counted as logging.
 *
 * This exists because the list above described what the walk FOUND, not what
 * exists. `routes/` is walked, so a new route forces a decision; everything
 * outside it was four hardcoded paths, and a new service that logs wire data was
 * simply never looked at — with the exact-list assertion still green, because
 * the list and the walk agreed with each other about a set that was too small.
 * That is the failure mode this whole file is about, one level up.
 */
function loggingServices(dir = HERE, prefix = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...loggingServices(path.join(dir, entry.name), rel));
    else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      const text = readFileSync(path.join(dir, entry.name), "utf8");
      if (consoleCalls(text).length > 0 || helperLogs(rel, text)) out.push(rel);
    }
  }
  return out.sort();
}

/** Logging helpers that write a caller's text to the console: a file that calls
 *  one logs as surely as one that calls console. A call in the syntax tree, so a
 *  comment naming the helper does not count. */
const LOG_HELPERS = new Set(["logUpdateEvent"]);

function helperLogs(rel: string, text: string): boolean {
  const called = (n: ts.Node) => ts.isCallExpression(n) && ts.isIdentifier(n.expression) && LOG_HELPERS.has(n.expression.text);
  return scanSource(`main/services/${rel}`, called, text).length > 0;
}

/** Held to the same rule by a different guard. */
const ELSEWHERE = "held to this rule by pco-link-safety.test.ts, which scans every PCO client";

/** The scope this file's header already states, applied consistently. */
const DEVICE =
  "logs what a device, an appliance or a provider said back — the threat model the " +
  "wireless drivers are already excluded for at the top of this file, and a different change";

/**
 * The honest label. Being here is a decision RECORDED, not a clean bill of
 * health: keyed-record-store.ts logs a record's file name, and for some stores
 * that name comes from a key the operator typed. Moving one of these into the
 * scanned set is the cheap follow-up, and the exclusion is written down so
 * somebody can.
 */
const UNAUDITED =
  "logs its own operation and its own failures; not audited line by line — listed so " +
  "the set is closed, NOT certified clean";

/** Files that log and are deliberately NOT scanned, each with its reason. */
const NOT_SCANNED = new Map<string, string>([
  ["app-paths.ts", UNAUDITED],
  ["app-root.ts", UNAUDITED],
  ["archive/csv-appender.ts", UNAUDITED],
  // Its one line reports a failed save of automation-log.json itself — a
  // filesystem error (ENOSPC, EACCES) — never an entry's ruleName/detail/caller,
  // which is the operator-typed content an HTTP body can reach. Audited, not
  // just excused: there is nothing here for a request to put a newline into.
  [
    "automation-log.ts",
    "logs its own save failures only (a filesystem error), never an entry's content; audited",
  ],
  // Its one line is a count of entries in automation-rules.json that are not
  // rules, said once at start-up; no rule's text reaches it.
  ["automation-store.ts", "Audited: logs a count only"],
  [
    "baptism-store.ts",
    "logs one line, when a live append evicts a session to stay at the cap, and " +
      "interpolates only a count this file computed itself (merged.length minus the " +
      "kept length) — never a session id, a title or anything else a request could " +
      "have put a newline into. Audited, not just excused.",
  ],
  ["baptism-timer-service.ts", UNAUDITED],
  ["bar-config-store.ts", UNAUDITED],
  ["branding-image-store.ts", UNAUDITED],
  ["broadcaster.ts", UNAUDITED],
  ["cache-maintenance.ts", UNAUDITED],
  [
    "cache-prune.ts",
    "runs on a daily timer, not from a request: its one line names a cache label the " +
      "two callers hold as a literal, a count, and the first file system error, all scrubbed.",
  ],
  ["calendar-broadcaster.ts", UNAUDITED],
  ["companion-api.ts", DEVICE],
  ["config-snapshot.ts", UNAUDITED],
  ["data-store.ts", UNAUDITED],
  ["device-manager.ts", DEVICE],
  ["encryption.ts", UNAUDITED],
  // Writes the integrations' outage lines; the text is the subclass's, built
  // from what its device answered, under the same threat model as theirs.
  ["integration-base.ts", DEVICE],
  ["keyed-record-store.ts", UNAUDITED],
  // Its restore lines name only a binding's position and fixed limits, never a
  // device id, label or anything else out of the uploaded backup. Audited.
  [
    "kiosk-devices-store.ts",
    "restore lines name a binding's position and fixed limits only, never its text; audited",
  ],
  ["kiosk-duplicate-check.ts", DEVICE],
  ["kiosk-responder.ts", DEVICE],
  ["layout-image-store.ts", UNAUDITED],
  ["layout-library.ts", UNAUDITED],
  ["live-poller.ts", DEVICE],
  ["obs-protocol.ts", DEVICE],
  ["obs-service.ts", DEVICE],
  ["osc-manager.ts", DEVICE],
  ["pco-attachment-cache.ts", UNAUDITED],
  ["pco-calendar-service.ts", ELSEWHERE],
  ["propresenter-service.ts", DEVICE],
  ["pvp-service.ts", DEVICE],
  ["reaper-service.ts", DEVICE],
  ["reconcile-records.ts", UNAUDITED],
  // Its one line is a fixed sentence naming a test hook; no value reaches it.
  ["release-signing-key.ts", "one fixed sentence, with nothing interpolated"],
  ["resi-service.ts", DEVICE],
  ["rosstalk-manager.ts", DEVICE],
  ["scores-service.ts", DEVICE],
  // Its one line is a constant sentence: the followed-teams file has no list.
  ["scores-store.ts", "Audited: logs a constant line only"],
  ["secrets.ts", UNAUDITED],
  ["sensource-service.ts", DEVICE],
  [
    "service-activity.ts",
    "logs one fixed sentence when an unknown service state stops holding updates, interpolating only " +
      "the hold's length, a constant. Audited, not just excused.",
  ],
  ["service-recorder.ts", UNAUDITED],
  [
    "service-window.ts",
    "logs two fixed sentences when the schedule becomes unknown or known again, and " +
      "interpolates nothing. Audited, not just excused.",
  ],
  ["servicecue-layouts-store.ts", UNAUDITED],
  [
    "servicecue-publisher-instance.ts",
    "logs one sentence, when the address STAGE_UTILITY_CLOUDFLARE_API names is not usable, naming only " +
      "the fixed reason the address parser gives. An environment variable is the operator's, not a request's.",
  ],
  ["slots-store.ts", UNAUDITED],
  ["smaart-service.ts", DEVICE],
  [
    "stageplots-store.ts",
    "logs one fixed sentence when stageplots.json's overrides are not a list, naming nothing the file " +
      "or a request carries. Audited, not just excused.",
  ],
  [
    "store-file-adoption.ts",
    "logs two fixed sentences about file names that are literals in the store " +
      "declarations, never anything an HTTP request carries, plus an OS error message " +
      "returned to boot. Audited, not just excused.",
  ],
  ["stream-start-store.ts", UNAUDITED],
  ["tsl-service.ts", DEVICE],
  [
    "update-log.ts",
    "the updater's [updater] sink: logs the line its callers (updater.ts, update/*.ts) compose and " +
      "reads nothing itself, so what reaches it is audited, or not, at those callers.",
  ],
  // Split out of updater.ts with its log lines, so UNAUDITED as it was.
  ["update/git-strategy.ts", UNAUDITED],
  ["update/package-availability.ts", UNAUDITED],
  ["update/relaunch.ts", UNAUDITED],
  ["update/run-monitor.ts", UNAUDITED],
  [
    "update/running-notes.ts",
    "reached by GET /api/update/release-notes, whose request carries nothing it reads: its two " +
      "lines name the running tag, from package.json, and what GitHub, the network or the disk " +
      "said back. Audited, not just excused.",
  ],
  ["updater.ts", UNAUDITED],
  // acquire.ts logs nothing about a download or a checksum — relay-lifecycle.ts
  // (below) owns that, once per outage. It logs only when it clears an earlier
  // pin's files, once per removal, which happens once and not on every retry.
  [
    "video/acquire.ts",
    "logs the names of files and folders it found in the relay's own data directory " +
      "(the version folders and archives of earlier pins it removes) and the filesystem " +
      "error that stopped a removal — never HTTP data, since no route names a path here. " +
      "Every interpolated value still goes through scrub(): a hand-placed file's name is " +
      "the operator's, and a newline in it must not forge a log entry. Audited.",
  ],
  [
    "video/relay-lifecycle.ts",
    "logs the relay's own version (MediaMTX's startup banner, the same not-HTTP-data as " +
      "supervisor.ts below) and its bound ports, which ARE saved through PATCH " +
      "/api/video/ports — but ports.ts's own parsePorts() accepts only an integer 1024-" +
      "65535 for each, so nothing that reaches the log line can carry a newline. The one " +
      "free-text value, a busy port's holder, is port-holder.ts's own OS process " +
      "lookup — the DEVICE threat model below, not an HTTP body. Audited, not just excused.",
  ],
  [
    "video/supervisor.ts",
    "logs the leftover-relay pid it cleans up (its own bookkeeping file, never HTTP data) and " +
      "the relay CHILD PROCESS's own exit reason — MediaMTX's stdout/stderr, parsed by " +
      "RelayLogWatcher and never from an HTTP request the module itself handles (it owns no " +
      "route). The same shape as a device or provider talking back, since a LAN publisher's " +
      "stream key could in principle reach MediaMTX's own log — not audited line by line.",
  ],
  [
    "write-queue.ts",
    "logs one line, once per error code, when a directory refuses an fsync: the directory " +
      "of a file its caller writes (a store, a record, a backup), scrubbed, and an errno code. " +
      "Audited, not just excused.",
  ],
  ["youtube-service.ts", DEVICE],
]);

/** The files an HTTP request's own data can reach, as paths. */
function requestFacingFiles(): string[] {
  const routes = path.join(HERE, "routes");
  const inRoutes = readdirSync(routes)
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
    .map((f) => path.join(routes, f));
  // Sorted alphabetically by filename, one entry per line, each comment
  // directly above the file it explains, so two branches adding different
  // files touch different lines and merge cleanly.
  const files = [
    // Converts Run an action Buttons on start, on a layout save and on
    // POST /api/views/import; a Button's label and action arrive in that body.
    path.join(HERE, "action-button-migration.ts"),
    // Its refusal line names the actionId, which arrives verbatim in the body
    // of POST /api/action/invoke, and the detail can carry whatever a provider
    // or an action's own guard said back — both scrubbed at the logger. It
    // logged nothing at all until a refused press started being surfaced on
    // /log, which is when it acquired the exposure.
    path.join(HERE, "action-invoke.ts"),
    // Its import and export lines name service keys, session ids and reasons
    // out of an uploaded archive.
    path.join(HERE, "archive/archive-bundle.ts"),
    // Its refusal line names entry names, service keys and session ids out of
    // the archive uploaded to POST /api/archive/inspect and /import.
    path.join(HERE, "archive/archive-unzip.ts"),
    // Names the service keys it moves arrival counts between; see REQUEST_FACING.
    path.join(HERE, "attendance-recorder.ts"),
    // Rule names are typed into an HTTP body and action detail carries whatever a
    // provider or device said back, so the engine is request-facing in exactly the
    // sense this scan means. It logged nothing at all until a failed rule started
    // being surfaced on /log, which is when it acquired the exposure.
    path.join(HERE, "automation-engine.ts"),
    // Its success line names the backup destination, typed into POST /api/backup/schedule.
    path.join(HERE, "backup-scheduler.ts"),
    // Its one warning — spans left out of a damaged baptism.csv — names the
    // serviceKey GET /api/baptism/lane took off its query string, verbatim.
    path.join(HERE, "archive/baptism-lane.ts"),
    // Its one line carries the error the boot-time record repair rethrew, which can
    // quote a stored record; see REQUEST_FACING.
    path.join(HERE, "boot-reconcile.ts"),
    // Same exposure as cue-tokens: the built-in it declines to offer is named
    // beside the stored rule that owns the name, and a rule name and a cue name
    // both arrive in an HTTP body.
    path.join(HERE, "builtin-cues.ts"),
    // The rule it says was kept and the view it names are typed into an HTTP body
    // (a rule name, a view name), and the line is scrubbed at the logger.
    path.join(HERE, "button-ownership.ts"),
    // Fed by POST /api/events/subscribe, which anyone on the LAN can call with
    // any cid. Its one line carries only a count, scrubbed like everything else.
    path.join(HERE, "channel-reports.ts"),
    // The plan id and the checklist row label both arrive in an HTTP body. It
    // reached beta AFTER this scan's coverage half was written, and the coverage
    // half caught it on its first run against a tree that had it — which is the
    // whole reason that half exists.
    path.join(HERE, "checklist-ticks-store.ts"),
    // Every value on its lines is either a cue name — typed into an HTTP body
    // — or a Companion page name out of the export. Both reach `/log`.
    path.join(HERE, "companion-reconcile.ts"),
    // The learned variable name and the two values on its lines are read off
    // Companion over HTTP, and the pair's base is a cue name typed into an HTTP
    // body. See companion-state-probe.ts.
    path.join(HERE, "companion-state-probe.ts"),
    // Its read failure line carries whatever cue-states could not read, which
    // reaches Companion over HTTP with a variable name typed into a rule.
    path.join(HERE, "cue-live.ts"),
    // Scanned rather than excluded even though its one line carries a COUNT and
    // nothing else: the file is reached by `GET /api/cues/manifest`, and the
    // next line added to it will be under the scan rather than outside it.
    path.join(HERE, "cue-manifest.ts"),
    // Its lines name the Companion custom variable a cue pair is bound to and
    // the pair's base — a rule param typed into an HTTP body — and the value
    // Companion sent back.
    path.join(HERE, "cue-states.ts"),
    // A cue token's LABEL is typed into an HTTP body ("Home Assistant") and is
    // logged when the token is minted.
    path.join(HERE, "cue-tokens.ts"),
    // Holds a poll client's `cid`, whatever string a caller put on the
    // /api/events/poll query string. It logs nothing now (event-stream.ts says
    // the count), and is scanned so the next line added is under the scan.
    path.join(HERE, "event-poll.ts"),
    // Opens the streams GET /api/events asks for and takes the display heartbeat
    // POST /api/displays/presence carries. Its lines are counts and a screen-size
    // failure, scanned rather than excluded so the next line added is under the scan.
    path.join(HERE, "event-stream.ts"),
    // The ffmpeg path is typed into PATCH /api/video/ffmpeg and reaches its
    // "not found at" and "found at" log lines.
    path.join(HERE, "video/ffmpeg-system.ts"),
    // Every rebuild/merge line names a serviceKey, which arrives verbatim in an
    // HTTP body — POST /api/history/rebuild and /api/history/merge both take it
    // from the caller — and the rebuild it drives reaches plan item titles.
    path.join(HERE, "history-edit.ts"),
    // Its one line — a pair whose two halves press the same Companion button
    // with no state variable bound — names the pair's base, which is a cue name
    // typed into an HTTP body.
    // Its one line counts the undated baptisms a date-bounded export left out; the
    // range comes off the export request's query string.
    path.join(HERE, "history-export.ts"),
    // Its orphaned-edit warning names a serviceKey and the item ids inside it.
    // Both come from Planning Center over HTTP, and the itemId can also arrive
    // directly in a POST /api/history/item-times body.
    path.join(HERE, "history-item-times.ts"),
    // The milestone label on its one line is typed into an HTTP body by the
    // operator (POST /api/history/milestones), so a newline in one would forge
    // a `/log` entry. It is scrubbed at the logger.
    path.join(HERE, "history-milestones-store.ts"),
    path.join(HERE, "home-assistant-yaml.ts"),
    // Its snooze lines name a key typed into POST /api/home/snoozes.
    path.join(HERE, "home-snoozes.ts"),
    // Its lines name a request's Host header, which the sender writes freely: a
    // newline in one would forge a `/log` entry. Scrubbed at each line.
    path.join(HERE, "host-names.ts"),
    // POST /api/integrations/:id/config checks only that `config` is an object,
    // then foldConfigEntries warns with the rejected KEY. That key is an
    // attacker's string, verbatim, and this file was missing from the list.
    path.join(HERE, "integration-manager.ts"),
    // The device id on its health lines is the path of POST /api/devices/:id/health
    // (checked against the stored bindings first, but only after authorise), and its
    // figures come out of that request body; the output seen line names what a UDP
    // probe said. All scrubbed at the logger.
    path.join(HERE, "kiosk-presence.ts"),
    // Every line names what a machine on the network said about itself in an
    // unauthenticated update check: its host name, versions and why an update
    // failed, all off the query string.
    path.join(HERE, "machine-updates.ts"),
    // Its sent line names the groups, the sender and the TEXT of a message, all
    // typed into POST /api/messages; its refusal line carries the reason, which
    // can name an id off the wire.
    path.join(HERE, "messages-service.ts"),
    // Its one warning counts the stored messages it could not read.
    path.join(HERE, "messages-store.ts"),
    // Its one warning names the stored groups and quick messages that break a
    // limit, text the operator typed into PUT /api/messaging.
    path.join(HERE, "messaging-store.ts"),
    // Names the OSC targets a view import switched on, and those names arrive
    // in the body of POST /api/views/import.
    path.join(HERE, "osc-store.ts"),
    // Every line names a file it serves (an allowlisted name) and what the release
    // host or the disk said back, which is text from outside.
    path.join(HERE, "output-helper-download.ts"),
    // Each value it leaves out of patch.json is named with the sheet's and variant's names and
    // the override's key, which arrive in the body of POST /api/patch.
    path.join(HERE, "patch-store.ts"),
    // The transport's lines name the URL asked for and what Planning Center said back.
    path.join(HERE, "pco-http.ts"),
    // Its lines name a live item's title and the plan times' failure, read from Planning Center.
    path.join(HERE, "pco-live.ts"),
    // Names a tag value, an error and a person id read from Planning Center.
    path.join(HERE, "pco-prep-tags.ts"),
    // The outage lines of Planning Center's reads, built by their callers.
    path.join(HERE, "pco-read-cache.ts"),
    path.join(HERE, "pco-services-api.ts"),
    // Its lines name a by-person slot's person ID, which the operator types into
    // the slot editor and saves over HTTP; scrubbed at the logger.
    path.join(HERE, "person-directory.ts"),
    // The URL in `GET /photos?u=` is the caller's own string and is named by each
    // of this file's failure lines. Was excused as UNAUDITED until it was audited.
    path.join(HERE, "photo-cache.ts"),
    // Its one line names the origin of a request URL built from a host or id the
    // operator typed into Settings; scrubbed at the logger.
    path.join(HERE, "pinned-origin.ts"),
    // A plan export's log line names the service type, which comes from Planning
    // Center over HTTP; the query that asks for it is an HTTP request.
    path.join(HERE, "plan-export.ts"),
    // Off a ProdCom socket or REST reply; see REQUEST_FACING.
    path.join(HERE, "prodcom-service.ts"),
    // Its one summary line names the serviceKey the replay was handed, which
    // arrives verbatim in an HTTP body wherever a baptism rebuild is triggered
    // — the same exposure history-edit.ts carries.
    path.join(HERE, "archive/rebuild-baptism.ts"),
    // The same exposure as the two recorders, from the other end: its
    // title-fallback warning names a Planning Center plan item TITLE, read back
    // out of the raw archive, and POST /api/history/rebuild is what runs it.
    path.join(HERE, "archive/rebuild.ts"),
    // The request handler: its lines name a request's method and path; see REQUEST_FACING.
    path.join(HERE, "remote-server.ts"),
    // Its one line carries the error text a route's reply was shortened from, which
    // can be anything a request caused: scrubbed at the logger.
    path.join(HERE, "reply-error.ts"),
    // restoredAround names a field and its value out of a bundle that
    // POST /api/config/import takes from anyone on the LAN.
    path.join(HERE, "restore-check.ts"),
    // Its lines name a wireless connection or a feed out of a bundle that
    // POST /api/config/import takes from anyone on the LAN.
    path.join(HERE, "restore-credentials.ts"),
    // Its one line names a target or rule whose removal or switch-off was not
    // saved; the name arrives in the body of the request that made it.
    path.join(HERE, "saved-list.ts"),
    // Its one warning names the screen whose embedded views run past the cap; the id is
    // scrubbed, and a reply request is what asks the question.
    path.join(HERE, "screen-reach.ts"),
    // Both recorders log a Planning Center plan item TITLE — on the re-run line
    // and, for the timeline, on the carried-over-item line. A title is typed
    // into Planning Center and reaches this process in an HTTP response body.
    path.join(HERE, "service-timeline-recorder.ts"),
    // Its line names the stored service type ids it leaves out, which arrived in the
    // body of POST /api/servicecue/config before that route checked them.
    path.join(HERE, "servicecue-config-store.ts"),
    // Its lines name what Cloudflare answered; see REQUEST_FACING.
    path.join(HERE, "servicecue-deployer.ts"),
    // Its line names the fields a layout save dropped, which are keys of the body of
    // POST /api/servicecue/layouts or of an imported view file.
    path.join(HERE, "servicecue-layout-shape.ts"),
    // Its lines name the host of the page address typed into POST /api/servicecue/publish
    // and whatever the page or the network said back; see REQUEST_FACING.
    path.join(HERE, "servicecue-publisher.ts"),
    // Its one line names the settings.json keys it dropped, which arrive in a
    // bundle POST /api/config/import takes from anyone on the LAN.
    path.join(HERE, "settings-restore-check.ts"),
    // Its one line says why a saved arrangement was refused, quoting ids and
    // headings a config restore put in the file.
    path.join(HERE, "sidebar-config-store.ts"),
    // Names a stored slot it skips: the board id, service type, plan id and a
    // saved layout's name, each of which arrived in a request body.
    path.join(HERE, "slot-shape.ts"),
    path.join(HERE, "spl-recorder.ts"),
    path.join(HERE, "stage-controller.ts"),
    // Run by the stage-plot delete and clean-up routes; logs file names and errors.
    path.join(HERE, "stageplots-files.ts"),
    // Its lines name a venue typed into the editor and what the page said back; see REQUEST_FACING.
    path.join(HERE, "stageplots-publish.ts"),
    // Names an unreadable build file from a GET's URL; see REQUEST_FACING.
    path.join(HERE, "static-files.ts"),
    // A cadence it clamps can come from a setting an HTTP body saved.
    path.join(HERE, "timers.ts"),
    // Its change line names a metric typed into POST /api/history/trends-prefs.
    path.join(HERE, "trends-prefs.ts"),
    // A feed NAME is typed into POST/PATCH /api/video/feeds and reaches this
    // file's own "is live"/"went offline"/B-frames log lines on a transition.
    path.join(HERE, "video/video-service.ts"),
    // Every value on its three log lines comes out of an UPLOADED FILE — the
    // service type name and id, a patch sheet's name, a variant's name. It
    // logged nothing at all before the plan import, which is when it acquired
    // the exposure.
    path.join(HERE, "view-import.ts"),
    // Its one warning counts the entries of a views.json, restorable from an
    // uploaded backup, that are not views.
    path.join(HERE, "views-store.ts"),
    // A connection's name and an update's patch keys arrive in an HTTP body.
    path.join(HERE, "wireless-manager.ts"),
    // The channel title on a successful Connect is read back from Google over
    // HTTP, not typed by the operator, but it is still external data reaching
    // a log line the same way a device's reply would.
    path.join(HERE, "youtube-connect.ts"),
  ];
  return [...files, ...inRoutes];
}

/** The hand-written part of {@link requestFacingFiles}, for the sortedness check below. */
const REQUEST_FACING_LITERAL = requestFacingFiles().filter((f) => !f.includes(`${path.sep}routes${path.sep}`));

describe("log injection at the request boundary", () => {
  const files = requestFacingFiles();

  it("the scan reads exactly the set of files it is meant to", () => {
    // Guards the walk. An empty or shrunken list would make the assertion below
    // vacuous — how a route-coverage scan in this repo once went green while
    // missing the route it was written for. EXACT, not a floor: this list was
    // held to `> 8` while holding 24.
    assert.deepEqual(
      files.map((f) => path.relative(HERE, f)).sort(),
      [...REQUEST_FACING].sort(),
      "the request-facing set has changed; add the new file to REQUEST_FACING deliberately, " +
        "having first checked that its log lines are scrubbed",
    );
  });

  it("REQUEST_FACING and the hand-written half of requestFacingFiles() stay sorted", () => {
    // Both lists are read and merged by branch-adding, not by whole-file
    // rewrite: two branches each adding a different file touch different
    // lines and merge cleanly only if the list stays alphabetical.
    assert.deepEqual(
      REQUEST_FACING,
      [...REQUEST_FACING].sort(),
      "keep this list sorted so two branches adding entries merge cleanly",
    );
    const literalBasenames = REQUEST_FACING_LITERAL.map((f) => path.basename(f));
    assert.deepEqual(
      literalBasenames,
      [...literalBasenames].sort(),
      "keep this list sorted so two branches adding entries merge cleanly",
    );
  });

  it("and every service that logs at all is either scanned or excluded on purpose", () => {
    // The boundary itself, DERIVED rather than declared. The list above is only
    // as good as the walk that feeds it: `routes/` is read off disk, so a new
    // route forces a decision, but everything outside it was four hardcoded
    // paths — and a new service logging wire data was never looked at while this
    // suite stayed green, because the list and the walk agreed with each other
    // about a set that was too small.
    //
    // It has already happened: checklist-ticks-store.ts arrived logging a plan
    // id and a row label that both come off the wire, CodeQL found an unscrubbed
    // interpolation in it, and nothing here would ever have opened the file.
    //
    // Both directions are asserted, so neither half can drift. Nothing that logs
    // may be unaccounted for; and no exclusion may name a file that has stopped
    // logging or stopped existing — which is also what catches a walk that
    // silently returns nothing, since every exclusion would then be stale.
    const logging = loggingServices();
    const scanned = new Set(files.map((f) => path.relative(HERE, f)));

    const unaccounted = logging.filter((f) => !scanned.has(f) && !NOT_SCANNED.has(f));
    assert.deepEqual(
      unaccounted,
      [],
      "these files under main/services log and nothing has decided whether an HTTP request " +
        "can reach what they log. Add each to requestFacingFiles() or to NOT_SCANNED with a " +
        `reason:\n  ${unaccounted.join("\n  ")}`,
    );

    const stale = [...NOT_SCANNED.keys()].filter((f) => !logging.includes(f)).sort();
    assert.deepEqual(
      stale,
      [],
      `these exclusions name a file that no longer logs, or no longer exists:\n  ${stale.join("\n  ")}`,
    );
  });

  it("NOT_SCANNED stays sorted", () => {
    const keys = [...NOT_SCANNED.keys()];
    assert.deepEqual(
      keys,
      [...keys].sort(),
      "keep this list sorted so two branches adding entries merge cleanly",
    );
  });

  it("every value reaching a log line in every one of them is scrubbed", () => {
    const offenders = files.flatMap((f) =>
      logOffenders(readFileSync(f, "utf8")).map((o) => describeOffender(path.basename(f), o)),
    );
    assert.deepEqual(
      offenders,
      [],
      `these log outside data unscrubbed — a newline in any of them forges a log line:\n  ${offenders.join("\n  ")}`,
    );
  });

  it("scrub really does neutralise a forged line", () => {
    // The barrier itself, not just its presence. Asserting only that scrub() is
    // CALLED would pass on a scrub() that returned its input unchanged.
    const forged = "Europe/London\n[stage-controller] plan switched to 12345";
    const safe = scrub(forged);
    assert.doesNotMatch(safe, /\n/, "a newline survived scrub");
    assert.match(safe, /\\n/, "the newline should be escaped and visible, not silently dropped");
  });

  it("scrubError keeps the stack and still neutralises the line", () => {
    // The reason the argument rule could be applied to `console.error("…:", err)`
    // without losing what an operator reads at 9am on a Sunday: log-buffer
    // renders a raw Error as `err.stack`, every line of it its own record, and
    // scrub() alone would answer that by throwing the stack away.
    const err = new Error("upstream said\n[stage-controller] plan switched to 12345");
    const safe = scrubError(err);
    assert.doesNotMatch(safe, /\n/, "a newline survived scrubError");
    assert.match(safe, /upstream said/, "the message should still be readable");
    assert.ok(safe.includes("log-injection.test.ts"), `the stack did not survive: ${safe}`);
  });
});

/**
 * The sites that build a format string out of a value and are allowed to,
 * because the value is the app's own.
 *
 * `console.log(fmt, …rest)` reads `fmt` as a format string, so a `%s` in it
 * consumes one of the arguments that follow. The rule therefore covers EVERY
 * service that logs, not just the request-facing ones — unlike the scrub rules
 * it needs no judgement about a value's provenance to CHECK, only to excuse.
 *
 * Each entry names the interpolated value and why it cannot carry a `%`. A
 * constant, a fixed union member, a number and an errno code are all things the
 * app produced; none is a string somebody typed. Anything that is not on that
 * list belongs in an argument.
 */
const FORMAT_STRING_ALLOWED = new Map<string, string>([
  ["app-paths.ts", "two paths built from constants"],
  ["branding-image-store.ts", "`key`, iterated out of the constant BRANDING_IMAGE_KEYS"],
  ["broadcaster.ts", "`channel`, a member of the fixed channel union"],
  ["live-poller.ts", "`who`, the internal name of the caller that ticked"],
  ["osc-manager.ts", "a port number"],
]);

describe("a value never becomes the format string", () => {
  it("in any service that logs, not only the request-facing ones", () => {
    // The third rule, swept wider than the other two.
    //
    // `console.error(`[x] row ${scrub(label)} failed:`, scrubError(err))` passes
    // both scrub rules and still loses the error, because a checklist row
    // reading "Batteries 100% charged" puts a `%s` in the format string and the
    // `%s` eats the argument after it. The operator is told that something
    // failed and not told why. scrub() cannot help: `%` is an ordinary
    // character and comes through it untouched. The value is safe; the POSITION
    // is not.
    //
    // Keyed by FILE, not by line: a line number breaks on any edit above it,
    // and the fact under test is which files still do this. A second site in an
    // allowed file also fails, because the same key then appears twice on one
    // side of the comparison and once on the other.
    const sites = loggingServices().flatMap((rel) =>
      formatStringOffenders(readFileSync(path.join(HERE, rel), "utf8")).map(
        (o) => `${rel}  ${o.line}  ${o.text}`,
      ),
    );
    const files = sites.map((s) => s.split("  ")[0]).sort();
    assert.deepEqual(
      files,
      [...FORMAT_STRING_ALLOWED.keys()].sort(),
      "a console call interpolates into its format string with further arguments after it. " +
        "Move the value into an argument and leave the format string a literal, or add it to " +
        `FORMAT_STRING_ALLOWED with the reason its value cannot carry a '%':\n  ${sites.join("\n  ")}`,
    );
  });
});

describe("server.ts", () => {
  // server.ts is outside main/services, so the walk above never reaches it, and
  // it is where the boot-time repair's rethrown error was logged raw. A script
  // that cannot be imported cannot be driven, so this is the one place a source
  // scan is the right tool: the scan itself is the shared one, matching on the
  // value reaching the console and not on the word "scrub" appearing anywhere.
  it("scrubs every value it logs, and keeps a value out of every format string", () => {
    const source = readFileSync(path.join(HERE, "../../server.ts"), "utf8");
    assert.ok(consoleCalls(source).length > 0, "the scan found no console calls in server.ts: it is not reading it");
    const offenders = logOffenders(source).map((o) => describeOffender("server.ts", o));
    assert.deepEqual(
      offenders,
      [],
      `server.ts logs unscrubbed values, so a newline in one forges a log line:\n  ${offenders.join("\n  ")}`,
    );
  });

  it("never hands console a rejection as a bare .catch handler", () => {
    // `.catch(console.error)` is a console call the scan above cannot see: there
    // is no `console.error(` in the text. It logs the raw Error, whose stack
    // carries the message with every newline in it.
    const source = readFileSync(path.join(HERE, "../../server.ts"), "utf8");
    assert.deepEqual(source.match(/\.catch\(console\.\w+\)/g) ?? [], []);
  });
});

/**
 * Every place under main/ that hands console an ERROR without scrubbing it, one
 * entry per line, sorted: the sites that belong to files another change is
 * working in, left for it, not sites that are fine. A fixed site comes off this
 * list; a new one cannot go on it without somebody saying why here.
 *
 * Narrower than the request-facing scan above on purpose. That one asks "is this
 * value outside data" and has to be told by hand; this asks the one question the
 * code answers itself: is the value an Error, an errorMessage() or a `.message`.
 * An error's text routinely quotes what failed (a file name, a device's reply, a
 * record's key), and log-buffer renders a raw Error as its stack, so a newline in
 * the message becomes a second record on /log. It reaches only a console call
 * naming the error itself: a message passed through a helper (`noteOutage(msg)`)
 * is out of its sight.
 */
const UNSCRUBBED_ERRORS_LEFT: string[] = [];

describe("an error never reaches console unscrubbed anywhere under main/", () => {
  const MAIN = path.join(HERE, "..");

  function sources(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) return sources(full);
      return e.name.endsWith(".ts") && !e.name.endsWith(".test.ts") && !e.name.endsWith(".d.ts") ? [full] : [];
    });
  }

  const isErrorShaped = (text: string): boolean =>
    /^(err|error|e|ex|rescueErr|cause|failed)\d*$/.test(text) ||
    /^String\((err|e|error)\)/.test(text) ||
    /errorMessage\(|\.message\b|instanceof Error/.test(text);

  it("holds exactly the sites listed above", () => {
    const found = sources(MAIN)
      .flatMap((f) =>
        logOffenders(readFileSync(f, "utf8"))
          .filter((o) => o.kind !== "format-string" && isErrorShaped(o.text.replace(/^\$\{|\}$/g, "").replace(/scrub\(errorMessage\([^()]*\)(, \d+)?\)/g, "")))
          .map((o) => `${path.relative(MAIN, f).split(path.sep).join("/")}  ${o.kind}  ${o.text}`),
      )
      .sort();
    assert.deepEqual(found, [...UNSCRUBBED_ERRORS_LEFT].sort());
  });

  it("keeps the list sorted", () => {
    assert.deepEqual(UNSCRUBBED_ERRORS_LEFT, [...UNSCRUBBED_ERRORS_LEFT].sort());
  });
});

/**
 * Every JSON.parse and Response.json() under main/ (and server.ts) that neither
 * goes through parse-json.ts nor sits directly in a try whose catch takes no
 * binding, as `<file>:<function>`, one per line, sorted. Empty: a new one goes
 * through parseJson instead, or on this list with the reason it holds nothing
 * that may not be logged.
 *
 * V8's parse message quotes the text around the fault, and the texts parsed here
 * include settings.json, config snapshots and token answers: credentials. A raw
 * parse whose error escapes reaches the log however it travels (logged, as a
 * cause, rejected to a caller that logs, in a reply), which no scan of console
 * calls can follow. So the rule is on the parse: its error either never gets a
 * name or is a JsonParseError, which says where and never what.
 */
const RAW_PARSES_LEFT: string[] = [];

describe("a JSON parse error never carries the text it failed on", () => {
  const isFunctionLike = (n: ts.Node): boolean =>
    ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n) ||
    ts.isConstructorDeclaration(n) || ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n);

  /** `JSON`, `globalThis.JSON`, `global.JSON` or `window.JSON`. */
  const isJson = (n: ts.Node): boolean => {
    const e = ts.skipPartiallyEmittedExpressions(n);
    if (ts.isParenthesizedExpression(e)) return isJson(e.expression);
    if (ts.isIdentifier(e)) return e.text === "JSON";
    return ts.isPropertyAccessExpression(e) && e.name.text === "JSON" && ts.isIdentifier(e.expression) && ["globalThis", "global", "window"].includes(e.expression.text);
  };
  /** The member a property or element access names, when it is spelled out. */
  const memberName = (n: ts.Node): string | null =>
    ts.isPropertyAccessExpression(n) ? n.name.text : ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression) ? n.argumentExpression.text : null;

  /**
   * Every way to reach a parse that can throw V8's message: JSON's `parse` however it is
   * reached (`JSON.parse`, `JSON["parse"]`, `globalThis.JSON.parse`, destructured out of
   * JSON), and any `.json` member, called or not (`r.json()`, `r.json.bind(r)`,
   * `Response.prototype.json.call(r)`), except one called with arguments, which is not
   * Response's. Only a no-argument `.json()` call can be excused, by errorDropped.
   */
  const isRawParse = (n: ts.Node): boolean => {
    if ((ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) && memberName(n) === "parse" && isJson(n.expression)) return true;
    if ((ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) && memberName(n) === "json") {
      // Response.json() takes no argument: `this.json(url, init)` is a service's own
      // fetch helper (resi, youtube), which parses through parse-json.ts.
      return !(ts.isCallExpression(n.parent) && n.parent.expression === n && n.parent.arguments.length > 0);
    }
    if (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent) && ts.isVariableDeclaration(n.parent.parent)) {
      const init = n.parent.parent.initializer;
      const key = n.propertyName ?? n.name;
      const named = ts.isIdentifier(key) || ts.isStringLiteralLike(key) ? key.text : null;
      return named === "parse" && init !== undefined && isJson(init);
    }
    return false;
  };

  /** `node` through any parentheses or type assertions around it. */
  const outer = (node: ts.Node): ts.Node => {
    let n = node;
    while (ts.isParenthesizedExpression(n.parent) || ts.isAsExpression(n.parent) || ts.isNonNullExpression(n.parent) || ts.isTypeAssertionExpression(n.parent) || ts.isSatisfiesExpression(n.parent)) n = n.parent;
    return n;
  };

  /**
   * Is the error this parse can throw dropped unnamed? A `.json()` call: when it is
   * `.json().catch(() => …)`, or AWAITED inside a try (same function) whose catch has no
   * binding; a returned, un-awaited `.json()` rejects after the try is gone. A
   * `JSON.parse(…)` call: when inside such a try. A reference that is not called
   * (`.then(JSON.parse)`, `r.json.bind(r)`, a destructured `parse`) never is.
   */
  const errorDropped = (raw: ts.Node): boolean => {
    if (ts.isBindingElement(raw)) return false;
    const call = ts.isCallExpression(raw.parent) && raw.parent.expression === raw ? raw.parent : null;
    if (!call) return false;
    const isJsonCall = memberName(raw) === "json";
    const via = outer(call).parent;
    if (isJsonCall && (ts.isPropertyAccessExpression(via) && via.name.text === "catch" && ts.isCallExpression(via.parent))) {
      const handler = via.parent.arguments[0];
      if (handler && (ts.isArrowFunction(handler) || ts.isFunctionExpression(handler)) && handler.parameters.length === 0) return true;
    }
    let from: ts.Node = call;
    if (isJsonCall) {
      if (!ts.isAwaitExpression(via)) return false;
      from = via;
    }
    for (let n: ts.Node = from; n.parent; n = n.parent) {
      if (isFunctionLike(n.parent)) return false;
      if (ts.isTryStatement(n.parent) && n.parent.tryBlock === n) {
        return n.parent.catchClause !== undefined && n.parent.catchClause.variableDeclaration === undefined;
      }
    }
    return false;
  };

  function tsFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) return tsFiles(full);
      return /\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) && !e.name.endsWith(".d.ts") ? [full] : [];
    });
  }

  const rawParses = (files: string[]): string[] =>
    files
      .map((f) => path.relative(REPO, f).split(path.sep).join("/"))
      // parse-json.ts is the rule; fixtures and harnesses are test support, never shipped.
      .filter((rel) => rel !== "main/services/parse-json.ts" && !rel.includes("/fixtures/") && !rel.endsWith("-harness.ts"))
      .flatMap((rel) => scanSource(rel, isRawParse).filter(({ node }) => !errorDropped(node)).map(({ at }) => at))
      .sort();

  it("holds exactly the raw parses listed above", () => {
    const found = rawParses([...tsFiles(path.join(REPO, "main")), path.join(REPO, "server.ts")]);
    assert.deepEqual(
      found,
      RAW_PARSES_LEFT,
      "a JSON.parse or Response.json() whose error can carry the text it failed on: use parseJson / parseJsonResponse " +
        "(parse-json.ts), or drop the error unnamed (`catch {`):\n  " + found.join("\n  "),
    );
  });

  it("sees a raw parse in each shape it guards, and passes the three that drop the error", () => {
    const probe = (text: string) => scanSource("probe.ts", isRawParse, text).filter(({ node }) => !errorDropped(node)).map(({ at }) => at);
    assert.deepEqual(probe("function a(t: string) { try { return JSON.parse(t); } catch (err) { console.error(err); } }"), ["probe.ts:a"]);
    assert.deepEqual(probe("async function b(r: Response) { return await r.json(); }"), ["probe.ts:b"]);
    assert.deepEqual(probe("const c = (p: Promise<string>) => p.then(JSON.parse);"), ["probe.ts:c"]);
    // A callback inside the try throws later, past the catch.
    assert.deepEqual(probe("function d(t: string) { try { return [1].map(() => JSON.parse(t)); } catch { return null; } }"), ["probe.ts:d"]);
    assert.deepEqual(probe("function e(t: string) { try { return JSON.parse(t); } catch { return null; } }"), []);
    assert.deepEqual(probe("async function f(r: Response) { return r.json().catch(() => ({})); }"), []);
    assert.deepEqual(probe("async function g(r: Response) { try { return await r.json(); } catch { return null; } }"), []);
    // Six more shapes, each one a parse that can throw V8's message where it is seen.
    assert.deepEqual(probe("function h(t: string) { const { parse } = JSON; return parse(t); }"), ["probe.ts:h"]);
    assert.deepEqual(probe("function i(t: string) { return JSON[\"parse\"](t); }"), ["probe.ts:i"]);
    assert.deepEqual(probe("function j(t: string) { return globalThis.JSON.parse(t); }"), ["probe.ts:j"]);
    assert.deepEqual(probe("async function k(r: Response) { const j = r.json.bind(r); return j(); }"), ["probe.ts:k"]);
    assert.deepEqual(probe("async function l(r: Response) { return Response.prototype.json.call(r); }"), ["probe.ts:l"]);
    // Returned, not awaited: the rejection lands after the try has finished.
    assert.deepEqual(probe("async function m(r: Response) { try { return r.json(); } catch { return null; } }"), ["probe.ts:m"]);
    assert.deepEqual(probe("class N { json(u: string) { return u; } n() { return this.json(\"/x\"); } }"), [], "a helper taking a URL is not Response.json");
  });

  it("keeps the list sorted", () => {
    assert.deepEqual(RAW_PARSES_LEFT, [...RAW_PARSES_LEFT].sort());
  });
});
