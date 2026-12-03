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
import { after, afterEach, describe, test } from "node:test";

import { eventually, installRenderDom, settle, unmountAndTeardown } from "../test-dom.js";
import { ok, reply, stubFetchWithLog } from "../test-fixtures/fetch-log.js";

const teardown = installRenderDom();

const { render, screen, cleanup, fireEvent } = await import("@testing-library/react");
const React = (await import("react")).default;
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { TooltipProvider, Toaster } = await import("./ui/index.js");
const { OscTargetsPanel } = await import("./osc-targets-panel.js");
const { RossTalkTargetsPanel } = await import("./rosstalk-targets-panel.js");
const { WirelessConnectionsPanel } = await import("./wireless-connections-panel.js");

after(() => unmountAndTeardown(cleanup, teardown));
const clients: InstanceType<typeof QueryClient>[] = [];
afterEach(() => {
  cleanup();
  for (const c of clients.splice(0)) c.clear();
});

const text = (el: Element) => (el.textContent ?? "").replace(/\s+/g, " ").trim();

/** A fetch stub that answers reads from `reads` and records every write as "METHOD path". */
function stub(reads: Record<string, unknown>, writes: Record<string, (init?: RequestInit) => unknown> = {}) {
  const calls: string[] = [];
  // A write answers with the whole list, as the server does.
  const list = Object.entries(reads).find(([k, v]) => Array.isArray(v) && /targets|connections/.test(k))?.[1] ?? {};
  const f = stubFetchWithLog((url, init) => {
    const method = init?.method ?? "GET";
    if (method !== "GET") {
      if (url.endsWith("/api/events/subscribe")) return ok({});
      calls.push(`${method} ${url}`);
      const hit = Object.entries(writes).find(([k]) => `${method} ${url}`.endsWith(k));
      if (hit) return hit[1](init);
      return ok(list);
    }
    const hit = Object.entries(reads).find(([suffix]) => url.endsWith(suffix));
    return ok(hit ? hit[1] : {});
  });
  return { calls, logs: f.logs, restore: f.restore };
}

async function mount(element: React.ReactElement): Promise<void> {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  render(
    React.createElement(
      QueryClientProvider,
      { client },
      React.createElement(TooltipProvider, null, element, React.createElement(Toaster)),
    ),
  );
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
    { name: "OSC", mountIt: () => React.createElement(OscTargetsPanel), reads: { ...OSC_READS([]), "/api/osc/targets": new Error("down") }, empty: /No OSC targets/ },
    { name: "RossTalk", mountIt: () => React.createElement(RossTalkTargetsPanel), reads: { ...RT_READS([]), "/api/rosstalk/targets": new Error("down") }, empty: /No targets yet/ },
    { name: "wireless", mountIt: () => React.createElement(WirelessConnectionsPanel), reads: { ...WL_READS([]), "/api/wireless/connections": new Error("down") }, empty: /No wireless connections/ },
  ];
  for (const c of cases) {
    test(`on the ${c.name} panel is an error with Retry, never an empty list, and is logged`, async () => {
      const f = stubFetchWithLog((url) => {
        const hit = Object.entries(c.reads).find(([suffix]) => url.endsWith(suffix));
        if (hit && hit[1] instanceof Error) return reply(500, { error: "down" });
        return ok(hit ? hit[1] : {});
      });
      try {
        await mount(c.mountIt());
        await eventually(() => screen.getByRole("button", { name: "Retry" }));
        assert.match(text(document.body), /Couldn.t load/);
        assert.doesNotMatch(text(document.body), c.empty, "a failed read was drawn as an empty list, inviting an Add");
        assert.ok(f.logs.some((l) => l.tag === c.name.toLowerCase() && /load/.test(l.message)), `no log line for the failed read: ${JSON.stringify(f.logs)}`);
      } finally {
        f.restore();
      }
    });
  }
});

describe("a failed refresh", () => {
  test("leaves the rows on screen, on the OSC panel", async () => {
    let fail = false;
    const f = stubFetchWithLog((url) => {
      if (url.endsWith("/api/osc/targets") && fail) return reply(500, { error: "down" });
      const reads = OSC_READS([OSC_TARGET()]) as Record<string, unknown>;
      const hit = Object.entries(reads).find(([suffix]) => url.endsWith(suffix));
      return ok(hit ? hit[1] : {});
    });
    try {
      await mount(React.createElement(OscTargetsPanel));
      await eventually(() => screen.getByRole("textbox", { name: "Target name" }));
      fail = true;
      for (const c of clients) await c.invalidateQueries({ queryKey: ["osc:listTargets"] });
      await settle();
      await settle();
      assert.ok(screen.getByRole("textbox", { name: "Target name" }), "a failed refresh took the list down");
      assert.equal(screen.queryAllByRole("button", { name: "Retry" }).length, 0);
    } finally {
      f.restore();
    }
  });
});

test("the RossTalk panel does not say \"No targets yet\" while its targets are still loading", async () => {
  let release: (v: unknown) => void = () => {};
  const gate = new Promise((r) => (release = r));
  const f = stubFetchWithLog(async (url) => {
    if (url.endsWith("/api/rosstalk/targets")) {
      await gate;
      return ok({ targets: [RT_TARGET()], simulate: false });
    }
    return ok([]);
  });
  try {
    await mount(React.createElement(RossTalkTargetsPanel));
    assert.doesNotMatch(text(document.body), /No targets yet/, "a read in flight was drawn as an empty list");
    release(null);
    await eventually(() => screen.getByRole("textbox", { name: "Target name" }));
  } finally {
    f.restore();
  }
});

