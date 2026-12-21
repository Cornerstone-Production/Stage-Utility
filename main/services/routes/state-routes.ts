// state-routes.ts — Health + stage state
//
// The health probe and the full StageState snapshot.

import { type RouteCtx, json, error, pcoReadFailed, queryFlag, queryNumber } from "./context.js";
import { stageController } from "../stage-controller.js";
import { SERVER_VERSION } from "../server-version.js";
import { UPCOMING_DEFAULT_DAYS, UPCOMING_MAX_DAYS } from "../upcoming-plans.js";
import { isPcoId } from "../field-rules.js";

export async function stateRoutes(c: RouteCtx): Promise<void> {
  const { res, pathname, url, method } = c;
    // The health probe identifies the Stage Utility server to external clients.
    if (method === "GET" && pathname === "/api/health") {
      json(res, {
        ok: true,
        app: "stage-utility",
        version: SERVER_VERSION,
        name: stageController.getState().appName,
      });
      return;
    }

    // ── Stage state ───────────────────────────────────────────────────────
    if (method === "GET" && pathname === "/api/state") {
      json(res, stageController.getState());
      return;
    }

    if (method === "GET" && pathname === "/api/service-types") {
      try {
        json(res, await stageController.listServiceTypes());
      } catch (err) {
      // A 502 here means reaching Planning Center failed.
        pcoReadFailed(res, "service types", err);
      }
      return;
    }

    if (method === "GET" && pathname === "/api/team-positions") {
      // `?all=1` returns positions for every type and lists unreadable types in `failed`.
      const wantsAll = queryFlag(url, "all", false);
      if (wantsAll === null) {
        error(res, "all must be 1 or true");
        return;
      }
      const requested = url.searchParams.get("serviceTypeId");
      // The id is spliced into a Planning Center URL path, so it is checked
      // here rather than trusted. Absent is fine (the service type selected in
      // the app, `state.serviceTypeId`); present and not shaped like an id is the
      // caller's mistake.
      if (!wantsAll && requested !== null && !isPcoId(requested)) {
        error(res, "serviceTypeId is not a Planning Center id");
        return;
      }
      try {
        json(
          res,
          wantsAll
            ? await stageController.listAllTeamPositions()
            : await stageController.listTeamPositions(requested ?? undefined),
        );
      } catch (err) {
        pcoReadFailed(res, "team positions", err);
      }
      return;
    }

    // Every allowed service type's plans in one dated list, for the editor's plan
    // switcher. Deliberately 200 even when Planning Center is unreachable: the
    // body carries `unavailable` and the editor stays usable on the plan the
    // machine is already on, where a 502 would read as "this app is broken".
    if (method === "GET" && pathname === "/api/plans/upcoming") {
      // Floor first so anything under a whole day uses the default.
      const asked = queryNumber(url, "days");
      const whole = asked === null ? 0 : Math.floor(asked);
      const days = whole > 0 ? Math.min(whole, UPCOMING_MAX_DAYS) : UPCOMING_DEFAULT_DAYS;
      const dto = await stageController.getUpcomingPlanList(days);
      // Also a header, so a proxy or a curl can see the age without parsing.
      res.setHeader("X-Plans-Cache-Age-Ms", String(dto.cacheAgeMs));
      json(res, dto);
      return;
    }

    if (method === "GET" && pathname === "/api/plans") {
      const serviceTypeId = url.searchParams.get("serviceTypeId");
      if (!serviceTypeId) {
        error(res, "serviceTypeId query param required");
        return;
      }
      try {
        json(res, await stageController.listPlans(serviceTypeId));
      } catch (err) {
        pcoReadFailed(res, "plans", err);
      }
      return;
    }

}
