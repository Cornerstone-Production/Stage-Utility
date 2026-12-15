// Enrolment: the one URL a kiosk device ever opens, and the API behind Devices.
//
// The device's URL never changes. `/enroll?device=<id>&token=<t>` either
// redirects to the display it is bound to, or shows the holding screen — so the
// SD card holds no display number and the server decides what a screen shows.

import { type RouteCtx, json, error, readBody, readJsonObject, readObjectBody, replyFailure } from "./context.js";
import { BindingsRestoring, MAX_DEVICE_ID, MAX_LABEL, bindingWritesHeld, kioskDevicesStore, authorise, claim, release, findById, findByOutput, matchByMac, withoutTokens, pinSecret, setEnabled, updateDevices } from "../kiosk-devices-store.js";
import { seenDevices, startScan, stopScan, scanning, forgetSeen, rememberSecret, secretFor, rememberScreen, recordHealth, noteSwitchAnswer, takeChange, forgetChange, healthList, forgetHealth, firstSecretMismatch, forgetSecretMismatch, forgetSecret, announceDevices } from "../kiosk-presence.js";
import { MachineUpdates, minutes, parseCheck, REPORT_TTL_MS } from "../machine-updates.js";
import { serviceActivity } from "../service-activity.js";
import { serviceWindow } from "../service-window.js";
import { parseHealthReport } from "../output-health.js";
import { headerValue } from "../http-origin.js";
import { screenFromQuery, describeScreen } from "../kiosk-screen-size.js";
import { holdingScreen } from "../kiosk-holding-screen.js";
import { stageController } from "../stage-controller.js";
import type { CreateScreenInput } from "../../types/views.js";
import { answerScreenWriteFailure, CREATE_SCREEN_FIELDS, readCreateScreenBody, refuseMode } from "./screen-write.js";
import { errorMessage } from "../errors.js";
import { StoreReadError } from "../data-store.js";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import * as crypto from "node:crypto";
import { pipeline } from "node:stream/promises";
import * as path from "node:path";
import { APP_ROOT } from "../app-root.js";
import { getUserDataPath } from "../app-paths.js";
import { OutputHelperDownloads, parseHelperPath } from "../output-helper-download.js";
import { pkgVersion } from "../updater.js";
import { readSigningKey } from "../release-signing-key.js";
import { scrub, scrubCause } from "../scrub.js";
import { isSafeKey } from "../safe-key.js";
import { isOneLine } from "../../types/is-record.js";
import { isStamped, originFromHost, stampOrigin } from "../kiosk-installer-origin.js";

/** Exactly what may be served from scripts/kiosk. An allowlist rather than a
 *  path join, because this reads a file from disk on request. */
const KIOSK_INSTALLERS = new Set(["install-linux.sh", "install-macos.sh", "install-windows.ps1", "kiosk-windows.ps1", "kiosk-update-windows.ps1"]);

/** What each Mac helper and Windows kiosk last said about its updates. Runtime;
 *  see machine-updates.ts. A change pushes a `kiosk:devices` frame, which is the
 *  channel Screens already refetches on. */
const machineUpdates = new MachineUpdates(announceSoon);

/** One `kiosk:devices` frame for a burst of machine changes, at most one a second:
 *  the check is open, and a sender minting new machine ids must not turn each
 *  into a broadcast to every Screens page. */
let announceTimer: ReturnType<typeof setTimeout> | null = null;
function announceSoon(): void {
  if (announceTimer) return;
  announceTimer = setTimeout(() => {
    announceTimer = null;
    announceDevices();
  }, 1000);
  announceTimer.unref?.();
}

/** Where every kiosk script this route serves lives. */
const kioskScript = (name: string): string => path.join(APP_ROOT, "scripts", "kiosk", name);

/** The SHA-256 of the Windows launcher as served, byte for byte: what a Windows
 *  kiosk compares its own copy against. */
