// qsys-routes.ts — the Q-SYS connection, catalog, allowlist, component groups, writes and write log.
//
// Every route must finish responding before it returns (see RouteCtx).
//
//   GET  /api/qsys/status              the connection, plus `writable`: connected and re-read
//   GET  /api/qsys/catalog             { designCode, components }; 503 while not connected
//   POST /api/qsys/catalog/refresh     reads the catalog again; 503 while not connected, 502 on failure
//   GET  /api/qsys/allowlist           { entries, invalid, rev }: invalid says why a stored file is refused, else null
//   PUT  /api/qsys/allowlist           { entries, rev?, replaceInvalid? } -> { entries, rev }; 400 naming the first broken
//                                      entry; 409 over an invalid stored file unless replaceInvalid is true;
//                                      409 code "rev-changed" when rev is not the stored list's revision
//   POST /api/qsys/allowlist/remove    { component, control } -> { entries, rev }; 404 when the entry is not listed,
//                                      400 for an address that is not text, 409 over an invalid stored file
//   POST /api/qsys/allowlist/export    the allowlist file
//   POST /api/qsys/allowlist/import    an allowlist file (+ replaceInvalid?, rev?) -> { entries, rev }; 400 keeps the old list; 409 as PUT
//   GET  /api/qsys/groups              { groups, rev }: the component groups (main/types/qsys-groups.ts)
//   PUT  /api/qsys/groups              { groups, rev? } -> { groups, rev }; 400 naming the first group at fault;
//                                      409 code "rev-changed" when rev is not the stored list's revision
//   POST /api/qsys/allowlist/add-panel { panelId } -> { entries, added, skipped }: every control the panel writes
//                                      and the list lacks, at the Core's range; 503 while not connected,
//                                      404 unknown view, 409 over an invalid stored file
//   POST /api/qsys/allowlist/allow     { scope: "control" | "component" | "all", component?, control?, rev?, dryRun? } -> { entries, rev, added }:
//                                      every writable control in that scope the list lacks, at the Core's range; never read-only,
//                                      meters or a number with no range. dryRun answers { count, components, room } and saves nothing.
//                                      503 while not connected, 404 unknown component or control, 400 a control that cannot be
//                                      allowed, 409 over an invalid stored file (a dryRun too) or (code "rev-changed") a stale rev
//   POST /api/qsys/panels/export       { panelIds } -> the view bundle of those panels, plus qsysComponents (each used component's
//                                      Type, while a Core is connected); 404 unknown id, 400 a view that is not a panel
//   POST /api/qsys/panels/import-preview  a view file (as exported) -> { panels, objects, coreConnected, missing, missingSiblings };
//                                      writes nothing; 400 with the importer's own message for a file it would refuse, or one with no panel
//   POST /api/qsys/write               { component, control, value, panelId?, final?, lease?, cid? } -> WriteResult;
//                                      body capped at 16 KB (413)
//   POST /api/qsys/lease               { component, control, cid? } -> { held }: renew a held momentary
//   GET  /api/qsys/values?panel=<id>   { ready, values, catalogAt }: the panel's values as last read; 404 unknown panel
//   GET  /api/qsys/bindings            the binding check: [{ panelId, objectId, address, problem }]; 503 while not
//                                      connected (code not-connected), or while the check cannot read the views
//                                      or the allowlist (code check-failed)
//   GET  /api/qsys/panel-repairs       [{ viewId, name, from, to, why }]: panel blocks the last load of the views repaired
//   GET  /api/qsys/write-log           { entries, saveError }
//   GET  /api/qsys/pin                 { set }: whether a staff PIN is set; never the hash
//   PUT  /api/qsys/pin                 { pin: "<4 digits>" | null } -> { set }; 400 for anything else; 500 when it could not be saved
//   POST /api/qsys/pin/check           { pin } -> { ok: true } | { ok: false, lockedForMs, notSet? }:
//                                      5 wrong tries in a row from one address lock it for 60 s
//
// Not PIN-gated: the allowlist, its limits and the PIN itself are open like every
// other settings route (the PIN guards only a volunteer panel's way out to the
// app). Every field is checked here, and again by the writer.

