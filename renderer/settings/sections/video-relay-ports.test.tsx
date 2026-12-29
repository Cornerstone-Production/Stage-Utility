// video-relay-ports.test.tsx — the Advanced page's Video relay ports card:
// prefilled from GET /api/video/state, saved through PATCH /api/video/ports,
// and the rule's error shown inline rather than swallowed.

import { strict as assert } from "node:assert";
import { after, afterEach, beforeEach, test } from "node:test";

import { eventually, installRenderDom, settle } from "../../test-dom.js";
import { appProviders } from "../../test-fixtures/app-providers.js";
import { DEFAULT_VIDEO_PORTS } from "@main/types/video";

import { fakeNetwork, reply } from "@main/services/fixtures/fake-network";

const teardown = installRenderDom();

const { render, cleanup, fireEvent, screen, within } = await appProviders();
const { __resetReplayCacheForTests } = await import("../../lib/api.js");
const { VideoRelayPortsPanel } = await import("./video-relay-ports.js");

type VideoPorts = import("@main/types/video").VideoPorts;

after(teardown);
afterEach(() => {
  __resetReplayCacheForTests();
});

const PORTS: VideoPorts = DEFAULT_VIDEO_PORTS;

interface RelayOptions {
  patchError?: string;
  /** Feeds the relay is carrying, by status.state; the relay is "running" when any is given. */
  running?: { feeds: ("live" | "delayed" | "waiting")[] };
}

let options: RelayOptions;
let holdRead: boolean;
const net = fakeNetwork({
  "GET /api/video/state": () => {
    if (holdRead) return new Promise(() => {});
    return {
      rev: 1,
      relay: options.running ? { state: "running", version: "1", ports: PORTS } : { state: "off" },
      kinds: [],
      ports: PORTS,
      feeds: (options.running?.feeds ?? []).map((state, i) => ({
        id: `f${i}`,
        name: `Cam ${i}`,
        kind: "push",
        source: { kind: "push", protocol: "rtmp" },
        status: { state },
      })),
    };
  },
  "PATCH /api/video/ports": ({ body }) => options.patchError ? reply(400, { error: options.patchError }) : { ports: body },
});
beforeEach(() => {
  options = {};
  holdRead = false;
  net.requests.length = 0;
});

/** The panel last drawn: what it shows is looked for inside it, as a toast can say the same. */
let panel: ReturnType<typeof render>;
const here = () => within(panel.container);

async function renderPanel(opts: RelayOptions = {}) {
  options = opts;
  panel = render(<VideoRelayPortsPanel />);
  await settle();
  // The ports are a read behind the first paint; every test starts from them.
  await eventually(() =>
    assert.equal(here().getByRole("textbox", { name: "RTMP" }).getAttribute("value"), String(PORTS.rtmp), "the ports never loaded"),
  );
}

test("prefills all six ports from the server", async () => {
  await renderPanel();
  assert.equal(here().getByRole("textbox", { name: "RTMP" }).getAttribute("value"), "1935");
  assert.equal(here().getByRole("textbox", { name: "SRT" }).getAttribute("value"), "8890");
  assert.equal(here().getByRole("textbox", { name: "Video to screens (UDP)" }).getAttribute("value"), "8189");
  assert.equal(here().getByRole("textbox", { name: "WebRTC signalling" }).getAttribute("value"), "8889");
  assert.equal(here().getByRole("textbox", { name: "HLS" }).getAttribute("value"), "8888");
  assert.equal(here().getByRole("textbox", { name: "Relay API" }).getAttribute("value"), "9997");
});

test("Save PATCHes every field, including the one just edited", async () => {
  await renderPanel();
  fireEvent.change(here().getByRole("textbox", { name: "RTMP" }), { target: { value: "21935" } });
  fireEvent.click(here().getByRole("button", { name: "Save" }));
  await settle();

  const saved = await eventually(() => {
    const found = net.sent("PATCH /api/video/ports")[0];
    assert.ok(found, "Save never PATCHed /api/video/ports");
    return found;
  });
  assert.deepEqual(saved.body, { ...PORTS, rtmp: 21935 });
  await eventually(() => assert.ok(here().getByText("Saved.")));
});

test("a refused save shows the rule inline, rather than swallowing it", async () => {
  await renderPanel({ patchError: "Every port must be different." });
  fireEvent.click(here().getByRole("button", { name: "Save" }));
  await settle();
  await eventually(() => assert.match(here().getByRole("alert").textContent ?? "", /must be different/));
  assert.equal(screen.getAllByRole("alert").length, 1, "the rule is said once, by one alert");
});

test("the Loading placeholder does not carry the setting id: only the real form does", async () => {
  // A read that never answers: the panel stays on its placeholder.
  holdRead = true;
  const { container } = render(<VideoRelayPortsPanel />);
  await settle();
  assert.match(container.textContent ?? "", /Loading…/);
  assert.equal(container.querySelector("[data-setting-id]"), null, "the placeholder is counted as the ports row");
});

test("Save on a running relay carrying feeds asks first, names the count, and sends nothing until accepted", async () => {
  await renderPanel({ running: { feeds: ["live", "delayed", "waiting"] } });
  fireEvent.change(here().getByRole("textbox", { name: "RTMP" }), { target: { value: "21935" } });
  fireEvent.click(here().getByRole("button", { name: "Save" }));
  const dialog = await eventually(() => screen.getByRole("alertdialog"));
  assert.match(dialog.textContent ?? "", /2 feeds/, "the dialog does not say how many feeds drop");
  assert.match(dialog.textContent ?? "", /reconnect/);
  assert.equal(net.sent("PATCH /api/video/ports").length, 0, "the ports were sent before the operator answered");
  fireEvent.click(within(dialog).getByRole("button", { name: "Restart relay" }));
  await eventually(() => assert.equal(net.sent("PATCH /api/video/ports").length, 1));
  assert.deepEqual(net.sent("PATCH /api/video/ports")[0].body, { ...PORTS, rtmp: 21935 });
});

test("declining the restart sends nothing", async () => {
  await renderPanel({ running: { feeds: ["live"] } });
  fireEvent.change(here().getByRole("textbox", { name: "RTMP" }), { target: { value: "21935" } });
  fireEvent.click(here().getByRole("button", { name: "Save" }));
  const dialog = await eventually(() => screen.getByRole("alertdialog"));
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  await settle();
  assert.equal(net.sent("PATCH /api/video/ports").length, 0);
  assert.equal(screen.queryByText("Saved."), null);
});

test("no confirm when no feed is live, or when no port changed", async () => {
  await renderPanel({ running: { feeds: ["waiting"] } });
  fireEvent.change(here().getByRole("textbox", { name: "RTMP" }), { target: { value: "21935" } });
  fireEvent.click(here().getByRole("button", { name: "Save" }));
  await eventually(() => assert.equal(net.sent("PATCH /api/video/ports").length, 1));
  assert.equal(screen.queryByRole("alertdialog"), null);
  cleanup();
  __resetReplayCacheForTests();
  net.requests.length = 0;
  await renderPanel({ running: { feeds: ["live"] } });
  fireEvent.click(here().getByRole("button", { name: "Save" }));
  await eventually(() => assert.equal(net.sent("PATCH /api/video/ports").length, 1));
  assert.equal(screen.queryByRole("alertdialog"), null, "re-saving the same ports restarts nothing, so it must not ask");
});
