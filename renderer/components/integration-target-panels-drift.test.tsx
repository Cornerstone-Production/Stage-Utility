// Where the OSC, RossTalk and wireless target panels disagreed with one another, and
// now do not: each test is one disagreement, and is written to fail on the old code.
// What the panels share is pinned in integration-target-panels.test.tsx.
//
// NOT UNIT-TESTED, because jsdom loads no stylesheet and has no layout: whether a
// long message truncates, and the colour a class resolves to. Only the class names
// are compared here; the rendering was compared in a browser, before and after.
//
// NOTHING BELOW PASSES A DOM NODE AS AN ASSERT OPERAND: node:assert inspects its
// operand on failure, and inspecting a live jsdom element does not terminate.

import { strict as assert } from "node:assert";
import { after, describe, test, type TestContext } from "node:test";

import { fakeNetwork, reply, type Route } from "@main/services/fixtures/fake-network";
import { eventually, installRenderDom, settle } from "../test-dom.js";
import { appProviders } from "../test-fixtures/app-providers.js";

const teardown = installRenderDom();

const { client, render, screen, fireEvent, cleanup } = await appProviders();
const React = (await import("react")).default;
const { OscTargetsPanel } = await import("./osc-targets-panel.js");
const { RossTalkTargetsPanel } = await import("./rosstalk-targets-panel.js");
const { WirelessConnectionsPanel } = await import("./wireless-connections-panel.js");

after(teardown);

const text = (el: Element) => (el.textContent ?? "").replace(/\s+/g, " ").trim();

/** A server that answers reads from `reads`, by path. A write answers from `writes`, by "METHOD path"
 *  (a bare path is a POST), and a write the test did not name is not one the panel should make. */
function serve(t: TestContext, reads: Record<string, unknown>, writes: Record<string, Route> = {}) {
  const table: Record<string, Route> = {};
  for (const [path, answer] of Object.entries(reads)) table[`GET ${path}`] = answer as Route;
  for (const [key, answer] of Object.entries(writes)) table[key.includes(" ") ? key : `POST ${key}`] = answer;
  return fakeNetwork(table, t);
}

async function mount(element: React.ReactElement): Promise<void> {
  render(element);
  await settle();
}

const OSC_TARGET = (over: Record<string, unknown> = {}) => ({
  id: "t1",
  name: "Console",
  enabled: true,
  config: { host: "192.0.2.2", port: 8000 },
  connection: "disconnected",
  message: null,
  ...over,
});
const OSC_READS = (targets: unknown[]) => ({ "/api/osc/targets": targets, "/api/osc/feedback-port": { port: 9000 } });

const RT_TARGET = (over: Record<string, unknown> = {}) => ({
  id: "r1",
  name: "Switcher",
  enabled: true,
  config: { host: "192.0.2.3", port: 7788, family: "carbonite" },
  connection: "disconnected",
  message: null,
  ...over,
});
const RT_READS = (targets: unknown[]) => ({ "/api/rosstalk/targets": { targets, simulate: false }, "/api/rosstalk/commands": [] });

const WL_CONN = (over: Record<string, unknown> = {}) => ({
  id: "w1",
  name: "Receivers",
  providerId: "none",
  enabled: true,
  config: {},
  connection: "disconnected",
  message: null,
  ...over,
});
const WL_READS = (conns: unknown[]) => ({
  "/api/wireless/providers": [{ id: "none", kind: "wireless", label: "None", configSchema: [] }],
  "/api/wireless/connections": conns,
  "/api/wireless/meter-rate": { ms: 1000 },
});


const classOf = (el: Element) => (el.getAttribute("class") ?? "").split(/\s+/).sort().join(" ");

/** The element whose own text is exactly `word`. */
const wordEl = (word: string): Element => {
  const hit = [...document.querySelectorAll("span")].find((n) => n.children.length === 0 && text(n) === word);
  assert.ok(hit, `no element says "${word}"`);
  return hit;
};

describe("a list read that fails", () => {
  const cases = [
    { name: "OSC", mountIt: () => React.createElement(OscTargetsPanel), reads: { ...OSC_READS([]) }, fails: "/api/osc/targets", empty: /No OSC targets/ },
    { name: "RossTalk", mountIt: () => React.createElement(RossTalkTargetsPanel), reads: { ...RT_READS([]) }, fails: "/api/rosstalk/targets", empty: /No targets yet/ },
    { name: "wireless", mountIt: () => React.createElement(WirelessConnectionsPanel), reads: { ...WL_READS([]) }, fails: "/api/wireless/connections", empty: /No wireless connections/ },
  ];
  for (const c of cases) {
    test(`on the ${c.name} panel is an error with Retry, never an empty list, and is logged`, async (t) => {
      const net = fakeNetwork({ ...Object.fromEntries(Object.entries(c.reads).map(([path, answer]) => [`GET ${path}`, answer as Route])), [`GET ${c.fails}`]: () => reply(500, { error: "down" }) }, t);
      await mount(c.mountIt());
      await eventually(() => screen.getByRole("button", { name: "Retry" }));
      assert.match(text(document.body), /Couldn.t load/);
      assert.doesNotMatch(text(document.body), c.empty, "a failed read was drawn as an empty list, inviting an Add");
      assert.ok(net.logs.some((l) => l.tag === c.name.toLowerCase() && /load/.test(l.message)), `no log line for the failed read: ${JSON.stringify(net.logs)}`);
    });
  }
});

