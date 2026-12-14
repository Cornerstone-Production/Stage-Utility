// With Planning Center not set up, a route that needs it answers 400: the operator's own
// setup, not a server fault (500) and not Planning Center being down (502).
//
// A route that throws is answered by the dispatcher at replyStatus, so that is what is held
// here for those; a route that catches answers itself.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("stage-pco-not-configured-", { home: true });

const { serviceCueRoutes } = await import("./servicecue-routes.js");
const { stateRoutes } = await import("./state-routes.js");
const { callRoute } = await import("./route-harness.js");
const { replyStatus } = await import("../reply-error.js");

/** The status a client gets: the route's own answer, or the dispatcher's for what it threw. */
async function statusOf(route: typeof serviceCueRoutes, path: string, body?: unknown): Promise<number | null> {
  try {
    const r = await callRoute(route, path, body === undefined ? { method: "GET" } : { method: "POST", body });
    return r.status;
  } catch (err) {
    return replyStatus(err);
  }
}

describe("a Planning Center route with Planning Center not set up", () => {
  const cases: [string, typeof serviceCueRoutes, string, unknown][] = [
    ["choosing a service type", serviceCueRoutes, "/api/service-type", { id: "100" }],
    ["choosing a plan", serviceCueRoutes, "/api/plan", { id: "1001" }],
    ["the next plan", serviceCueRoutes, "/api/plan/next", {}],
    ["Live next", serviceCueRoutes, "/api/live/next", {}],
    ["Live previous", serviceCueRoutes, "/api/live/previous", {}],
    ["the service types", stateRoutes, "/api/service-types", undefined],
    ["the plans", stateRoutes, "/api/plans?serviceTypeId=100", undefined],
  ];
  for (const [what, route, path, body] of cases) {
    it(`answers 400 for ${what}`, async () => {
      assert.equal(await statusOf(route, path, body), 400);
    });
  }
});
