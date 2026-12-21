// Two zone clicks inside one round trip send [A] then [A, B]. Built from the
// saved list, the second send was [B] and the first pick was lost.

import { strict as assert } from "node:assert";
import { after, beforeEach, describe, test } from "node:test";

import { eventually, installDom, unmountAndTeardown } from "../test-dom.js";

const teardown = installDom();

const { render, cleanup, fireEvent, screen } = await import("@testing-library/react");
const { installFakeServer, withQueryClient, blankState, settleFor } = await import("../test-fixtures/integrations-harness.js");
const { SenSourceScopePicker } = await import("./sensource-scope-picker.js");

let server = installFakeServer();
let restoreFetch: (() => void) | null = null;

beforeEach(() => {
  cleanup();
  restoreFetch?.();
  restoreFetch = null;
  server.restore();
  server = installFakeServer();
});

after(() =>
  unmountAndTeardown(cleanup, () => {
    restoreFetch?.();
    server.restore();
    teardown();
  }),
);

describe("the SenSource zone list", () => {
  test("a second click inside the first's round trip builds on the first", async () => {
    server.restore();
    server = installFakeServer(
      { sensource: { configured: true, config: { zoneIds: [] } } },
      {
        "/api/sensource/zones": [
          { zoneId: "a", name: "Zone A", locationId: null },
          { zoneId: "b", name: "Zone B", locationId: null },
        ],
        "/api/sensource/locations": [],
      },
    );
    const sent: { zoneIds: string[] }[] = [];
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      if (String(input) === "/api/integrations/sensource/config" && init?.method === "POST") {
        sent.push((JSON.parse(String(init.body)) as { config: { zoneIds: string[] } }).config);
        await held;
      }
      return inner(input as string, init);
    }) as typeof fetch;
    restoreFetch = () => {
      globalThis.fetch = inner;
    };
    // The panel's `state` never changes in this test: the first reply has not landed.
    const state = blankState("sensource", { configured: true, config: { zoneIds: [] } });
    render(withQueryClient(<SenSourceScopePicker state={state} onStateChange={() => {}} />));
    fireEvent.click(await eventually(() => screen.getByText("Zone A")));
    fireEvent.click(screen.getByText("Zone B"));
    await eventually(() => assert.equal(sent.length, 2));
    assert.deepEqual(sent.map((s) => s.zoneIds), [["a"], ["a", "b"]]);
    release();
    await settleFor(40);
  });
});

