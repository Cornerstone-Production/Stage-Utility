// The OSC, RossTalk and wireless target panels, driven as the operator drives them:
// the badge each state draws, add, edit, Test, remove, and what a refusal says.
//
// These pin what the three panels did BEFORE they shared a list shell, a badge and
// a Test hook, so the consolidation is provably a move and not a change. What the
// scaffold deliberately does not carry over lives in
// integration-target-panels-drift.test.tsx.
//
// NOT UNIT-TESTED, because jsdom loads no stylesheet and has no layout: the
// badge's truncation and the rows' wrapping. They were compared in a browser, before
// and after, instead.
//
// NOTHING BELOW PASSES A DOM NODE AS AN ASSERT OPERAND: node:assert inspects its
// operand on failure, and inspecting a live jsdom element does not terminate.

import { strict as assert } from "node:assert";
import { after, afterEach, describe, test } from "node:test";

import { eventually, installRenderDom, settle, unmountAndTeardown } from "../test-dom.js";
import { FakeEventSource } from "../test-fixtures/fake-event-source.js";
import { ok, reply, stubFetchWithLog } from "../test-fixtures/fetch-log.js";

const teardown = installRenderDom();
// A push a test can deliver: the wireless panel listens on wireless:connections-changed.
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { render, screen, cleanup, fireEvent } = await import("@testing-library/react");
const React = (await import("react")).default;
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { TooltipProvider, Toaster } = await import("./ui/index.js");
const { OscTargetsPanel } = await import("./osc-targets-panel.js");
const { RossTalkTargetsPanel } = await import("./rosstalk-targets-panel.js");
const { WirelessConnectionsPanel } = await import("./wireless-connections-panel.js");
const { toggleIntegration } = await import("./integrations-panel.js");
const { onNotification, __sseFallback } = await import("../lib/api.js");

after(() => unmountAndTeardown(cleanup, teardown));
const clients: InstanceType<typeof QueryClient>[] = [];
afterEach(() => {
  cleanup();
  for (const c of clients.splice(0)) c.clear();
});

const text = (el: Element) => (el.textContent ?? "").replace(/\s+/g, " ").trim();
const lastToast = () => {
  const all = [...document.querySelectorAll(".text-footnote")];
  return all.length ? text(all[all.length - 1]) : "NO TOAST";
};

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

describe("the badge on an OSC target", () => {
  test("says Active, Disabled, or the error", async () => {
    const net = stub(
      OSC_READS([
        OSC_TARGET({ id: "a", name: "A", connection: "connected" }),
        OSC_TARGET({ id: "b", name: "B", connection: "disconnected" }),
        OSC_TARGET({ id: "c", name: "C", connection: "error", message: "Host and port required" }),
      ]),
    );
    try {
      await mount(React.createElement(OscTargetsPanel));
      await eventually(() => {
        const body = text(document.body);
        assert.match(body, /Active/);
        assert.match(body, /Disabled/);
        assert.match(body, /Host and port required/);
      });
    } finally {
      net.restore();
    }
  });
});

describe("the badge on a RossTalk target", () => {
  test("says Connected, Disabled, or the error, and never the connected message", async () => {
    const net = stub(
      RT_READS([
        RT_TARGET({ id: "a", name: "A", connection: "connected", message: "Connected to 192.0.2.3:7788" }),
        RT_TARGET({ id: "b", name: "B", connection: "disconnected" }),
        RT_TARGET({ id: "c", name: "C", connection: "error", message: "ECONNREFUSED" }),
      ]),
    );
    try {
      await mount(React.createElement(RossTalkTargetsPanel));
      await eventually(() => {
        const body = text(document.body);
        assert.match(body, /Connected/);
        assert.match(body, /Disabled/);
        assert.match(body, /ECONNREFUSED/);
        assert.doesNotMatch(body, /192\.0\.2\.3:7788/, "the connected message reached the card");
      });
    } finally {
      net.restore();
    }
  });
});

