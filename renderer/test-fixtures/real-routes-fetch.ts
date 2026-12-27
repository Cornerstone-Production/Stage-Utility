// real-routes-fetch.ts — an answer for a fakeNetwork route that comes from the REAL
// server route module.
//
// A renderer test that writes the server's answer itself proves the page against
// what its author thought the server says. `answerFrom` hands the request to the
// real route (through route-harness, no socket) so the page is proved against the
// bytes a server sends: the rules route's 409s and issues, the views route's
// revision check, the cue route's cooldown.
//
//   const net = fakeNetwork({
//     "GET /api/automation/rules": answerFrom(callRoute, automationRoutes),
//     "PATCH /api/views/:id": answerFrom(callRoute, viewRoutes),
//   });
//
// The route modules and `callRoute` are PASSED IN rather than imported here: the engine
// and stage controller read STAGE_UTILITY_DATA when they load, so the test sets it, then
// imports them, then calls this.
//
// A request the table does not name fails the test (see fake-network.ts). A write held
// until the test lets it go is a few lines in the test that needs it: await the real
// answer, then await the test's own promise before returning the response.
//
// TEST-ONLY: no `.test.` in the filename on purpose, so `npm test`'s glob does not
// pick this up as a (zero-test) suite of its own.

import type { FakeRequest } from "../../main/services/fixtures/fake-network.js";
import type { RouteCtx } from "../../main/services/routes/context.js";
import type { Captured, RequestOptions } from "../../main/services/routes/route-harness.js";

type Route = (c: RouteCtx) => Promise<void>;

/** What the app's own page sends: an Origin naming this server. */
export const BROWSER = { origin: "http://stage.local:8788", host: "stage.local:8788" };

/** A route's answer that the real `handler` gives the request, as a Response. */
export const answerFrom =
  (callRoute: (route: Route, path: string, opts?: RequestOptions) => Promise<Captured>, handler: Route) =>
  async (req: FakeRequest): Promise<Response> => {
    const out = await callRoute(handler, req.url, { method: req.method, headers: BROWSER, body: req.body });
    return new Response(out.body, { status: out.status ?? 500, headers: out.headers });
  };
