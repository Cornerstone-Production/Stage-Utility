// PcoLiveDTO.serverNow is the server's clock when the answer was built; clients
// measure their own offset from it. It was stamped before the three reads the
// answer is built from, so a slow Planning Center delivered it seconds old.
// Only the network and the two cached side reads are stubbed; getLive is real.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { restorePcoRequest, setPcoAccount, stubPcoRequest } from "./fixtures/pco-request.js";

const { pcoService } = await import("./pco-service.js");

setPcoAccount(pcoService, "app", "secret");

const svc = pcoService as unknown as Record<string, unknown>;
const real = { ...svc };

beforeEach(() => pcoService.clearCache());
afterEach(() => {
  Object.assign(svc, real);
  restorePcoRequest(pcoService);
});

describe("the live reading's serverNow", () => {
  it("is the time the answer was built, after the reads, not before them", async (t) => {
    const START = 1_700_000_000_000;
    t.mock.timers.enable({ apis: ["Date"], now: START });
    // Each read takes two seconds of the clock.
    stubPcoRequest(pcoService, async () => {
      t.mock.timers.tick(2000);
      return { data: { id: "21", type: "Live", attributes: {}, relationships: {} }, included: [] };
    });
    svc.getPlanTimes = async () => {
      t.mock.timers.tick(2000);
      return [];
    };
    svc.listPlanItems = async () => {
      t.mock.timers.tick(2000);
      return [];
    };
    const live = await pcoService.getLive("11", "21");
    assert.equal(Date.parse(live.serverNow), START + 6000, `serverNow was ${live.serverNow}: stamped before the reads`);
  });
});