describe("a failed refresh", () => {
  test("leaves the rows on screen, on the OSC panel", async (t) => {
    let fail = false;
    serve(t, { ...OSC_READS([OSC_TARGET()]), "/api/osc/targets": () => (fail ? reply(500, { error: "down" }) : [OSC_TARGET()]) });
    await mount(React.createElement(OscTargetsPanel));
    await eventually(() => screen.getByRole("textbox", { name: "Target name" }));
    fail = true;
    await client().invalidateQueries({ queryKey: ["osc:listTargets"] });
    await settle();
    await settle();
    assert.ok(screen.getByRole("textbox", { name: "Target name" }), "a failed refresh took the list down");
    assert.equal(screen.queryAllByRole("button", { name: "Retry" }).length, 0);
  });
});

test("the RossTalk panel does not say \"No targets yet\" while its targets are still loading", async (t) => {
  let release: (v: unknown) => void = () => {};
  const gate = new Promise((r) => (release = r));
  serve(t, {
    ...RT_READS([RT_TARGET()]),
    "/api/rosstalk/targets": async () => {
      await gate;
      return { targets: [RT_TARGET()], simulate: false };
    },
  });
  await mount(React.createElement(RossTalkTargetsPanel));
  assert.doesNotMatch(text(document.body), /No targets yet/, "a read in flight was drawn as an empty list");
  release(null);
  await eventually(() => screen.getByRole("textbox", { name: "Target name" }));
});