import type * as http from "node:http";
import { errorMessage } from "../errors.js";
import { oneLine, scrub, scrubCause } from "../scrub.js";
import { AllowlistEntryNotFound, AllowlistRefused, MAX_ALLOW_ENTRIES, isAddressPart, AllowlistRevChanged, AllowlistStoredInvalid, type ChangeOptions, type Saved, isLine, qsysAllowlist, type AllowEntry } from "../qsys/qsys-allowlist-store.js";
import { stageController } from "../stage-controller.js";
import { qsysSlugRepairs } from "../qsys/qsys-slug-repair.js";
import { addressKey } from "../../types/qsys.js";
import { designTypesOf, componentTypesOf, fileTypesOf, previewQsysImport } from "../qsys/qsys-panel-import.js";
import { buildViewsBundle } from "../view-export.js";
import { readBundleViews } from "../view-import.js";
import { viewsStore } from "../views-store.js";
import { qsysBindings, writeAddressesOf } from "../qsys/qsys-bindings.js";
import { qsysService } from "../qsys/qsys-service.js";
import { qsysWatch } from "../qsys/qsys-watch.js";
import { qsysWriter, writeControl } from "../qsys/qsys-write.js";
import { usableCid } from "../channel-reports.js";
import { qsysWriteLog } from "../qsys/qsys-write-log.js";
import { GroupsRevChanged, qsysGroups } from "../qsys/qsys-groups-store.js";
import { GroupsRefused } from "../../types/qsys-groups.js";
import { allowEntryFor, allowableEntry, unallowableReason } from "../../types/qsys-allow-entry.js";
import { PIN_DIGITS, checkPin, isPin, pinState, setPin } from "../qsys/qsys-pin.js";
import { BodyTooLargeError, MAX_CONFIG_BODY_BYTES, type RouteCtx, error, json, readJsonObject, readObjectBody, remoteAddressOf } from "./context.js";

const MAX_DEVICE = 200;
/** A write body is a few hundred bytes; anything past this is answered 413. */
export const MAX_WRITE_BODY_BYTES = 16 * 1024;
const MAX_PANEL_ID = 200;
const MAX_EXPORT_PANELS = 200;

/** The request's remote address, bounded, on one line. */
export function remoteOf(req: http.IncomingMessage): string {
  return oneLine(remoteAddressOf(req)).slice(0, 64);
}

/** Who sent a write, for the write log: the address and user agent, one bounded line. */
export function deviceOf(req: http.IncomingMessage): string {
  const agent = String(req.headers["user-agent"] ?? "");
  return oneLine(`${remoteOf(req)} ${agent}`).trim().slice(0, MAX_DEVICE);
}

/** Answer a change to the allowlist that the store refused, as its status says; rethrow anything else. */
function answerAllowlistRefusal(res: http.ServerResponse, err: unknown): void {
  if (err instanceof AllowlistRevChanged) return error(res, err.message, 409, "rev-changed");
  if (err instanceof AllowlistStoredInvalid) return error(res, err.message, 409);
  if (err instanceof AllowlistEntryNotFound) return error(res, err.message, 404);
  if (err instanceof AllowlistRefused) return error(res, err.message);
  throw err;
}

async function allowlistChange(c: RouteCtx, change: (body: Record<string, unknown>, opts: ChangeOptions) => Promise<Saved>): Promise<void> {
  const body = await readObjectBody(c.req, c.res);
  if (!body) return;
  if (body.replaceInvalid !== undefined && typeof body.replaceInvalid !== "boolean") return error(c.res, "replaceInvalid must be true or false");
  if (body.rev !== undefined && !isLine(body.rev, 64)) return error(c.res, "rev must be the revision GET /api/qsys/allowlist answered");
  try {
    json(c.res, await change(body, { replaceInvalid: body.replaceInvalid === true, ...(typeof body.rev === "string" ? { expectRev: body.rev } : {}) }));
  } catch (err) {
    answerAllowlistRefusal(c.res, err);
  }
}

