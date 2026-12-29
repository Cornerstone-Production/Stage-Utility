// The live reading's rundown read says once when it fails and once when it recovers.
// Recovery is a successful read, not a non-empty rundown: a plan that reads back
// empty after an outage has still recovered, and the outage must close.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { recordConsole } from "./fixtures/console-record.js";
import { restorePcoRequest, setPcoAccount, stubPcoRequest } from "./fixtures/pco-request.js";

const { pcoHttp } = await import("./pco-http.js");
const { pcoLive } = await import("./pco-live.js");
const { pcoServicesApi } = await import("./pco-services-api.js");
const { DEFAULT_SETTLE_MS } = await import("./repeat-log.js");

setPcoAccount(pcoHttp, "app", "secret");

const svc = pcoServicesApi as unknown as Record<string, unknown>;
const real = { ...svc };

beforeEach(() => {
  pcoServicesApi.clearCache();
  stubPcoRequest(pcoHttp, async (url) => {
    if (String(url).includes("/live")) return { data: { id: "21", type: "Live", attributes: {}, relationships: {} }, included: [] };
    return { data: [] };
  });
});
afterEach(() => {
  Object.assign(svc, real);
  restorePcoRequest(pcoHttp);
});

describe("the live reading's rundown outage", () => {
  it("closes on a successful read that comes back empty", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
    const said = recordConsole(t);
    let reads = 0;
    svc.listPlanItems = async () => {
      if (reads++ === 0) throw new Error("Planning Center returned 503");
      return [];
    };
    await pcoLive.getLive("11", "21");
    t.mock.timers.tick(DEFAULT_SETTLE_MS + 1000);
    await pcoLive.getLive("11", "21");
    const lines = said.text("warn", "log", "error");
    assert.equal(lines.filter((l) => l.includes("[pco] plan rundown unavailable:") && !l.includes("recovered")).length, 1, JSON.stringify(lines));
    assert.equal(lines.filter((l) => l.includes("[pco] plan rundown unavailable: recovered")).length, 1, JSON.stringify(lines));
  });
});
