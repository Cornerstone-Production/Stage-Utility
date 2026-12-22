// The RossTalk Port saves once, on commit. It used to PATCH on every keystroke,
// each one reconnecting the target and each reply resetting the draft.

import { strict as assert } from "node:assert";
import { after, beforeEach, describe, test } from "node:test";

import { eventually, installDom, unmountAndTeardown } from "../test-dom.js";

const teardown = installDom();

const { render, cleanup, fireEvent, screen } = await import("@testing-library/react");
const { installFakeServer, withQueryClient, settleFor } = await import("../test-fixtures/integrations-harness.js");
const { RossTalkTargetsPanel } = await import("./rosstalk-targets-panel.js");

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

describe("the RossTalk Port", () => {
  test("typed digit by digit, saves once, when the field is left", async () => {
    server.restore();
    server = installFakeServer(
      {},
      {
        "/api/rosstalk/targets": {
          targets: [{ id: "r1", name: "Switcher", enabled: true, config: { host: "192.0.2.3", port: 7000, family: "carbonite" }, connection: "disconnected", message: null }],
          simulate: false,
        },
        "/api/rosstalk/commands": [],
      },
    );
    render(withQueryClient(<RossTalkTargetsPanel />));
    const port = (await eventually(() => screen.getByText("Port").closest("label")!.querySelector("input"))) as HTMLInputElement;
    for (const typed of ["7", "77", "778", "7788"]) fireEvent.change(port, { target: { value: typed } });
    await settleFor(40);
    const patches = () => server.posts.filter((p) => p.path.startsWith("/api/rosstalk/targets/r1"));
    assert.deepEqual(patches(), [], "a keystroke saved the port");
    fireEvent.blur(port);
    await eventually(() => assert.deepEqual(patches().map((p) => p.body), [{ config: { port: 7788 } }]));
  });
});


// maxLength is the browser's to enforce, which jsdom does not do for typed text;
// what is checked is that each field carries the bound the server refuses past.
describe("a RossTalk target's text fields", () => {
  test("stop at the length the server takes, so a long one is prevented rather than refused", async () => {
    server.restore();
    server = installFakeServer(
      {},
      {
        "/api/rosstalk/targets": {
          targets: [{ id: "r1", name: "Switcher", enabled: true, config: { host: "192.0.2.3", port: 7000, family: "carbonite" }, connection: "disconnected", message: null }],
          simulate: false,
        },
        "/api/rosstalk/commands": [],
      },
    );
    render(withQueryClient(<RossTalkTargetsPanel />));
    const host = (await eventually(() => screen.getByText("Host").closest("label")!.querySelector("input"))) as HTMLInputElement;
    const name = screen.getByLabelText("Target name") as HTMLInputElement;
    assert.deepEqual([name.maxLength, host.maxLength], [80, 253]);
  });
});
