// A service type or plan id from a request is spliced into a Planning Center URL
// path, and that URL carries the operator's App ID and secret. An id of `1/plans`,
// `1?x=`, `1%2F2` or `..` is a request for some other endpoint made with them.
//
// Driven through the real routes, the real controller and the real Planning Center clients, with
// only the network replaced, because what is under test is whether anything leaves the
// process and what the caller is told. Each route below takes the id straight from
// its query string.

import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { recordConsole } from "../fixtures/console-record.js";
import { fakeNetwork } from "../fixtures/fake-network.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";
import { setPcoAccount } from "../fixtures/pco-request.js";

tempDataDir("pco-id-routes-");

const { stateRoutes } = await import("./state-routes.js");
const { serviceCueRoutes } = await import("./servicecue-routes.js");
const { callRoute } = await import("./route-harness.js");
await import("../stage-controller.js");
const { pcoHttp } = await import("../pco-http.js");

// Only a numeric id gets as far as Planning Center: the plans of that service type, past and future.
const net = fakeNetwork({ "GET https://api.planningcenteronline.com/services/v2/service_types/123/plans?filter&order&per_page": () => ({ data: [] }) });
const sent = (): string[] => net.requests.map((req) => req.url);

beforeEach(() => {
  setPcoAccount(pcoHttp, "app", "secret");
  net.requests.length = 0;
});

const BAD_IDS = ["1/plans", "1?x=", "1%2F2", "..", "1#", ""];

const ROUTES: { name: string; route: Parameters<typeof callRoute>[0]; path: (id: string) => string; param: string }[] = [
  { name: "plans", route: stateRoutes, path: (id) => `/api/plans?serviceTypeId=${id}`, param: "serviceTypeId" },
  { name: "note categories", route: serviceCueRoutes, path: (id) => `/api/servicecue/note-categories?serviceTypeId=${id}`, param: "serviceTypeId" },
  { name: "rundown", route: serviceCueRoutes, path: (id) => `/api/servicecue/rundown?serviceTypeId=${id}`, param: "serviceTypeId" },
];

describe("an id that is not a Planning Center id", () => {
  for (const r of ROUTES) {
    test(`${r.name}: is a 400 naming the parameter, and nothing is fetched`, async (t) => {
      const said = recordConsole(t);
      for (const bad of BAD_IDS.filter((b) => b !== "")) {
        const out = await callRoute(r.route, r.path(encodeURIComponent(bad)));
        assert.equal(out.status, 400, `${r.name} with ${JSON.stringify(bad)}`);
        assert.match(String((out.json as { error?: string }).error), new RegExp(`${r.param} is not a Planning Center id`));
      }
      assert.deepEqual(sent(), [], "a request left for Planning Center");
      assert.ok(said.text("warn", "error").some((l) => l.includes("[pco]") && l.includes("refused")), "the refusal left no [pco] line");
    });
  }

  test("plans: a refused id is not taken for a Planning Center outage", async (t) => {
    const said = recordConsole(t);
    for (const bad of ["abc", "12a", "x".repeat(300)]) {
      const out = await callRoute(stateRoutes, `/api/plans?serviceTypeId=${bad}`);
      assert.equal(out.status, 400);
    }
    assert.deepEqual(said.matching("[plans]"), [], "a refused id was logged as plans that could not be read");
  });

  test("a numeric id still goes through, to the path it was built for", async () => {
    const out = await callRoute(stateRoutes, "/api/plans?serviceTypeId=123");
    assert.equal(out.status, 200);
    assert.ok(sent().length > 0);
    assert.ok(sent().every((u) => new URL(u).pathname.startsWith("/services/v2/service_types/123/plans")), sent().join("\n"));
  });
});
