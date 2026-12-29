// What a page reads again when its stream returns from a drop.
//
// Integration states, the Buttons and the History lists are on channels the
// connect-time snapshot leaves out (or carries only the current record of), so a
// change made while the stream was down is announced to nobody. Each is read
// once more on the return: never on the first connect, once for the page however
// many components draw it, and never over something newer that a push brought.

import { strict as assert } from "node:assert";
import { after, afterEach, beforeEach, describe, mock, test } from "node:test";

import type { ServiceTimeline } from "@main/types/history";
import { fakeNetwork } from "@main/services/fixtures/fake-network";
import { timelineRecord } from "@main/services/fixtures/history-records";
import { installRenderDom, resetClientCaches, settle, unmountAndTeardown } from "../test-dom.js";
import { FakeEventSource } from "../test-fixtures/fake-event-source.js";

const teardown = installRenderDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { render, screen, cleanup, act } = await import("@testing-library/react");
const React = await import("react");
const { useHistoryLists } = await import("./use-history-lists.js");
const { useCueLiveStatus } = await import("../main/use-cue-live.js");
const { useIntegrations } = await import("../main/use-integration-states.js");

after(() => unmountAndTeardown(cleanup, teardown));

type Answer = () => unknown;
let answers: { integrations: Answer; cues: Answer; timeline: Answer };
const net = fakeNetwork({
  "GET /api/integrations": () => answers.integrations(),
  "GET /api/cues/manifest?all": () => answers.cues(),
  "GET /api/service-timeline": () => answers.timeline(),
  "GET /api/attendance/history?summary": [],
  "POST /api/log/client": {},
});
const PATHS = { integrations: "GET /api/integrations", cues: "GET /api/cues/manifest?all", timeline: "GET /api/service-timeline" };
let before = { integrations: 0, cues: 0, timeline: 0 };
const count = () => ({
  integrations: net.sent(PATHS.integrations).length,
  cues: net.sent(PATHS.cues).length,
  timeline: net.sent(PATHS.timeline).length,
});
/** The reads sent since `mount` finished. */
const again = () => {
  const now = count();
  return { integrations: now.integrations - before.integrations, cues: now.cues - before.cues, timeline: now.timeline - before.timeline };
};

const obs = (connection: string) => ({ descriptors: [{ id: "obs", label: "OBS" }], states: [{ id: "obs", enabled: true, configured: true, connection }] });
const haze = (state: "on" | "off", version = 1) => ({
  version,
  server: { name: "t", lanUrl: null },
  switches: [{ id: "haze", name: "Haze", room: "", on: "haze_on", off: "haze_off", toggle: false, state, available: true }],
  buttons: [],
});
const tl = (serviceKey: string, planTitle = "Plan"): ServiceTimeline => timelineRecord({ serviceKey, planTitle });

function Probe({ id }: { id: string }) {
  const integrations = useIntegrations();
  const cues = useCueLiveStatus(true).value;
  const { list, failed } = useHistoryLists({ spl: false });
  const line = (label: string, text: string) => React.createElement("output", { "aria-label": `${label} ${id}` }, text);
  return React.createElement(
    "div",
    null,
    line("obs", integrations.known ? (integrations.failed ? "failed" : (integrations.states[0]?.connection ?? "none")) : "unknown"),
    line("haze", cues?.states.get("haze")?.state ?? "none"),
    line("timeline", list?.map((r) => `${r.serviceKey}=${r.planTitle}`).join(",") ?? "none"),
    line("failed", [...failed].join(",") || "none"),
  );
}
const shown = (label: string, id = "a") => screen.getByLabelText(`${label} ${id}`).textContent;

const tick = async (ms: number) => {
  await act(async () => mock.timers.tick(ms));
  await settle();
};
async function mount(ids = ["a"]) {
  render(React.createElement(React.Fragment, null, ...ids.map((id) => React.createElement(Probe, { key: id, id }))));
  await settle();
  await act(async () => FakeEventSource.last!.open());
  await settle();
  before = count();
}
const lose = async () => {
  await act(async () => FakeEventSource.last!.drop());
  await settle();
};
const comeBack = async () => {
  await act(async () => FakeEventSource.last!.open());
  await settle();
};
const push = async (channel: string, payload: unknown) => {
  await act(async () => FakeEventSource.last!.push(channel, payload));
  await settle();
};

beforeEach(async () => {
  await resetClientCaches();
  answers = {
    integrations: () => obs("connected"),
    cues: () => haze("on"),
    timeline: () => [tl("st:1"), tl("st:2")],
  };
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
});
afterEach(() => {
  cleanup();
  FakeEventSource.last?.drop(); // stops the stream's silence clock, a mocked timer
  mock.timers.reset();
});

