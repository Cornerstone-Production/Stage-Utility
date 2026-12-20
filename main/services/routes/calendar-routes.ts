// calendar-routes.ts — the Planning Center Calendar month grid.
//
// One route. The grid is built HERE rather than in the browser because the days
// have to be bucketed in the app time zone, which is a server setting the
// renderer cannot see — see main/services/calendar-grid.ts for why that is not
// a detail.
//
// Every route must finish responding before it returns (see RouteCtx).

import { replyMessage } from "../reply-error.js";
import { monthOffsetOf } from "../calendar-grid.js";
import { stageController } from "../stage-controller.js";
import { type RouteCtx, json, error, pcoReadFailed } from "./context.js";

export async function calendarRoutes(c: RouteCtx): Promise<void> {
  const { res, pathname, url, method } = c;

  if (method === "GET" && pathname === "/api/pco/calendar") {
    // Reject a malformed month because a fallback would draw one nobody asked for.
    const month = url.searchParams.get("month");
    let offset = 0;
    if (month !== null) {
      try {
        offset = monthOffsetOf(month);
      } catch (err) {
        error(res, replyMessage(err));
        return;
      }
    }
    try {
      json(res, await stageController.getCalendarGrid(url.searchParams.get("viewId"), offset));
    } catch (err) {
      // A 502 here means Planning Center failed after month validation.
      pcoReadFailed(res, "calendar", err);
    }
    return;
  }

  // The org's calendars and tags, for the two pickers in a calendar View's
  // settings. Read live so a renamed tag appears under its new name.
  if (method === "GET" && pathname === "/api/pco/calendar-sources") {
    try {
      json(res, await stageController.listCalendarSources());
    } catch (err) {
      pcoReadFailed(res, "calendar sources", err);
    }
    return;
  }
}
