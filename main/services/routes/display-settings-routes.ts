// display-settings-routes.ts — Per-display toggles
//
// Small display-facing switches: QR visibility, onboarding dismissal, forced
// refresh, NDI visibility, public URL and caption colors.
//
// Extracted verbatim from remote-server.ts's route chain; a bare `return` still
// means "handled, stop" (see RouteCtx). Ordering within this module is preserved.

import { errorMessage } from "../errors.js";
import { isNameList, isOneLine, storedOr } from "../../types/is-record.js";
import { isSafeKey } from "../safe-key.js";
import { CAPTION_COLOR, MAX_CAPTION_CHANNEL } from "../settings-rules.js";
import { isColorText, MAX_COLOR_LENGTH } from "../../types/css-color.js";
import { barConfigStore, MAX_BAR_ITEM_LENGTH, MAX_BAR_ITEMS } from "../bar-config-store.js";
import { type RouteCtx, json, error, readJsonObject, replyFailure, typedFields, requiredField } from "./context.js";
import { hostNames } from "../host-names.js";
import { refuseUnansweredHost } from "./host-name-routes.js";
import { stageController } from "../stage-controller.js";
import { validateSidebarArrangement } from "../sidebar-arrangement.js";
import { scrubCause } from "../scrub.js";

export async function displaySettingsRoutes(c: RouteCtx): Promise<void> {
  const { req, res, pathname, method } = c;
    // ── Context bar items ─────────────────────────────────────────────────
    // Which items appear and in what order. Global config, so every operator
    // reads the same strip.
    //
    // Two sets, `items` for a desktop page and `mobileItems` for a phone. BOTH
    // are optional and an omitted one is left as it stands — the bar editor
    // edits one at a time. A present one still has to be a string[]: a request
    // that sent `items: "clock"` used to be rejected and must go on being
    // rejected now that its absence is legal.
    if (method === "POST" && pathname === "/api/bar-items") {
      const body = await readJsonObject(req);
      // Bounded: both sets ride every state broadcast.
      for (const key of ["items", "mobileItems"] as const) {
        if (body[key] !== undefined && !isNameList(body[key], MAX_BAR_ITEMS, MAX_BAR_ITEM_LENGTH, barConfigStore.get()[key])) {
          error(res, `body.${key} must be at most ${MAX_BAR_ITEMS} item ids of up to ${MAX_BAR_ITEM_LENGTH} characters`);
          return;
        }
      }
      if (body.items === undefined && body.mobileItems === undefined) {
        error(res, "body.items or body.mobileItems (string[]) required");
        return;
      }
      json(res, await stageController.setBarItems({
        items: body.items as string[] | undefined,
        mobileItems: body.mobileItems as string[] | undefined,
      }));
      return;
    }

    // ── Sidebar arrangement ───────────────────────────────────────────────
    // Sections, their order and names, and the pages hidden. Global config, so
    // every operator reads the same sidebar. Refused whole, with the reason, when
    // any part breaks a rule: a half-applied arrangement is one nobody made.
    if (method === "POST" && pathname === "/api/sidebar") {
      const body = await readJsonObject(req);
      let next;
      try {
        next = validateSidebarArrangement(body);
      } catch (err) {
        const reason = errorMessage(err);
        console.log(`[sidebar] save refused: ${scrubCause(reason)}`);
        error(res, reason);
        return;
      }
      json(res, await stageController.setSidebar(next));
      return;
    }

    // ── Saved colours ─────────────────────────────────────────────────────
    // The operator's own palette, kept beside the app's. Global config.
    if (method === "POST" && pathname === "/api/saved-colors") {
      const body = await readJsonObject(req);
      const keep = requiredField(body, "keep", "boolean");
      const color = typeof body.color === "string" ? body.color.trim() : "";
      // A colour kept is one the picker can read back. One stored before this
      // check, whatever it holds, can still be forgotten.
      if (!(keep ? isColorText(color) : storedOr(color, stageController.getState().savedColors, isColorText))) {
        error(res, `body.color must be a color the picker reads (#rgb, #rrggbb, #rrggbbaa, rgb() or rgba()) of at most ${MAX_COLOR_LENGTH} characters`);
        return;
      }
      json(res, await stageController.setSavedColor(color, keep));
      return;
    }

    // ── Kiosk discovery ───────────────────────────────────────────────────
    if (method === "POST" && pathname === "/api/kiosk-discovery") {
      const body = await readJsonObject(req);
      const enabled = requiredField(body, "enabled", "boolean");
      json(res, await stageController.setKioskDiscovery(enabled));
      return;
    }

    // A new id for this server, offered while another server answers with this
    // one. Refused (409) otherwise, by the controller, which says why.
    if (method === "POST" && pathname === "/api/server-id/new") {
      json(res, await stageController.newServerId());
      return;
    }

    // ── Mac helpers and Windows kiosks follow this server's version ───────
    if (method === "POST" && pathname === "/api/machine-updates/auto") {
      const body = await readJsonObject(req);
      const enabled = requiredField(body, "enabled", "boolean");
      json(res, await stageController.setAutoUpdateMachines(enabled));
      return;
    }

    // ── QR visibility ─────────────────────────────────────────────────────
    if (method === "POST" && pathname === "/api/show-qr") {
      const body = await readJsonObject(req);
      const show = requiredField(body, "show", "boolean");
      const state = await stageController.setShowQr(show);
      json(res, state);
      return;
    }

    // ── Onboarding checklist dismissal ─────────────────────────────────────
    if (method === "POST" && pathname === "/api/onboarding-dismissed") {
      const body = await readJsonObject(req);
      const dismissed = requiredField(body, "dismissed", "boolean");
      const state = await stageController.setOnboardingDismissed(dismissed);
      json(res, state);
      return;
    }

    // ── Remote display refresh ──────────────────────────────────────────────
    // POST /api/displays/refresh — reload kiosk pages. Optional body.id targets
    // a single output; omitted/empty reloads all connected displays.
    if (method === "POST" && pathname === "/api/displays/refresh") {
      const body = await readJsonObject(req);
      const target = typeof body.id === "string" ? body.id : "";
      stageController.refreshDisplays(target);
      json(res, { ok: true, target: target || "all" });
      return;
    }

    // ── NDI visibility ──────────────────────────────────────────────────────
    if (method === "POST" && pathname === "/api/ndi-enabled") {
      const body = await readJsonObject(req);
      const enabled = requiredField(body, "enabled", "boolean");
      const state = await stageController.setNdiEnabled(enabled);
      json(res, state);
      return;
    }

    // ── Baptism auto-start ──────────────────────────────────────────────────
    //
    // stageController.setBaptismAutoStart existed with no route and no caller in
    // main/ at all: the client posted to /api/settings/baptism-auto-start, which
    // no module handled, so the operator got a 404 toast and the setting never
    // persisted. Filed here beside the other settings setters rather than under
    // /api/settings/, which was a path shape nothing else in this app uses.
    if (method === "POST" && pathname === "/api/baptism-auto-start") {
      const patch = typedFields(res, await readJsonObject(req), { enabled: "boolean", testimonyKeyword: "string" });
      if (!patch) return;
      if (Object.keys(patch).length === 0) {
        error(res, "body.enabled (boolean) or body.testimonyKeyword (string) required");
        return;
      }
      json(res, await stageController.setBaptismAutoStart(patch));
      return;
    }

    // ── Public URL (DNS) ────────────────────────────────────────────────────
    if (method === "POST" && pathname === "/api/public-url") {
      // The Public address is an answered name, so it changes only by a request whose own name already is.
      if (refuseUnansweredHost(req, res)) return;
      const body = await readJsonObject(req);
      const url = typeof body.url === "string" ? body.url : null;
      let state;
      try {
        state = await stageController.setPublicUrl(url);
      } catch (err) {
        replyFailure(res, err);
        return;
      }
      hostNames.publicUrlChanged();
      json(res, state);
      return;
    }

    // ── Icon tint (display id or tool path) ─────────────────────────────────
    if (method === "POST" && pathname === "/api/icon-color") {
      const body = await readJsonObject(req);
      const key = typeof body.key === "string" ? body.key : "";
      const color = typeof body.color === "string" ? body.color : "";
      try {
        json(res, await stageController.setIconColor(key, color));
      } catch (err) {
        replyFailure(res, err);
      }
      return;
    }

    // ── Icon glyph (display id or tool path) ────────────────────────────────
    if (method === "POST" && pathname === "/api/icon-glyph") {
      const body = await readJsonObject(req);
      const key = typeof body.key === "string" ? body.key : "";
      const glyph = typeof body.glyph === "string" ? body.glyph : "";
      try {
        json(res, await stageController.setIconGlyph(key, glyph));
      } catch (err) {
        replyFailure(res, err);
      }
      return;
    }

    // ── Caption channel colors ──────────────────────────────────────────────
    if (method === "POST" && pathname === "/api/caption-colors") {
      const body = await readJsonObject(req);
      const channel = typeof body.channel === "string" ? body.channel.trim() : "";
      // A name of one line the controller can key a map by. One already saved past the cap or
      // holding a character the rule forbids can still be cleared: only a new pick is held to it.
      const saved = Object.keys(stageController.getState().captionChannelColors);
      if (!storedOr(channel, saved, (c) => c !== "" && isOneLine(c, MAX_CAPTION_CHANNEL) && isSafeKey(c))) {
        error(res, `body.channel must be a channel name of one line, 1 to ${MAX_CAPTION_CHANNEL} characters`);
        return;
      }
      // null (or blank) clears the channel back to automatic. Any other value is a color the
      // channel will keep, so one that is not a hex color is refused rather than read as a clear:
      // it used to answer 200 and delete the color the channel had.
      const raw = body.color;
      const clears = raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "");
      if (!clears && !(typeof raw === "string" && CAPTION_COLOR.test(raw.trim()))) {
        error(res, "body.color must be a hex color (#rgb or #rrggbb), or null to go back to automatic");
        return;
      }
      const state = await stageController.setCaptionChannelColor(channel, clears ? null : (raw as string));
      json(res, state);
      return;
    }

    // Whether a channel with no custom pick above follows ProdCom's own color.
    if (method === "POST" && pathname === "/api/caption-colors/follow-prodcom") {
      const body = await readJsonObject(req);
      const on = requiredField(body, "on", "boolean");
      json(res, await stageController.setFollowProdcomColors(on));
      return;
    }

}