async function windowsLauncherDigest(): Promise<string> {
  return crypto.createHash("sha256").update(await readFile(kioskScript("kiosk-windows.ps1"))).digest("hex");
}

type LauncherCheck = "verified" | "mismatch" | "unchecked";

/** Each pairing of signature and launcher already checked, by their digests, so
 *  each outcome is said once, not on every Windows kiosk's request. A Map: the key
 *  is derived from files a request caused to be fetched. */
const launcherChecks = new Map<string, LauncherCheck>();

/**
 * Whether the launcher this server serves is the one the release signed, checked
 * against the key in this build. A mismatch is said on a tagged line: every
 * Windows kiosk would refuse that launcher as "signature invalid", and nothing
 * else on the server would show why. The signature is served whatever this
 * finds, since the kiosk is the judge; the outcome is returned, not thrown, so a
 * check that cannot be made does not fail the download.
 */
async function checkLauncherSignature(sigFile: string): Promise<LauncherCheck> {
  let id = "";
  try {
    const [sig, launcher] = await Promise.all([readFile(sigFile), readFile(kioskScript("kiosk-windows.ps1"))]);
    id = `${crypto.createHash("sha256").update(sig).digest("hex")}:${crypto.createHash("sha256").update(launcher).digest("hex")}`;
    const known = launcherChecks.get(id);
    if (known) return known;
    const outcome: LauncherCheck = crypto.verify("sha256", launcher, (await readSigningKey()).pem, sig) ? "verified" : "mismatch";
    launcherChecks.set(id, outcome);
    if (outcome === "mismatch") {
      console.warn("[helper-update] this server's scripts/kiosk/kiosk-windows.ps1 is not the launcher the release signed (changed in this checkout, or its line ends converted), so every Windows kiosk will refuse it as signature invalid; check it out as the release has it");
    }
    return outcome;
  } catch (err) {
    if (id) launcherChecks.set(id, "unchecked");
    console.warn(`[helper-update] could not check this server's kiosk-windows.ps1 against the release's signature: ${scrubCause(errorMessage(err))}`);
    return "unchecked";
  }
}

/** The Mac output helper's zips, fetched from the release on first request and
 *  kept in the data directory. See output-helper-download.ts. */
const helperDownloads = new OutputHelperDownloads({ dataDir: getUserDataPath, version: pkgVersion });

/** A device id from a query string is untrusted. Bound like the datagram is. */
const clean = (v: string | null): string | undefined =>
  v && v.length > 0 && v.length <= MAX_DEVICE_ID ? v : undefined;

/** True once an unreadable screen list has been logged, until it reads again: one
 *  line per failure run, not one per kiosk reload. */
let enrollUnreadableLogged = false;

/** Bound devices already logged as naming no screen, until they enrol to one. A
 *  Set of ids from the bindings file, so it is no larger than that file. */
const missingScreenLogged = new Set<string>();
function noteMissingScreen(id: string, outputId: string): void {
  if (missingScreenLogged.has(id)) return;
  missingScreenLogged.add(id);
  console.warn(`[kiosk] ${scrub(id)} is set up for screen "${scrub(outputId)}", which does not exist, so it gets the holding screen; Screens has no card to release it from, so release it with POST /api/devices/release and set it up again`);
}