describe("a Test answer", () => {
  for (const c of [
    { name: "OSC", mountIt: () => React.createElement(OscTargetsPanel), reads: OSC_READS([OSC_TARGET()]), test: "/api/osc/targets/t1/test", field: "Host", patch: "PATCH /api/osc/targets/t1" },
    { name: "wireless", mountIt: () => React.createElement(WirelessConnectionsPanel), reads: WL_READS([WL_CONN({ providerId: "p", config: { host: "192.0.2.5" } })]), test: "/api/wireless/connections/w1/test", field: "Host", patch: "PATCH /api/wireless/connections/w1" },
  ]) {
    test(`is drawn as a role=status line on the ${c.name} panel`, async (t) => {
      serve(t, c.reads, { [c.test]: () => ({ ok: true, message: "Reached it" }) });
      await mount(c.mountIt());
      fireEvent.click(await eventually(() => screen.getByRole("button", { name: "Test" })));
      await eventually(() => assert.equal(screen.getByRole("status").textContent, "Reached it"));
    });
  }

  test("goes when the operator changes a setting it ran against, on the OSC panel", async (t) => {
    // The host's save answers with the whole list, as the server does.
    serve(t, OSC_READS([OSC_TARGET()]), { "/api/osc/targets/t1/test": () => ({ ok: true, message: "Reached it" }), "PATCH /api/osc/targets/t1": [OSC_TARGET()] });
    await mount(React.createElement(OscTargetsPanel));
    fireEvent.click(await eventually(() => screen.getByRole("button", { name: "Test" })));
    await eventually(() => assert.match(text(document.body), /Reached it/));
    const host = screen.getByRole("textbox", { name: "Host" }) as HTMLInputElement;
    fireEvent.blur(host);
    await settle();
    assert.match(text(document.body), /Reached it/, "an unchanged field dropped the answer");
    fireEvent.change(host, { target: { value: "192.0.2.77" } });
    fireEvent.blur(host);
    await settle();
    assert.doesNotMatch(text(document.body), /Reached it/, "an answer about the old host stayed on screen");
  });

  test("that arrives after the operator changed the host is not shown, on the OSC panel", async (t) => {
    let release: (v: unknown) => void = () => {};
    const gate = new Promise((r) => (release = r));
    serve(t, OSC_READS([OSC_TARGET()]), {
      "/api/osc/targets/t1/test": async () => {
        await gate;
        return { ok: true, message: "Reached it" };
      },
      "PATCH /api/osc/targets/t1": [OSC_TARGET()],
    });
    await mount(React.createElement(OscTargetsPanel));
    fireEvent.click(await eventually(() => screen.getByRole("button", { name: "Test" })));
    const host = screen.getByRole("textbox", { name: "Host" }) as HTMLInputElement;
    fireEvent.change(host, { target: { value: "192.0.2.77" } });
    fireEvent.blur(host);
    await settle();
    release(null);
    await settle();
    await settle();
    assert.doesNotMatch(text(document.body), /Reached it/, "a late answer about the old host was drawn");
  });

  test("goes when the operator changes a setting it ran against, on the wireless panel", async (t) => {
    const providers = [{ id: "p", kind: "wireless", label: "Receiver", configSchema: [{ key: "host", label: "Host", type: "text", placeholder: "Receiver address" }] }];
    serve(t, { ...WL_READS([WL_CONN({ providerId: "p", config: { host: "192.0.2.5" } })]), "/api/wireless/providers": providers }, {
      "/api/wireless/connections/w1/test": () => ({ ok: true, message: "Reached it" }),
      "PATCH /api/wireless/connections/w1": [WL_CONN({ providerId: "p", config: { host: "192.0.2.5" } })],
    });
    await mount(React.createElement(WirelessConnectionsPanel));
    fireEvent.click(await eventually(() => screen.getByRole("button", { name: "Expand" })));
    fireEvent.click(await eventually(() => screen.getByRole("button", { name: "Test" })));
    await eventually(() => assert.match(text(document.body), /Reached it/));
    const host = screen.getByPlaceholderText("Receiver address") as HTMLInputElement;
    fireEvent.blur(host);
    await settle();
    assert.match(text(document.body), /Reached it/, "an unchanged field dropped the answer");
    fireEvent.change(host, { target: { value: "192.0.2.77" } });
    fireEvent.blur(host);
    await settle();
    assert.doesNotMatch(text(document.body), /Reached it/, "an answer about the old address stayed on screen");
  });

  // A provider change also takes the answer down (wireless handleProviderChange). Radix's
  // Select cannot be opened in jsdom, but it keeps a native <select> beside the trigger that
  // reports the same value, so the test changes that one and the real handler runs.
  test("goes when the operator changes the provider it ran against, on the wireless panel", async (t) => {
    const providers = [
      { id: "p", kind: "wireless", label: "Receiver", configSchema: [{ key: "host", label: "Host", type: "text", placeholder: "Receiver address" }] },
      { id: "q", kind: "wireless", label: "Other", configSchema: [] },
    ];
    const net = serve(
      t,
      { ...WL_READS([WL_CONN({ providerId: "p", config: { host: "192.0.2.5" } })]), "/api/wireless/providers": providers },
      {
        "/api/wireless/connections/w1/test": () => ({ ok: true, message: "Reached it" }),
        "PATCH /api/wireless/connections/w1": [WL_CONN({ providerId: "p", config: { host: "192.0.2.5" } })],
      },
    );
    await mount(React.createElement(WirelessConnectionsPanel));
    fireEvent.click(await eventually(() => screen.getByRole("button", { name: "Expand" })));
    fireEvent.click(await eventually(() => screen.getByRole("button", { name: "Test" })));
    await eventually(() => assert.match(text(document.body), /Reached it/));
    const native = document.querySelector("select");
    assert.ok(native, "Radix no longer renders its native select: drive the provider change another way");
    fireEvent.change(native, { target: { value: "q" } });
    await eventually(() => assert.ok(net.sent("PATCH /api/wireless/connections/w1").length > 0, "no provider write"));
    await settle();
    assert.doesNotMatch(text(document.body), /Reached it/, "an answer about the old device stayed on screen");
  });

  test("that the server refuses is logged under [osc], as the wireless panel's is", async (t) => {
    const net = serve(t, OSC_READS([OSC_TARGET()]), { "/api/osc/targets/t1/test": () => reply(500, { error: "socket closed" }) });
    await mount(React.createElement(OscTargetsPanel));
    fireEvent.click(await eventually(() => screen.getByRole("button", { name: "Test" })));
    await eventually(() => assert.match(text(document.body), /socket closed/));
    assert.ok(net.logs.some((l) => l.tag === "osc" && /socket closed/.test(l.message)), `no [osc] line: ${JSON.stringify(net.logs)}`);
  });
});

test("a target that is off reads the same on the OSC and RossTalk panels", async (t) => {
  const seen: string[] = [];
  serve(t, { ...OSC_READS([OSC_TARGET()]), ...RT_READS([RT_TARGET()]) });
  for (const element of [React.createElement(OscTargetsPanel), React.createElement(RossTalkTargetsPanel)]) {
    await mount(element);
    await eventually(() => seen.push(classOf(wordEl("Disabled"))));
    cleanup();
  }
  assert.equal(seen[0], seen[1], "the two panels draw the same word in different colours");
});