describe("the OSC panel's add, edit, Test and remove", () => {
  test("Add sends the POST and an edited host sends its PATCH", async () => {
    const net = stub(OSC_READS([]));
    try {
      await mount(React.createElement(OscTargetsPanel));
      fireEvent.click(await eventually(() => screen.getByRole("button", { name: /Add target/ })));
      await settle();
      assert.deepEqual(net.calls, ["POST /api/osc/targets"]);
    } finally {
      net.restore();
    }
    const net2 = stub(OSC_READS([OSC_TARGET()]));
    try {
      await mount(React.createElement(OscTargetsPanel));
      const host = await eventually(() => screen.getByRole("textbox", { name: "Host" }) as HTMLInputElement);
      fireEvent.change(host, { target: { value: " 192.0.2.9 " } });
      fireEvent.blur(host);
      await settle();
      assert.deepEqual(net2.calls, ["PATCH /api/osc/targets/t1"]);
    } finally {
      net2.restore();
    }
  });

  test("Test draws the answer beside the button, and says Failed when there are no words", async () => {
    let answer: unknown = { ok: true, message: "Sent a ping" };
    const net = stub(OSC_READS([OSC_TARGET()]), { "/api/osc/targets/t1/test": () => ok(answer) });
    try {
      await mount(React.createElement(OscTargetsPanel));
      fireEvent.click(await eventually(() => screen.getByRole("button", { name: "Test" })));
      await eventually(() => assert.match(text(document.body), /Sent a ping/));
      answer = { ok: false };
      fireEvent.click(screen.getByRole("button", { name: "Test" }));
      await eventually(() => assert.match(text(document.body), /Failed/));
      assert.doesNotMatch(text(document.body), /Sent a ping/, "the last answer stayed up beside the new one");
    } finally {
      net.restore();
    }
  });

  test("a Test the server refuses draws the reason as a failed answer", async () => {
    const net = stub(OSC_READS([OSC_TARGET()]), { "/api/osc/targets/t1/test": () => reply(500, { error: "socket closed" }) });
    try {
      await mount(React.createElement(OscTargetsPanel));
      fireEvent.click(await eventually(() => screen.getByRole("button", { name: "Test" })));
      await eventually(() => assert.match(text(document.body), /socket closed/));
    } finally {
      net.restore();
    }
  });

  test("Remove sends the DELETE at once with no confirm; a refusal toasts and logs", async () => {
    const net = stub(OSC_READS([OSC_TARGET()]), { "DELETE /api/osc/targets/t1": () => reply(500, { error: "Store is read-only" }) });
    try {
      await mount(React.createElement(OscTargetsPanel));
      fireEvent.click(await eventually(() => screen.getByRole("button", { name: "Remove target" })));
      await eventually(() => assert.match(lastToast(), /Failed to remove: Store is read-only/));
      assert.deepEqual(net.calls, ["DELETE /api/osc/targets/t1"]);
      assert.ok(net.logs.some((l) => l.tag === "osc" && /Store is read-only/.test(l.message)), JSON.stringify(net.logs));
    } finally {
      net.restore();
    }
  });
});

describe("the wireless panel's add, Test and remove", () => {
  test("Add, Test, and Remove each send one request, with no confirm", async () => {
    const net = stub(WL_READS([WL_CONN()]), { "/api/wireless/connections/w1/test": () => ok({ ok: true }) });
    try {
      await mount(React.createElement(WirelessConnectionsPanel));
      fireEvent.click(await eventually(() => screen.getByRole("button", { name: "Test" })));
      await eventually(() => assert.match(text(document.body), /OK/));
      fireEvent.click(screen.getByRole("button", { name: /Add connection/ }));
      await settle();
      fireEvent.click(screen.getByRole("button", { name: "Remove connection" }));
      await settle();
      assert.deepEqual(net.calls, ["POST /api/wireless/connections/w1/test", "POST /api/wireless/connections", "DELETE /api/wireless/connections/w1"]);
    } finally {
      net.restore();
    }
  });

  test("a Test that throws draws the reason and logs it under [wireless]", async () => {
    const net = stub(WL_READS([WL_CONN()]), { "/api/wireless/connections/w1/test": () => reply(500, { error: "no route" }) });
    try {
      await mount(React.createElement(WirelessConnectionsPanel));
      fireEvent.click(await eventually(() => screen.getByRole("button", { name: "Test" })));
      await eventually(() => assert.match(text(document.body), /no route/));
      assert.ok(net.logs.some((l) => l.tag === "wireless" && /no route/.test(l.message)), JSON.stringify(net.logs));
    } finally {
      net.restore();
    }
  });

  test("a refused remove toasts, logs, and leaves the row", async () => {
    const net = stub(WL_READS([WL_CONN()]), { "DELETE /api/wireless/connections/w1": () => reply(500, { error: "busy" }) });
    try {
      await mount(React.createElement(WirelessConnectionsPanel));
      fireEvent.click(await eventually(() => screen.getByRole("button", { name: "Remove connection" })));
      await eventually(() => assert.match(lastToast(), /Failed to remove: busy/));
      assert.ok(net.logs.some((l) => l.tag === "wireless" && /busy/.test(l.message)));
      assert.ok(!(screen.getByRole("button", { name: "Remove connection" }) as HTMLButtonElement).disabled, "the button stayed disabled after a refusal");
    } finally {
      net.restore();
    }
  });
});

