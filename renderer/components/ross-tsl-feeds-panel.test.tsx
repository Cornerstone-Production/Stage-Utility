// Ross TSL feeds: a new feed takes the smallest unused TSL address, and every
// control in a feed row has a name a screen reader can read.
//
// NOT UNIT-TESTED: layout and focus rings, which jsdom cannot see.

import { strict as assert } from "node:assert";
import { after, beforeEach, describe, test } from "node:test";

import { eventually, installDom, unmountAndTeardown } from "../test-dom.js";

const teardown = installDom();

const { render, cleanup, fireEvent, screen } = await import("@testing-library/react");
const { installFakeServer, withQueryClient, blankState, settleFor } = await import("../test-fixtures/integrations-harness.js");
const { RossTslFeedsPanel, firstFreeTslIndex } = await import("./ross-tsl-feeds-panel.js");

let server = installFakeServer();

beforeEach(() => {
  cleanup();
  server.restore();
  server = installFakeServer();
});

after(() =>
  unmountAndTeardown(cleanup, () => {
    server.restore();
    teardown();
  }),
);

describe("the Ross TSL feeds", () => {
  const feed = (id: string, displayIndex: number) => ({ id, metric: "attendance", zoneId: null, displayIndex, prefix: "", suffix: "" });

  test("firstFreeTslIndex is the smallest unused address, and stays in range when all are taken", () => {
    assert.equal(firstFreeTslIndex([]), 0);
    assert.equal(firstFreeTslIndex([0, 1, 2]), 3);
    assert.equal(firstFreeTslIndex([1, 2]), 0);
    assert.equal(firstFreeTslIndex([0, 2, 3]), 1);
    assert.equal(firstFreeTslIndex(Array.from({ length: 127 }, (_, i) => i)), 126);
  });

  test("Add after removing the first feed takes the freed address, not a second 2", async () => {
    const state = blankState("ross-tsl", { config: { feeds: [feed("f0", 0), feed("f1", 1), feed("f2", 2)] } });
    render(withQueryClient(<RossTslFeedsPanel state={state} onStateChange={() => {}} />));
    await settleFor(40);
    fireEvent.click((await eventually(() => screen.getAllByRole("button", { name: "Remove feed" })))[0]!);
    fireEvent.click(screen.getByRole("button", { name: /Add feed/ }));
    await eventually(() =>
      assert.deepEqual(
        screen.getAllByLabelText("TSL number").map((i) => (i as HTMLInputElement).value),
        ["1", "2", "0"],
      ),
    );
  });

  test("every control in a feed row has a name", async () => {
    const state = blankState("ross-tsl", { config: { feeds: [feed("f0", 0)] } });
    render(withQueryClient(<RossTslFeedsPanel state={state} onStateChange={() => {}} />));
    await settleFor(40);
    for (const name of ["Metric", "Zone", "TSL number", "Prefix", "Suffix", "Remove feed"]) {
      assert.equal((await eventually(() => screen.getAllByLabelText(name))).length, 1, `no control named "${name}"`);
    }
  });
});