export async function qsysRoutes(c: RouteCtx): Promise<void> {
  const { req, res, pathname, method, url } = c;
  if (!pathname.startsWith("/api/qsys/")) return;

  if (method === "GET" && pathname === "/api/qsys/status") {
    json(res, {
      ...qsysService.getStatus(),
      writable: qsysWatch.ready(),
      latency: { write: qsysWriter.latencyStats() },
    });
    return;
  }

  if (method === "GET" && pathname === "/api/qsys/catalog") {
    const catalog = qsysService.getCatalog();
    if (!catalog) return error(res, "the Q-SYS Core is not connected", 503);
    json(res, catalog);
    return;
  }

  if (method === "POST" && pathname === "/api/qsys/catalog/refresh") {
    if (!qsysService.transport) return error(res, "the Q-SYS Core is not connected", 503);
    try {
      json(res, await qsysService.refreshCatalog());
    } catch (err) {
      // The reason can name the Core's address: /log gets it, the page a fixed phrase.
      console.warn(`[qsys] catalog refresh failed: ${scrubCause(errorMessage(err))}`);
      error(res, "the catalog could not be read from the Core; see /log", 502);
    }
    return;
  }

  if (method === "GET" && pathname === "/api/qsys/allowlist") {
    json(res, await qsysAllowlist.state());
    return;
  }

  if (method === "PUT" && pathname === "/api/qsys/allowlist") {
    return allowlistChange(c, (body, opts) => qsysAllowlist.replace(body.entries, opts));
  }

  if (method === "GET" && pathname === "/api/qsys/groups") {
    json(res, await qsysGroups.state());
    return;
  }

  if (method === "PUT" && pathname === "/api/qsys/groups") {
    const body = await readObjectBody(req, res);
    if (!body) return;
    if (body.rev !== undefined && !isLine(body.rev, 64)) return error(res, "rev must be the revision GET /api/qsys/groups answered");
    try {
      json(res, await qsysGroups.replace(body.groups, typeof body.rev === "string" ? body.rev : undefined));
    } catch (err) {
      if (err instanceof GroupsRevChanged) return error(res, err.message, 409, "rev-changed");
      if (err instanceof GroupsRefused) return error(res, err.message);
      throw err;
    }
    return;
  }

  if (method === "POST" && pathname === "/api/qsys/allowlist/remove") {
    const body = await readObjectBody(req, res);
    if (!body) return;
    try {
      json(res, await qsysAllowlist.remove(body.component, body.control));
    } catch (err) {
      answerAllowlistRefusal(res, err);
    }
    return;
  }

  if (method === "POST" && pathname === "/api/qsys/allowlist/export") {
    json(res, await qsysAllowlist.exportFile());
    return;
  }

  if (method === "POST" && pathname === "/api/qsys/allowlist/import") {
    return allowlistChange(c, (body, opts) => qsysAllowlist.importFile(body, opts));
  }

  if (method === "POST" && pathname === "/api/qsys/allowlist/add-panel") {
    // "Add all controls this panel uses": every control the panel WRITES, at the Core's own range.
    const body = await readObjectBody(req, res);
    if (!body) return;
    if (!isLine(body.panelId, MAX_PANEL_ID)) return error(res, `panelId must be text of up to ${MAX_PANEL_ID} characters on one line`);
    const catalog = qsysService.getCatalog();
    if (!catalog) return error(res, "the Q-SYS Core is not connected, so its ranges are not known", 503);
    // No such view throws ViewNotFoundError: the dispatcher's 404, as on every view route.
    const view = stageController.requireView(body.panelId, "qsys:allowlist add-panel");
    const components = new Map(catalog.components.map((c) => [c.name, { type: c.type, controls: new Map(c.controls.map((x) => [x.Name, x])) }]));
    const candidates: AllowEntry[] = [];
    const skipped: { component: string; control: string; reason: "not-in-design" | "read-only" | "meter" | "no-range" }[] = [];
    for (const a of writeAddressesOf(view)) {
      const comp = components.get(a.component);
      const control = comp?.controls.get(a.control);
      if (!comp || !control) skipped.push({ ...a, reason: "not-in-design" });
      else {
        // The one rule for what may enter the allowlist from the catalog (allowableEntry).
        const reason = unallowableReason(comp.type, control);
        if (reason) skipped.push({ ...a, reason });
        else candidates.push(allowEntryFor(a.component, control));
      }
    }
    try {
      json(res, { ...(await qsysAllowlist.addMissing(candidates, "a panel uses")), skipped });
    } catch (err) {
      answerAllowlistRefusal(res, err);
    }
    return;
  }

  if (method === "POST" && pathname === "/api/qsys/allowlist/allow") {
    // "Allow it", "Allow all of a component", "Allow every writable control": the Core's
    // controls the writer would accept (allowableEntry), at the Core's own ranges.
    const body = await readObjectBody(req, res);
    if (!body) return;
    const { scope, component, control } = body;
    if (scope !== "control" && scope !== "component" && scope !== "all") return error(res, 'scope must be "control", "component" or "all"');
    if (scope !== "all" && !isAddressPart(component)) return error(res, "component must be the Code Name of a component on the Core");
    if (scope === "control" && !isAddressPart(control)) return error(res, "control must be the name of a control on the component");
    if (body.rev !== undefined && !isLine(body.rev, 64)) return error(res, "rev must be the revision GET /api/qsys/allowlist answered");
    if (body.dryRun !== undefined && typeof body.dryRun !== "boolean") return error(res, "dryRun must be true or false");
    const catalog = qsysService.getCatalog();
    if (!catalog) return error(res, "the Q-SYS Core is not connected, so its controls and ranges are not known", 503);
    const byName = new Map(catalog.components.map((x) => [x.name, x]));
    const comps = scope === "all" ? catalog.components : [byName.get(component as string)];
    if (comps.some((x) => !x)) return error(res, `the Core has no component ${scrubCause(component)}`, 404);
    const candidates: AllowEntry[] = [];
    for (const comp of comps as NonNullable<(typeof comps)[number]>[]) {
      const controls = scope === "control" ? comp.controls.filter((x) => x.Name === control) : comp.controls;
      if (scope === "control" && controls.length === 0) return error(res, `${scrubCause(component)} has no control ${scrubCause(control)}`, 404);
      for (const x of controls) {
        const entry = allowableEntry(comp.type, comp.name, x);
        if (entry) candidates.push(entry);
        else if (scope === "control") return error(res, `${comp.name} ${x.Name} cannot be allowed: it is read-only, a meter, or a number the Core gives no range`);
      }
    }
    if (body.dryRun === true) {
      const state = await qsysAllowlist.state();
      if (state.invalid) return error(res, `${state.invalid}. Replace it with a save or an import first`, 409);
      const listed = new Set(state.entries.map(addressKey));
      const would = candidates.filter((e) => !listed.has(addressKey(e)));
      // room: how many more entries the list can hold, so a page can say it will not fit before asking.
      return json(res, { count: would.length, components: new Set(would.map((e) => e.component)).size, room: MAX_ALLOW_ENTRIES - listed.size });
    }
    const what = scope === "control" ? `named ${component as string}/${control as string}` : scope === "component" ? `writable on ${component as string}` : "writable on the Core";
    try {
      json(res, await qsysAllowlist.addMissing(candidates, what, typeof body.rev === "string" ? body.rev : undefined));
    } catch (err) {
      answerAllowlistRefusal(res, err);
    }
    return;
  }

  if (method === "POST" && pathname === "/api/qsys/panels/export") {
    // One file for the panels asked for, in the view bundle format, plus the Type of each component
    // they use as this Core reports it, so an import elsewhere can offer a stand-in of the same Type.
    const body = await readObjectBody(req, res);
    if (!body) return;
    const ids = body.panelIds;
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_EXPORT_PANELS || ids.some((id) => !isLine(id, MAX_PANEL_ID))) {
      return error(res, `panelIds must be a list of 1 to ${MAX_EXPORT_PANELS} panel ids`);
    }
    const panelIds = [...new Set(ids as string[])];
    const views = new Map((await viewsStore.load()).map((v) => [v.id, v]));
    for (const id of panelIds) {
      const v = views.get(id);
      if (!v) return error(res, "no panel has that id", 404);
      if (!v.qsys) return error(res, `"${oneLine(v.name)}" is not a Q-SYS panel`);
    }
    try {
      const bundle = await buildViewsBundle(panelIds);
      const types = componentTypesOf(bundle.views, designTypesOf(qsysService.getCatalog()));
      console.log(`[qsys] exported ${scrub(panelIds.length)} panel(s): ${scrubCause(panelIds.map((id) => `"${scrub(views.get(id)!.name, 80)}"`).join(", "))}`);
      json(res, Object.keys(types).length > 0 ? { ...bundle, qsysComponents: types } : bundle);
    } catch (err) {
      console.warn(`[qsys] panel export failed: ${scrubCause(errorMessage(err))}`);
      error(res, "the panels could not be exported; see /log", 500);
    }
    return;
  }

  if (method === "POST" && pathname === "/api/qsys/panels/import-preview") {
    // What importing the file posted here would do: reads it as the import does, writes nothing.
    let file: Record<string, unknown>;
    try {
      file = await readJsonObject(req, MAX_CONFIG_BODY_BYTES);
    } catch (err) {
      if (err instanceof BodyTooLargeError) throw err;
      return error(res, "the file is not a JSON object");
    }
    try {
      const { views, raw } = readBundleViews(file);
      json(res, previewQsysImport(views, fileTypesOf(raw.qsysComponents), await viewsStore.load(), designTypesOf(qsysService.getCatalog())));
    } catch (err) {
      // The importer's own message: a file it would refuse is refused here, the same way.
      console.warn(`[qsys] import preview refused: ${scrubCause(errorMessage(err))}`);
      error(res, errorMessage(err));
    }
    return;
  }

  if (method === "POST" && pathname === "/api/qsys/write") {
    const body = await readObjectBody(req, res, MAX_WRITE_BODY_BYTES);
    if (!body) return;
    const { component, control, value, final, lease } = body;
    const cid = body.cid ?? null;
    const panelId = body.panelId ?? null;
    if (typeof component !== "string" || typeof control !== "string") return error(res, "component and control must be text");
    if (typeof value !== "number" && typeof value !== "boolean" && typeof value !== "string") {
      return error(res, "value must be a number, true or false, or text");
    }
    if (panelId !== null && !isLine(panelId, MAX_PANEL_ID)) {
      return error(res, `panelId must be null or text of up to ${MAX_PANEL_ID} characters on one line`);
    }
    if (final !== undefined && typeof final !== "boolean") return error(res, "final must be true or false");
    if (lease !== undefined && typeof lease !== "boolean") return error(res, "lease must be true or false");
    if (cid !== null && !usableCid(cid)) return error(res, "cid must be null or a stream client id");
    json(res, await writeControl({ component, control, value, panelId, device: deviceOf(req), remote: remoteOf(req), final, lease, cid }));
    return;
  }

  if (method === "POST" && pathname === "/api/qsys/lease") {
    // A momentary still held: renew its lease. Only from the address that pressed it.
    const body = await readObjectBody(req, res, MAX_WRITE_BODY_BYTES);
    if (!body) return;
    const { component, control } = body;
    const cid = body.cid ?? null;
    if (typeof component !== "string" || typeof control !== "string") return error(res, "component and control must be text");
    if (cid !== null && !usableCid(cid)) return error(res, "cid must be null or a stream client id");
    json(res, { held: qsysWriter.leases.renew({ component, control }, remoteOf(req), cid) });
    return;
  }

  if (method === "GET" && pathname === "/api/qsys/values") {
    const panel = url.searchParams.get("panel");
    if (!panel) return error(res, "panel is required");
    const addresses = qsysWatch.panelAddresses(panel);
    if (!addresses) return error(res, "no Q-SYS panel has that id", 404);
    // current() is keyed by address, so a control on a panel twice is one value.
    const values = [...qsysWatch.current(addresses).values()].map((v) => ({
      component: v.Component,
      control: v.Name,
      value: v.Value,
      string: v.String,
      position: v.Position,
    }));
    // catalogAt: the stamp the status push carries, so a page can tell from its first push whether the catalog is new.
    json(res, { ready: qsysWatch.ready(), values, catalogAt: qsysService.getStatus().catalogAt });
    return;
  }

  if (method === "GET" && pathname === "/api/qsys/bindings") {
    // Read only: the check reruns when the views, the allowlist or the catalog change.
    await qsysBindings.settled();
    const answer = qsysBindings.current();
    if ("report" in answer) return json(res, answer.report);
    // Never an empty report in place of a check that could not run: empty means every binding resolves.
    // The code says which of the two a 503 is.
    error(res, answer.error === "not-connected" ? "the Q-SYS Core is not connected" : "the binding check could not run: the saved views or the allowlist could not be read; see /log", 503, answer.error);
    return;
  }

  if (method === "GET" && pathname === "/api/qsys/panel-repairs") {
    // What the last load of the views changed in panel blocks (a shared address, a
    // block on a view that cannot be a panel). Read only.
    json(res, qsysSlugRepairs());
    return;
  }

  if (method === "GET" && pathname === "/api/qsys/write-log") {
    json(res, await qsysWriteLog.list());
    return;
  }

  if (method === "GET" && pathname === "/api/qsys/pin") {
    json(res, await pinState());
    return;
  }

  if (method === "PUT" && pathname === "/api/qsys/pin") {
    const body = await readObjectBody(req, res);
    if (!body) return;
    if (body.pin !== null && !isPin(body.pin)) return error(res, `pin must be ${PIN_DIGITS} digits, or null to remove it`);
    try {
      await setPin(body.pin, remoteOf(req));
    } catch (err) {
      // The reason (a disk error) goes to /log; the page gets a sentence it can show.
      console.warn(`[qsys] the staff PIN could not be saved: ${scrubCause(errorMessage(err))}`);
      return error(res, "the staff PIN could not be saved, so it is unchanged; see /log", 500);
    }
    json(res, await pinState());
    return;
  }

  if (method === "POST" && pathname === "/api/qsys/pin/check") {
    const body = await readObjectBody(req, res);
    if (!body) return;
    if (typeof body.pin !== "string" || body.pin.length > 16) return error(res, "pin must be text");
    json(res, await checkPin(body.pin, remoteOf(req)));
    return;
  }
}