describe("a save's reply read after a newer push", () => {
  // The server pushes every save's list on the panel's channel and then replies
  // with it. On a fast LAN a device answers before the browser has read that
  // reply, so the push carrying the device's answer lands first, and the reply's
  // older state was set over it: a wireless card sat at Connecting… until the
  // dialog was reopened.
  const panels = [
    {
      what: "the wireless panel",
      panel: WirelessConnectionsPanel,
      nameField: "Connection name",
      reads: WL_READS([WL_CONN({ connection: "connected" })]),
      save: "PATCH /api/wireless/connections/w1",
      channel: "wireless:connections-changed",
      replied: [WL_CONN({ name: "Renamed", connection: "connecting" })],
      pushed: [WL_CONN({ name: "Renamed", connection: "connected" })],
      older: "Connecting",
    },
    {
      what: "the OSC panel",
      panel: OscTargetsPanel,
      nameField: "Target name",
      reads: OSC_READS([OSC_TARGET({ connection: "connected" })]),
      save: "PATCH /api/osc/targets/t1",
      channel: "osc:targets-changed",
      replied: [OSC_TARGET({ name: "Renamed", connection: "connected" })],
      pushed: [OSC_TARGET({ name: "Renamed", connection: "error", message: "feedback port unavailable" })],
      older: "Active",
    },
  ];
  for (const p of panels) {
    test(`in ${p.what} does not paint over it`, async () => {
      let release = () => {};
      const held = new Promise<void>((r) => (release = r));
      const net = stub(p.reads, {
        [p.save]: async () => {
          await held;
          return ok(p.replied);
        },
      });
      try {
        await mount(React.createElement(p.panel));
        const name = await eventually(() => screen.getByRole("textbox", { name: p.nameField }));
        fireEvent.change(name, { target: { value: "Renamed" } });
        fireEvent.blur(name);
        await settle();
        await eventually(() => assert.ok(FakeEventSource.last, "the panel opened no stream"));
        FakeEventSource.last!.push(p.channel, p.pushed);
        await settle();
        release();
        await settle({ turns: 3 });
        assert.deepEqual(net.calls, [p.save]);
        const body = text(document.body);
        assert.ok(!body.includes(p.older), `the reply's older state replaced the push's: ${body}`);
      } finally {
        release();
        net.restore();
      }
    });
  }
});

describe("an integration switched on", () => {
  // The same rule for the integration states, which share their channel with
  // every integration's connection pushes: the toggle's reply is set only if no
  // push arrived while it was out.
  const STATE = (connection: string) => ({ id: "obs", enabled: true, configured: true, connection, message: null, config: {} });
  // A push that arrived while the write was out and then a stream that dropped: the write's
  // own push may have been in what the drop lost, and a reconnect's hello carries only some
  // channels' state, so the reply is the only copy of the change this tab will see.
  for (const [what, pushed, dropped, applied] of [
    ["takes its reply when no push arrived while it was out", false, false, [STATE("connecting")]],
    ["leaves its reply when a push arrived while it was out", true, false, []],
    ["takes its reply when a push arrived and the stream then dropped while it was out", true, true, [STATE("connecting")]],
  ] as const) {
    test(what, async () => {
      const channel = "integrations:state-changed";
      let release = () => {};
      const held = new Promise<void>((r) => (release = r));
      const net = stub({}, {
        "POST /api/integrations/obs/enabled": async () => {
          await held;
          return ok(STATE("connecting"));
        },
      });
      let heard = 0;
      const off = onNotification(channel, () => heard++);
      try {
        // Until the stream is listening, a push reaches nobody.
        await eventually(() => {
          FakeEventSource.last!.push(channel, [STATE("disconnected")]);
          assert.ok(heard > 0, "the stream is not listening yet");
        });
        const got: unknown[] = [];
        const toggled = toggleIntegration("obs", true, { label: "OBS", setBusy: () => {}, onStateChange: (s) => got.push(s) });
        await settle();
        if (pushed) FakeEventSource.last!.push(channel, [STATE("connected")]);
        if (dropped) {
          __sseFallback.noteStream(true);
          __sseFallback.noteStream(false);
        }
        release();
        await toggled;
        assert.deepEqual(net.calls, ["POST /api/integrations/obs/enabled"]);
        assert.deepEqual(got, applied);
      } finally {
        release();
        off();
        // The stream reports the channel it dropped; let that land on the stub.
        await settle();
        net.restore();
      }
    });
  }
});