describe("a Test answer", () => {
  for (const c of [
    { name: "OSC", mountIt: () => React.createElement(OscTargetsPanel), reads: OSC_READS([OSC_TARGET()]), test: "/api/osc/targets/t1/test", field: "Host", patch: "PATCH /api/osc/targets/t1" },
    { name: "wireless", mountIt: () => React.createElement(WirelessConnectionsPanel), reads: WL_READS([WL_CONN({ providerId: "p", config: { host: "192.0.2.5" } })]), test: "/api/wireless/connections/w1/test", field: "Host", patch: "PATCH /api/wireless/connections/w1" },
  ]) {
    test(`is drawn as a role=status line on the ${c.name} panel`, async () => {
      const net = stub(c.reads, { [c.test]: () => ok({ ok: true, message: "Reached it" }) });
      try {
        await mount(c.mountIt());
        fireEvent.click(await eventually(() => screen.getByRole("button", { name: "Test" })));
        await eventually(() => assert.equal(screen.getByRole("status").textContent, "Reached it"));
      } finally {
        net.restore();
      }
    });
  }

  test("goes when the operator changes a setting it ran against, on the OSC panel", async () => {
    const net = stub(OSC_READS([OSC_TARGET()]), { "/api/osc/targets/t1/test": () => ok({ ok: true, message: "Reached it" }) });
    try {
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
    } finally {
      net.restore();
    }
  });

  test("that arrives after the operator changed the host is not shown, on the OSC panel", async () => {
    let release: (v: unknown) => void = () => {};
    const gate = new Promise((r) => (release = r));
    const net = stub(OSC_READS([OSC_TARGET()]), { "/api/osc/targets/t1/test": async () => { await gate; return ok({ ok: true, message: "Reached it" }); } });
    try {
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
    } finally {
      net.restore();
    }
  });

  test("goes when the operator changes a setting it ran against, on the wireless panel", async () => {
    const providers = [{ id: "p", kind: "wireless", label: "Receiver", configSchema: [{ key: "host", label: "Host", type: "text", placeholder: "Receiver address" }] }];
    const net = stub({ ...WL_READS([WL_CONN({ providerId: "p", config: { host: "192.0.2.5" } })]), "/api/wireless/providers": providers }, { "/api/wireless/connections/w1/test": () => ok({ ok: true, message: "Reached it" }) });
    try {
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
    } finally {
      net.restore();
    }
  });

  // A provider change also takes the answer down (wireless handleProviderChange). Radix's
  // Select cannot be opened in jsdom, but it keeps a native <select> beside the trigger that
  // reports the same value, so the test changes that one and the real handler runs.
  test("goes when the operator changes the provider it ran against, on the wireless panel", async () => {
    const providers = [
      { id: "p", kind: "wireless", label: "Receiver", configSchema: [{ key: "host", label: "Host", type: "text", placeholder: "Receiver address" }] },
      { id: "q", kind: "wireless", label: "Other", configSchema: [] },
    ];
    const net = stub(
      { ...WL_READS([WL_CONN({ providerId: "p", config: { host: "192.0.2.5" } })]), "/api/wireless/providers": providers },
      { "/api/wireless/connections/w1/test": () => ok({ ok: true, message: "Reached it" }) },
    );
    try {
      await mount(React.createElement(WirelessConnectionsPanel));
      fireEvent.click(await eventually(() => screen.getByRole("button", { name: "Expand" })));
      fireEvent.click(await eventually(() => screen.getByRole("button", { name: "Test" })));
      await eventually(() => assert.match(text(document.body), /Reached it/));
      const native = document.querySelector("select");
      assert.ok(native, "Radix no longer renders its native select: drive the provider change another way");
      fireEvent.change(native, { target: { value: "q" } });
      await eventually(() => assert.ok(net.calls.includes("PATCH /api/wireless/connections/w1"), `no provider write: ${JSON.stringify(net.calls)}`));
      await settle();
      assert.doesNotMatch(text(document.body), /Reached it/, "an answer about the old device stayed on screen");
    } finally {
      net.restore();
    }
  });

  test("that the server refuses is logged under [osc], as the wireless panel's is", async () => {
    const net = stub(OSC_READS([OSC_TARGET()]), { "/api/osc/targets/t1/test": () => reply(500, { error: "socket closed" }) });
    try {
      await mount(React.createElement(OscTargetsPanel));
      fireEvent.click(await eventually(() => screen.getByRole("button", { name: "Test" })));
      await eventually(() => assert.match(text(document.body), /socket closed/));
      assert.ok(net.logs.some((l) => l.tag === "osc" && /socket closed/.test(l.message)), `no [osc] line: ${JSON.stringify(net.logs)}`);
    } finally {
      net.restore();
    }
  });
});

test("a target that is off reads the same on the OSC and RossTalk panels", async () => {
  const seen: string[] = [];
  for (const [element, reads] of [
    [React.createElement(OscTargetsPanel), OSC_READS([OSC_TARGET()])],
    [React.createElement(RossTalkTargetsPanel), RT_READS([RT_TARGET()])],
  ] as const) {
    const net = stub(reads);
    try {
      await mount(element);
      await eventually(() => seen.push(classOf(wordEl("Disabled"))));
    } finally {
      net.restore();
      cleanup();
    }
  }
  assert.equal(seen[0], seen[1], "the two panels draw the same word in different colours");
});