describe("when the stream returns", () => {
  test("what changed while it was down is drawn, and nothing blinks to unknown on the way", async () => {
    await mount();
    await lose();
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    answers = {
      integrations: () => held.then(() => obs("error")),
      cues: () => haze("off"),
      timeline: () => [tl("st:2", "Renamed")],
    };
    await comeBack();
    await tick(2000);
    assert.equal(shown("obs"), "connected", "the state on screen was dropped while the read was out");
    release();
    await settle();
    assert.equal(shown("obs"), "error");
    assert.equal(shown("haze"), "off");
    assert.equal(shown("timeline"), "st:2=Renamed");
  });

  test("each is read once for the page, however many draw it, and never on the first connect", async () => {
    await mount(["a", "b", "c"]);
    await tick(5000);
    assert.deepEqual(again(), { integrations: 0, cues: 0, timeline: 0 }, "read again on the first connect");
    await lose();
    answers.cues = () => haze("off");
    await comeBack();
    await tick(2000);
    await tick(10_000);
    assert.deepEqual(again(), { integrations: 1, cues: 1, timeline: 1 });
    for (const id of ["a", "b", "c"]) assert.equal(shown("haze", id), "off");
  });

  test("a change that arrives while the read is out wins over its answer", async () => {
    await mount();
    await lose();
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    answers = {
      integrations: () => held.then(() => obs("connected")),
      cues: () => held.then(() => haze("on")),
      timeline: () => held.then(() => [tl("st:1", "Older"), tl("st:2")]),
    };
    await comeBack();
    await tick(2000);
    await push("integrations:state-changed", obs("error").states);
    await push("cues:all", { type: "state", id: "haze", state: "off" }); // what pressing the Button sends back
    await push("service-timeline:history", tl("st:1", "Newer"));
    await push("service-timeline:removed", { serviceKey: "st:2" });
    release();
    await settle();
    assert.equal(shown("obs"), "error");
    assert.equal(shown("haze"), "off");
    assert.equal(shown("timeline"), "st:1=Newer");
  });

  test("a record the connect-time snapshot brought is not undone by a list saved before it", async () => {
    await mount();
    await lose();
    answers.timeline = () => [tl("st:1", "As last saved")];
    await comeBack();
    await push("service-timeline:history", tl("st:1", "Live"));
    await tick(2000);
    assert.equal(shown("timeline"), "st:1=Live");
  });

  test("a second drop before the read goes out waits for the next return, and keeps what that one brings", async () => {
    await mount();
    await lose();
    answers.timeline = () => [tl("st:1", "As last saved")];
    await comeBack();
    await tick(500);
    await lose();
    await tick(2000);
    assert.deepEqual(again(), { integrations: 0, cues: 0, timeline: 0 }, "read while the stream was down");
    await comeBack();
    await push("service-timeline:history", tl("st:1", "Live"));
    await push("service-timeline:history", tl("st:9", "Just started"));
    await tick(2000);
    assert.deepEqual(again(), { integrations: 1, cues: 1, timeline: 1 });
    assert.equal(shown("timeline"), "st:9=Just started,st:1=Live");
  });

  test("a page opened between the return and the read keeps what it was pushed meanwhile", async () => {
    await mount();
    await lose();
    await comeBack();
    answers.timeline = () => new Promise<never>(() => {});
    cleanup();
    render(React.createElement(React.Fragment, null, React.createElement(Probe, { id: "a" }), React.createElement(Probe, { id: "b" })));
    await settle();
    await lose();
    await comeBack();
    render(React.createElement(Probe, { id: "late" }));
    await settle();
    await push("service-timeline:history", tl("st:1", "Live"));
    answers.timeline = () => [tl("st:1", "As last saved")];
    await tick(2000);
    assert.equal(shown("timeline", "late"), "st:1=Live");
  });

  test("a page opened during the outage does not lay the frame kept from before it over the read", async () => {
    await mount();
    await push("service-timeline:history", tl("st:1", "Before"));
    await lose();
    cleanup();
    render(React.createElement(Probe, { id: "a" }));
    await settle();
    answers.timeline = () => [tl("st:1", "Finished during")];
    await comeBack();
    await tick(2000);
    assert.equal(shown("timeline"), "st:1=Finished during");
  });

  test("a push heard before the drop does not undo what changed during it", async (t) => {
    t.mock.method(Math, "random", () => 0.999); // the shortest wait: the first reads are recent enough to be joined
    // The first reads are still out when the stream drops, so the pushes are kept for them.
    const never = () => new Promise<never>(() => {});
    answers = { integrations: never, cues: never, timeline: never };
    await mount();
    await push("cues:all", { type: "state", id: "haze", state: "on" });
    await push("service-timeline:history", tl("st:1", "Before"));
    await lose();
    answers = { integrations: () => obs("error"), cues: () => haze("off"), timeline: () => [tl("st:1", "During")] };
    await comeBack();
    await tick(2000);
    assert.equal(shown("obs"), "error", "joined a read sent before the drop");
    assert.equal(shown("haze"), "off");
    assert.equal(shown("timeline"), "st:1=During");
  });

  test("a read that fails leaves what is on screen, and /log says so", async () => {
    await mount();
    await lose();
    const refuse = () => { throw new TypeError("fetch failed"); };
    answers = { integrations: refuse, cues: refuse, timeline: refuse };
    await comeBack();
    await tick(2000);
    assert.equal(shown("obs"), "connected");
    assert.equal(shown("haze"), "on");
    assert.equal(shown("timeline"), "st:1=Plan,st:2=Plan");
    assert.equal(shown("failed"), "none");
    const said = net.sent("POST /api/log/client").map((r) => (r.body as { tag: string }).tag);
    assert.deepEqual(said.sort(), ["cues", "history", "status-channel"]);
  });
});