describe("the RossTalk panel's Test", () => {
  test("toasts the answer: Reachable by default, the server's words when it has them", async () => {
    let answer: unknown = { ok: true };
    const net = stub(RT_READS([RT_TARGET()]), { "/api/rosstalk/targets/r1/test": () => ok(answer) });
    try {
      await mount(React.createElement(RossTalkTargetsPanel));
      fireEvent.click(await eventually(() => screen.getByRole("button", { name: "Test" })));
      await eventually(() => assert.match(lastToast(), /Reachable/));
      answer = { ok: false, message: "No answer from 192.0.2.3" };
      fireEvent.click(screen.getByRole("button", { name: "Test" }));
      await eventually(() => assert.match(lastToast(), /No answer from 192\.0\.2\.3/));
    } finally {
      net.restore();
    }
  });
});

describe("an open OSC card follows a change made in another window", () => {
  // The card seeded host, port and the subscribe fields from the first list it saw and
  // never looked again, so another window's edit never reached it and a blur saved the
  // stale value over that edit. Each field follows its own saved value.
  const moved = { host: "192.0.2.77", port: 9001, subscribeAddress: "/xremote", subscribeIntervalSec: 5 };

  test("each field shows what another window saved", async () => {
    const net = stub(OSC_READS([OSC_TARGET()]));
    try {
      await mount(React.createElement(OscTargetsPanel));
      await eventually(() => screen.getByRole("textbox", { name: "Host" }));
      await eventually(() => assert.ok(FakeEventSource.last, "the panel opened no stream"));
      FakeEventSource.last!.push("osc:targets-changed", [OSC_TARGET({ config: moved })]);
      await settle({ turns: 3 });
      const shown = (name: string) => (screen.getByRole("textbox", { name }) as HTMLInputElement).value;
      assert.deepEqual(
        [shown("Host"), shown("Port"), shown("Subscribe address"), shown("Subscribe interval seconds")],
        ["192.0.2.77", "9001", "/xremote", "5"],
      );
    } finally {
      net.restore();
    }
  });

  test("a field being typed in keeps its draft when another field changes elsewhere", async () => {
    const net = stub(OSC_READS([OSC_TARGET()]));
    try {
      await mount(React.createElement(OscTargetsPanel));
      const host = await eventually(() => screen.getByRole("textbox", { name: "Host" }) as HTMLInputElement);
      await eventually(() => assert.ok(FakeEventSource.last, "the panel opened no stream"));
      fireEvent.change(host, { target: { value: "192.0.2.99" } });
      FakeEventSource.last!.push("osc:targets-changed", [OSC_TARGET({ config: { host: "192.0.2.2", port: 9001 } })]);
      await settle({ turns: 3 });
      assert.equal(host.value, "192.0.2.99", "another field's change put the saved host back");
      assert.equal((screen.getByRole("textbox", { name: "Port" }) as HTMLInputElement).value, "9001");
    } finally {
      net.restore();
    }
  });
});

describe("a field typed in while another save answers", () => {
  // A save refetches the list, and the RossTalk card rebuilt host, port and device
  // from the server's copy whenever the target changed at all: a host typed but not
  // yet left snapped back to the saved one, and leaving it then saved nothing.
  /** A RossTalk list whose port the PATCH moves, as the server's would. */
  function rossTalkNet() {
    let target = RT_TARGET();
    const patches: unknown[] = [];
    const f = stubFetchWithLog((url, init) => {
      const method = init?.method ?? "GET";
      if (method === "PATCH" && url.endsWith("/api/rosstalk/targets/r1")) {
        const body = JSON.parse(String(init?.body)) as { config?: Record<string, unknown> };
        patches.push(body);
        target = RT_TARGET({ config: { ...target.config, ...body.config }, connection: "connected" });
        return ok({});
      }
      if (url.endsWith("/api/rosstalk/targets")) return ok({ targets: [target], simulate: false });
      return ok({});
    });
    return { patches, restore: f.restore };
  }

  test("RossTalk keeps a host typed when the port's save answers, and saves it when left", async () => {
    const net = rossTalkNet();
    try {
      await mount(React.createElement(RossTalkTargetsPanel));
      const host = await eventually(() => screen.getByRole("textbox", { name: "Host" }) as HTMLInputElement);
      fireEvent.change(host, { target: { value: "192.0.2.99" } });
      fireEvent.change(screen.getByRole("textbox", { name: "Port" }), { target: { value: "8443" } });
      await settle({ turns: 3 });
      assert.equal(host.value, "192.0.2.99", "the port's save answering put the saved host back");
      fireEvent.blur(host);
      await settle({ turns: 3 });
      assert.deepEqual(net.patches, [{ config: { port: 8443 } }, { config: { host: "192.0.2.99" } }]);
    } finally {
      net.restore();
    }
  });
});
