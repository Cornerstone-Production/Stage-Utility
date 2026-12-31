// Two zone clicks inside one round trip send [A] then [A, B]. Built from the
// saved list, the second send was [B] and the first pick was lost.

import { strict as assert } from "node:assert";
import { after, beforeEach, describe, test } from "node:test";

import { fakeNetwork } from "@main/services/fixtures/fake-network";
import { eventually, installDom, unmountAndTeardown } from "../test-dom.js";
import { FakeEventSource } from "../test-fixtures/fake-event-source.js";

const teardown = installDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { render, cleanup, fireEvent, screen } = await import("@testing-library/react");
const { withQueryClient, blankState, settleFor } = await import("../test-fixtures/integrations-harness.js");
const { SenSourceScopePicker } = await import("./sensource-scope-picker.js");

after(() => unmountAndTeardown(cleanup, teardown));

beforeEach(cleanup);

describe("the SenSource zone list", () => {
  test("a second click inside the first's round trip builds on the first", async (t) => {
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    const net = fakeNetwork(
      {
        "GET /api/sensource/zones": [
          { zoneId: "a", name: "Zone A", locationId: null },
          { zoneId: "b", name: "Zone B", locationId: null },
        ],
        "GET /api/sensource/locations": [],
        // The first reply is held, so the second click comes before it lands.
        "POST /api/integrations/sensource/config": async () => {
          await held;
          return blankState("sensource", { configured: true, config: { zoneIds: [] } });
        },
      },
      t,
    );
    const sent = () => net.sent("POST /api/integrations/sensource/config").map((r) => (r.body as { config: { zoneIds: string[] } }).config);
    // The panel's `state` never changes in this test: the first reply has not landed.
    const state = blankState("sensource", { configured: true, config: { zoneIds: [] } });
    render(withQueryClient(<SenSourceScopePicker state={state} onStateChange={() => {}} />));
    fireEvent.click(await eventually(() => screen.getByText("Zone A")));
    fireEvent.click(screen.getByText("Zone B"));
    await eventually(() => assert.equal(sent().length, 2));
    assert.deepEqual(sent().map((s) => s.zoneIds), [["a"], ["a", "b"]]);
    release();
    await settleFor(40);
  });
});