export async function kioskDeviceRoutes(c: RouteCtx): Promise<void> {
  const { req, res, pathname, url, method } = c;

  // ── The device's own URL ────────────────────────────────────────────────
  if (method === "GET" && pathname === "/enroll") {
    const id = clean(url.searchParams.get("device"));
    // The device's own secret, generated at install. Over unicast HTTP, never in
    // the broadcast probe.
    const token = clean(url.searchParams.get("token"));
    if (!id) {
      // No id at all: a person opened this by hand. Say so rather than 404.
      res.writeHead(400, { "content-type": "text/html; charset=utf-8" });
      res.end(holdingScreen({ id: null, reason: "no-device" }));
      return;
    }
    // Strict here and below: while the bindings cannot be read, an empty list
    // would show a bound screen the unclaimed holding screen. A failure says so.
    let devices;
    try {
      devices = await kioskDevicesStore.loadStrict();
    } catch (err) {
      // A kiosk browser shows whatever it is given and reloads nothing of its own,
      // so a JSON 503 would sit on the wall until somebody restarted it. A page
      // that reloads itself recovers once the file can be read again.
      if (!(err instanceof StoreReadError)) throw err;
      if (!enrollUnreadableLogged) {
        enrollUnreadableLogged = true;
        console.warn(`[kiosk] screens cannot be shown while the screen list is unreadable; they get a page that retries: ${scrubCause(err.message)}`);
      }
      res.writeHead(503, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(holdingScreen({ id, reason: "unreadable" }));
      return;
    }
    enrollUnreadableLogged = false;
    // Remember it even when unclaimed: this is what claim() pins, and it is the
    // only channel a shell-script-and-a-browser agent has to tell us its secret.
    if (token) rememberSecret(id, token);
    const device = authorise(devices, id, token);
    if (device) {
      forgetSecretMismatch(id);
      // Claimed before it had ever enrolled — pin what it just showed us. Not while a
      // restore holds the bindings: the screen still goes to its display, and its next
      // enrolment pins it, where refusing would leave it on an error page.
      if (device.token === "" && token && !bindingWritesHeld()) {
        await updateDevices((current) => pinSecret(current, id, token));
      }
      // The redirect is built from a screen that exists, never from the stored text:
      // a binding naming none (its screen deleted, or written before claims were
      // checked) gets the holding screen until it is released, not a broken page.
      const screen = stageController.getOutputs().find((o) => o.id === device.outputId);
      if (screen) {
        missingScreenLogged.delete(id);
        // Bound and proven. Straight to its display — this is the path taken on
        // every boot forever after the one time somebody claimed it.
        //
        // The device id rides along so its heartbeats are attributable. Without it
        // ANY browser opening this screen's URL — a phone checking the wall panel —
        // reports its own size as the screen's, and the card then shows 390 x 844
        // until the real device next checks in.
        res.writeHead(302, {
          location: `/${encodeURIComponent(screen.id)}?device=${encodeURIComponent(id)}`,
          "cache-control": "no-store",
        });
        res.end();
        return;
      }
      noteMissingScreen(id, device.outputId);
    } else {
      // Unbound, or a token that does not match. Both are the same thing from
      // here: this device is not (yet) allowed to show a display.
      //
      // A helper output whose token was replaced on its Mac is the second, and its
      // screen only says "waiting to be assigned", so the log says why, once.
      const pinned = findById(devices, id);
      if (token && pinned?.output && firstSecretMismatch(id)) {
        console.log(
          `[output-helper] ${scrub(id)} showed a token other than the one pinned for screen ${scrub(pinned.outputId)}, so it gets the holding screen; if its token was replaced on its Mac, release it from that screen and set it up again`,
        );
      }
    }
    // The holding screen puts its own size on the reload URL. It is the only
    // way a Mac or a PC reports one before it is claimed — the physical mode in
    // the probe comes from /sys/class/drm, which is Linux only.
    const reported = screenFromQuery(url.searchParams);
    if (reported) rememberScreen(id, reported);
    const seen = seenDevices().find((d) => d.id === id);
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(holdingScreen({
      id,
      ip: seen?.ip,
      hostname: seen?.hostname,
      mac: seen?.macs[0],
      screen: describeScreen(seen?.screen),
      reason: "unclaimed",
    }));
    return;
  }

  // ── The installer, served by the server it installs against ─────────────
  // So the whole setup is one line typed at the screen, and the URL in it is the
  // server you are standing in front of.
  if (method === "GET" && (pathname.startsWith("/kiosk/install-") || pathname === "/kiosk/kiosk-windows.ps1" || pathname === "/kiosk/kiosk-update-windows.ps1")) {
    const name = pathname.slice("/kiosk/".length);
    // Allowlist, not a path join: this reads a file from disk on request.
    if (!KIOSK_INSTALLERS.has(name)) {
      error(res, "unknown installer", 404);
      return;
    }
    let body: string;
    try {
      // APP_ROOT, not a path relative to this module. `import.meta.url` is
      // main/services/routes/ in a checkout but the bundled server.mjs at the
      // install root, where "../../../scripts" resolves to file:///scripts and
      // 404s. app-root.ts exists for exactly this and is used in five other
      // places; this was the copy that drifted.
      body = await readFile(kioskScript(name), "utf8");
    } catch {
      error(res, "installer not found in this build", 404);
      return;
    }
    // The Mac installer downloads the output helper from the server it came
    // from, and the Windows one its launcher, and each is told which that is
    // here. The Linux one carries no address. A missing marker throws, and is the
    // server's fault, not a missing file.
    if (isStamped(name)) {
      const secure = "encrypted" in req.socket && req.socket.encrypted === true;
      try {
        body = stampOrigin(body, originFromHost(req.headers.host, secure), name);
      } catch (err) {
        console.error(`[output-helper] could not prepare ${scrub(name)}: ${scrubCause(err)}`);
        error(res, "installer could not be prepared", 500);
        return;
      }
    }
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
    res.end(body);
    return;
  }

  // ── The release signing key, for an installer to install ────────────────
  // The public half, from this build's tree: PEM for a Mac's openssl, XML for
  // Windows PowerShell's RSA. The installer writes it beside the updater, which
  // verifies every payload against that copy from then on. See
  // release-signing-key.ts.
  if (method === "GET" && (pathname === "/kiosk/release-signing.pub.pem" || pathname === "/kiosk/release-signing.pub.xml")) {
    let key;
    try {
      key = await readSigningKey();
    } catch (err) {
      console.error(`[helper-update] cannot give an installer the release signing key, so no updater can be installed: ${scrubCause(errorMessage(err))}`);
      error(res, "this build has no usable release signing key", 500);
      return;
    }
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
    res.end(pathname.endsWith(".pem") ? key.pem : key.xml);
    return;
  }

  // ── The Mac output helper, the checksum its installer verifies, and the
  //    release's signature of each payload a machine updates from ──────────
  // A Mac on a network with no internet gets the app from here. The first
  // request fetches it from the release this server is running; see
  // output-helper-download.ts for what is bounded and why.
  if (method === "GET" && (pathname.startsWith("/kiosk/StageUtilityOutput-") || pathname === "/kiosk/kiosk-windows.ps1.sig")) {
    const asset = parseHelperPath(pathname);
    if (!asset) {
      error(res, "unknown download", 404);
      return;
    }
    const got = await helperDownloads.resolve(asset);
    if (!got.ok) {
      error(res, got.message, got.status);
      return;
    }
    if (asset.name === "kiosk-windows.ps1.sig") await checkLauncherSignature(got.file);
    res.writeHead(200, {
      "content-type": asset.kind === "zip" ? "application/zip" : asset.kind === "sig" ? "application/octet-stream" : "text/plain; charset=utf-8",
      "content-length": String(got.size),
      "content-disposition": `attachment; filename="${asset.name}"`,
      "cache-control": "no-store",
    });
    try {
      await pipeline(createReadStream(got.file), res);
    } catch (err) {
      // Headers are out, so there is no status left to send: closing the socket
      // is what tells the client the file is short, and curl then fails the
      // transfer. The line is for whoever asks why the install stopped.
      console.warn(`[output-helper] transfer of ${scrub(asset.name)} did not finish: ${scrubCause(err)}`);
      res.destroy();
    }
    return;
  }

  // ── Devices page ────────────────────────────────────────────────────────
  if (method === "GET" && pathname === "/api/devices") {
    const bound = await kioskDevicesStore.loadStrict();
    const seen = seenDevices();
    json(res, {
      scanning: scanning(),
      // Tokens stripped: reads are open on this server, and a listing that hands
      // out the secret makes the token check meaningless.
      bound: withoutTokens(bound),
      // Everything currently heard that we have NOT already bound. A device
      // bound elsewhere only reaches this list when it says it cannot reach the
      // server that owns it — see decideProbe.
      // No stripping needed: a device's secret is not a field on the record any
      // more, it lives in its own map. A field that had to be removed on the way
      // out was removed here and forgotten on the SSE broadcast.
      seen: seen.filter((s) => !bound.some((b) => b.id === s.id)),
      // What each helper output last reported about itself, for the ones that
      // are still reporting. Runtime: never stored, gone on restart.
      health: healthList(),
      // Each Mac helper and Windows kiosk that has checked for updates lately.
      updates: machineUpdates.list(),
      updatesListeningFor: machineUpdates.listeningFor(),
      // For each unclaimed device, which bound devices share a MAC — the
      // "this looks like Left Mic Display" hint. A suggestion, never a binding.
      matches: Object.fromEntries(
        seen
          .filter((s) => !bound.some((b) => b.id === s.id))
          // An output of a helper Mac shares its MAC with every sibling output, so
          // matching it against them would flag each as a look-alike of the others.
          // Only a device that is not an output can be what it is replacing.
          .map((s) => [s.id, matchByMac(s.output ? bound.filter((b) => !b.output) : bound, s.macs).map((d) => d.id)])
          .filter(([, ids]) => (ids as string[]).length > 0),
      ),
    });
    return;
  }

  // ── An output helper's health, from the device itself ──────────────────
  // Authenticated by the device's own secret, the one /enroll checks, not by the
  // same-origin gate a browser is held to: the caller is a native app, and it
  // sends the secret in `x-device-token` only. An id this server holds no binding
  // for, a binding with no secret pinned yet, and a wrong or missing secret are
  // all the same 401, so the route cannot be used to ask which ids exist.
  const healthMatch = method === "POST" ? pathname.match(/^\/api\/devices\/([^/]+)\/health$/) : null;
  if (healthMatch) {
    let id: string;
    try {
      id = decodeURIComponent(healthMatch[1]);
    } catch {
      error(res, "the device id in the path is not valid", 400);
      return;
    }
    const devices = await kioskDevicesStore.loadStrict();
    const known = findById(devices, id);
    const secret = clean(headerValue(req.headers, "x-device-token") || null);
    // authorise() trusts the first secret an UNPINNED binding is shown, which is
    // right for /enroll and would let anyone who knew an id report for it here.
    if (!known || known.token === "" || !authorise(devices, id, secret)) {
      error(res, "the device id or secret is missing or wrong", 401);
      return;
    }
    const parsed = parseHealthReport(await readBody(req));
    if ("error" in parsed) {
      error(res, parsed.error, 400);
      return;
    }
    // The Mac says it changed its own switch: that is the one post allowed to
    // override Screens. Any other only echoes what the Mac holds.
    const heard = parsed.report.enabled;
    if (parsed.changed !== undefined && heard !== undefined && takeChange(id, parsed.changed) && (known.enabled !== false) !== heard) {
      const now = heard ? "on" : "off";
      let wrote: boolean;
      try {
        wrote = await updateDevices((current) => setEnabled(current, id, heard));
      } catch (err) {
        // Not spent: the Mac sends the same id again, and that retry must be taken.
        forgetChange(id, parsed.changed);
        throw err;
      }
      if (wrote) console.log(`[output-helper] ${scrub(id)} was switched ${scrub(now)} on its Mac`);
      else console.warn(`[output-helper] ${scrub(id)} said it was switched ${scrub(now)} on its Mac, but this binding has no output to switch; ignored`);
    }
    // Read again: the line above may just have changed it.
    const wanted = findById(await kioskDevicesStore.loadStrict(), id)?.enabled !== false;
    recordHealth(id, parsed.report, known.output?.kind);
    // An old helper says nothing about it, and an output that is on in Screens has
    // nothing to say, so only a switch that is off or a helper that answers counts.
    if (heard !== undefined || !wanted) noteSwitchAnswer(id, wanted, heard);
    json(res, { ok: true, enabled: wanted });
    return;
  }

  // ── Updates for the machines that show screens ─────────────────────────
  // Asked every five minutes by the updater a Mac or a Windows kiosk installed
  // with it. The answer decides; the machine only does what it says. Not
  // authenticated: see machine-updates.ts for why, and what that limits it to.
  if (method === "GET" && pathname === "/api/machine-updates/check") {
    const input = parseCheck(url.searchParams);
    if ("error" in input) {
      error(res, input.error, 400);
      return;
    }
    // What a machine of this kind should have: the server's version, or for a
    // Windows kiosk the digest of the launcher it serves.
    let want = pkgVersion();
    if (input.platform === "windows") {
      try {
        want = await windowsLauncherDigest();
      } catch (err) {
        console.error(`[helper-update] could not read kiosk-windows.ps1 to answer a Windows kiosk: ${scrubCause(err)}`);
        error(res, "this build has no Windows launcher to offer", 500);
        return;
      }
    }
    const m = machineUpdates.check(input, {
      want,
      auto: stageController.getState().autoUpdateMachines,
      live: serviceActivity().active,
      windowCloses: serviceWindow.activeUntil(),
      serviceTimesKnown: stageController.serviceTimesKnown(),
    });
    json(res, { version: want, update: m.update, reason: m.reason });
    return;
  }

  if (method === "POST" && pathname === "/api/machine-updates/request") {
    const body = await readJsonObject(req);
    const machine = typeof body.machine === "string" ? body.machine : "";
    if (!machine) {
      error(res, "body.machine is required");
      return;
    }
    if (!machineUpdates.request(machine)) {
      error(res, `That machine has not checked for updates in the last ${minutes(REPORT_TTL_MS)}, so there is nothing to tell. Check it is on, and that its updater is installed (run the installer once).`, 404);
      return;
    }
    json(res, { ok: true });
    return;
  }

  if (method === "POST" && pathname === "/api/devices/scan") {
    const body = await readJsonObject(req);
    const holder = typeof body.holder === "string" ? body.holder.slice(0, 64) : "manual";
    if (body.stop === true) stopScan(holder);
    else startScan(holder);
    json(res, { scanning: scanning() });
    return;
  }

  if (method === "POST" && pathname === "/api/devices/claim") {
    const alreadyBound = (on: string) => {
      const screen = stageController.getOutputs().find((o) => o.id === on);
      return `This device was set up as "${screen?.name ?? on}" meanwhile, so it is not made a new screen. Release it from that screen first.`;
    };
    const body = await readJsonObject(req);
    // Held to what /enroll takes, and what a restore of the bindings takes.
    const id = typeof body.deviceId === "string" ? clean(body.deviceId) : undefined;
    let outputId = typeof body.outputId === "string" ? body.outputId : "";
    if (!id || !isSafeKey(id)) {
      error(res, `body.deviceId is required: 1 to ${MAX_DEVICE_ID} characters, not a reserved name`);
      return;
    }
    if (body.label !== undefined && !isOneLine(body.label, MAX_LABEL)) {
      error(res, `body.label must be one line of at most ${MAX_LABEL} characters`);
      return;
    }
    const label = body.label;
    // Refused before a screen is made for it: a restore is landing, and the binding
    // could not be written. The dispatcher answers it 503, try again in a moment.
    if (bindingWritesHeld()) throw new BindingsRestoring();
    const seen = seenDevices().find((d) => d.id === id);
    // No output named: this is a brand new screen. Creating one HERE rather than
    // when the device was first heard is deliberate — a spare machine booting
    // must not mint a screen nobody asked for, and deleting a phantom would not
    // stick while it kept announcing itself. Creation is the operator pressing
    // "Set up as a new screen".
    //
    // Through createScreen, the same path POST /api/outputs takes, so the guided
    // setup can name a role, a view, a friendly link and the sidebar listing and
    // have them validated before anything is written. The binding is its LAST
    // step, so a binding that fails takes back everything before it in one
    // rollback: the screen, a view made for it, and a sidebar listing written on
    // a view that already existed. An error must not leave a brand new empty
    // screen behind, the exact phantom the paragraph above says this avoids.
    // Read BEFORE anything is written: a body that is wrong is refused with
    // nothing created.
    let input: CreateScreenInput | null = null;
    // Whichever way the claim goes: a screen being taken over has its role from
    // its view too, so a `mode` here would be ignored, which is worse than refused.
    if (refuseMode(res, body)) return;
    if (!outputId) {
      // A device that is already bound is not waiting, so it is not set up as a
      // new screen: the panel offering that was opened on a device another
      // operator has bound since, and a new screen would silently take it from
      // the screen it shows. Moving it is the operator naming the screen
      // (`outputId`), which stays allowed. Nothing else sends a claim without
      // one: the Screens page lists only devices that are not bound here.
      const already = findById(await kioskDevicesStore.loadStrict(), id);
      if (already) {
        error(res, alreadyBound(already.outputId), 409);
        return;
      }
      const read = readCreateScreenBody(body);
      if ("error" in read) {
        error(res, read.error);
        return;
      }
      // `name` first, then `newName` the Screens page used to send, then the
      // device's own hostname. `||` for the hostname, as it always was: a device
      // that reports an empty one is "New screen", not "Display N".
      const named = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
      read.name = named(body.name) ?? named(body.newName) ?? (seen?.hostname || "New screen");
      input = read;
    } else if (CREATE_SCREEN_FIELDS.some((f) => f in body)) {
      // Naming a screen to take over AND describing a new one: one of the two is a
      // mistake, and quietly ignoring the description would hide which.
      error(res, `body.outputId names an existing screen, so ${CREATE_SCREEN_FIELDS.join(", ")} (which describe a new one) must not be sent`);
      return;
    } else if (!stageController.getOutputs().some((o) => o.id === outputId)) {
      // /enroll sends the device to this screen, so it must be one.
      error(res, "body.outputId names no screen");
      return;
    }
    let displacedId: string | null = null;
    const bind = (target: string) =>
      updateDevices((current) => {
        // Checked again inside the write, for a binding that landed while the
        // screen was being made. Throwing here fails createScreen's last step,
        // which takes the new screen back.
        const bound = input ? findById(current, id) : undefined;
        if (bound) throw new Error(alreadyBound(bound.outputId));
        const { devices, displaced } = claim(current, id, target, {
          secret: secretFor(id),
          macs: seen?.macs, hostname: seen?.hostname, os: seen?.os, ip: seen?.ip,
          screen: seen?.screen,
          output: seen?.output,
          label,
          now: Date.now(),
        });
        displacedId = displaced?.id ?? null;
        return devices;
      });
    try {
      if (input) {
        // The created output, not the last one in the returned state: two
        // operators pressing this at once would otherwise both read the later
        // id and claim the same screen.
        const made = await stageController.createScreen(input, {
          label: "bind the device",
          run: (output) => bind(output.id),
        });
        outputId = made.output.id;
      } else {
        await bind(outputId);
      }
      // It is bound now, so it stops being something to claim. Without this it
      // lingers in the unclaimed list for the whole TTL, which reads as the
      // claim not having worked.
      forgetSeen(id);
      forgetSecretMismatch(id);
      // What a displaced device reported was about the screen it no longer shows.
      if (displacedId) {
        forgetHealth(displacedId);
        forgetSecretMismatch(displacedId);
      }
      if (seen?.output) {
        console.log(
          `[output-helper] claimed: ${scrub(id)} (${scrub(seen.output.kind)} "${scrub(seen.output.name)}") now shows screen ${scrub(outputId)}`
          + (displacedId ? `, displacing ${scrub(displacedId)}` : ""),
        );
      }
      // Tell the kiosk pages to reload: the device is sitting on the holding
      // screen and this is what sends it to its display. "all", not the output
      // id — the device is not showing that output yet, it is on /enroll, so
      // targeting the output would refresh everything except the one screen
      // that needs it.
      stageController.refreshDisplays("all");
      // claim()'s `token` is deliberately not read: the device already holds the
      // secret, and a response carrying it would put it in a browser and a log.
      json(res, { ok: true, displaced: displacedId, outputId });
    } catch (err) {
      // The same answer POST /api/outputs gives: a refusal made before anything
      // was written is a 400; a failure part-way is a 500 saying what was and was
      // not put back.
      answerScreenWriteFailure(res, err);
    }
    return;
  }

  if (method === "POST" && pathname === "/api/devices/release") {
    const body = await readJsonObject(req);
    const id = typeof body.deviceId === "string" ? body.deviceId : "";
    if (!id) {
      error(res, "body.deviceId is required");
      return;
    }
    try {
      const output = findById(await kioskDevicesStore.loadStrict(), id)?.output;
      // Nothing released is nothing to tell: a refresh here reloads every screen.
      if (!(await updateDevices((current) => release(current, id)))) {
        error(res, "no device with that id is set up", 404);
        return;
      }
      forgetHealth(id);
      forgetSecretMismatch(id);
      forgetSecret(id);
      if (output) {
        console.log(`[output-helper] released: ${scrub(id)} (${scrub(output.kind)} "${scrub(output.name)}") is not set up again`);
      }
      stageController.refreshDisplays("all");
      json(res, { ok: true });
    } catch (err) {
      replyFailure(res, err);
    }
    return;
  }

  // Switch one output of a Mac helper on or off. The helper hears it in the
  // answer to its next health post. Same-origin like every other write here.
  if (method === "POST" && pathname === "/api/devices/enabled") {
    // Answered here, not by the dispatcher: a body that is not JSON, or JSON that is not an object, is a 400 with why.
    const body = await readObjectBody(req, res);
    if (!body) return;
    const id = typeof body.deviceId === "string" ? body.deviceId : "";
    if (!id) {
      error(res, "body.deviceId is required");
      return;
    }
    if (typeof body.enabled !== "boolean") {
      error(res, "body.enabled must be true or false");
      return;
    }
    const device = findById(await kioskDevicesStore.loadStrict(), id);
    if (!device) {
      error(res, "no output with that device id is set up", 404);
      return;
    }
    if (!device.output) {
      error(res, "only an output of a Mac helper can be switched on or off", 400);
      return;
    }
    const enabled = body.enabled;
    try {
      const changed = await updateDevices((current) => setEnabled(current, id, enabled));
      if (changed) {
        const now = enabled ? "on" : "off";
        console.log(`[output-helper] ${scrub(id)} (${scrub(device.output.kind)} "${scrub(device.output.name)}") switched ${scrub(now)} from Screens`);
      }
      json(res, { ok: true, enabled });
    } catch (err) {
      replyFailure(res, err);
    }
    return;
  }

  // Which output a device is on, for the Screens page's per-output line.
  if (method === "GET" && pathname.startsWith("/api/devices/for-output/")) {
    const outputId = decodeURIComponent(pathname.slice("/api/devices/for-output/".length));
    const bound = await kioskDevicesStore.loadStrict();
    const device = findByOutput(bound, outputId);
    json(res, { device: device ? withoutTokens([device])[0] : null });
    return;
  }
}
