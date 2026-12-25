// The OSC panel's number fields save the number the field committed.
//
// Each one used to ignore the number NumberInput hands to onCommit and re-read
// its own state, which React has not updated inside the event that stepped it:
// the save carried the value from before the step.
//
// Nothing below passes a DOM node to assert: every query is coerced first.

import { strict as assert } from "node:assert";
import { after, afterEach, describe, test } from "node:test";

import { fakeNetwork, reply, type FakeRequest } from "@main/services/fixtures/fake-network";
import { eventually, installRenderDom, settle } from "../test-dom.js";
import { appProviders } from "../test-fixtures/app-providers.js";

const teardown = installRenderDom();

const { render, screen, fireEvent, act } = await appProviders();
const React = await import("react");
const { __resetReplayCacheForTests } = await import("../lib/api.js");
const { OscTargetsPanel } = await import("./osc-targets-panel.js");

const TARGET = {
  id: "t1",
  name: "Desk",
  enabled: false,
  config: { host: "192.168.1.50", port: 8000, subscribeAddress: "/xremote", subscribeIntervalSec: 9 },
  connection: "disconnected",
  message: null,
};

/** When set, the server refuses a feedback-port save with this sentence. */
let refusal: string | null = null;
/** When set, answers a feedback-port save for this port: it resolves with the reply to give. */
let held: { port: number; answer: Promise<unknown> } | null = null;
const net = fakeNetwork({
  "GET /api/osc/targets": [TARGET],
  "GET /api/osc/feedback-port": { port: 9000 },
  "POST /api/osc/feedback-port": (req: FakeRequest) => {
    const port = (req.body as { port: number }).port;
    const stalled = held;
    if (stalled !== null && stalled.port === port) return stalled.answer;
    return refusal ? reply(400, { error: refusal }) : { port };
  },
  "PATCH /api/osc/targets/:id": [TARGET],
});

/** Every write the panel sent, as it was sent. */
const writes = () => net.requests.filter((r) => r.method !== "GET" && r.path.startsWith("/api/osc/"));

after(teardown);
afterEach(() => {
  __resetReplayCacheForTests();
  net.requests.length = 0;
  refusal = null;
  held = null;
});

async function mount(): Promise<void> {
  render(React.createElement(OscTargetsPanel));
  await eventually(() => screen.getByLabelText("Port"));
}

/** A press and release on the field's Increase stepper. */
function increase(label: string): void {
  const plus = screen.getByLabelText(label).parentElement?.querySelector('button[aria-label="Increase"]');
  assert.ok(plus, `no Increase stepper beside ${label}`);
  // One act: no render between press and release, which is the state a handler
  // reading its own state sees inside one event.
  act(() => {
    fireEvent.pointerDown(plus, { pointerId: 1, isPrimary: true, button: 0 });
    fireEvent.pointerUp(plus, { pointerId: 1 });
  });
}

describe("a refused feedback port save", () => {
  test("says why, logs it, and puts the saved port back in the field", async () => {
    refusal = "The port could not be opened";
    await mount();
    const field = (await eventually(() => screen.getByLabelText("OSC feedback port"))) as HTMLInputElement;
    await eventually(() => assert.equal(field.value, "9000"));
    fireEvent.focus(field);
    fireEvent.change(field, { target: { value: "9100" } });
    fireEvent.blur(field);
    await eventually(() => assert.ok(screen.getByText(/Failed to set port: The port could not be opened/)));
    assert.deepEqual(writes().map((w) => w.body), [{ port: 9100 }]);
    assert.equal(field.value, "9000", "the field kept a port the server refused");
    assert.ok(net.logs.some((l) => l.tag === "osc" && /The port could not be opened/.test(l.message)), "the refusal never reached /log");
  });
});

describe("two feedback port saves out at once", () => {
  test("a save that fails after a later one landed shows the port that one stored", async () => {
    // Deferred replies, no sleeps: 9100 is out and stalls, 9200 saves and is stored, then 9100 fails.
    let failFirst: (r: unknown) => void = () => {};
    held = { port: 9100, answer: new Promise((r) => (failFirst = r)) };
    await mount();
    const field = (await eventually(() => screen.getByLabelText("OSC feedback port"))) as HTMLInputElement;
    await eventually(() => assert.equal(field.value, "9000"));
    const save = (v: string) => {
      fireEvent.focus(field);
      fireEvent.change(field, { target: { value: v } });
      fireEvent.blur(field);
    };
    save("9100");
    await settle({ turns: 3 });
    save("9200");
    await eventually(() => assert.equal(screen.getAllByText(/OSC feedback port set to 9200/).length > 0, true));
    failFirst(reply(500, { error: "timed out" }));
    await eventually(() => assert.ok(screen.getByText(/Failed to set port: timed out/)));
    await settle({ turns: 3 });
    assert.equal(field.value, "9200", "the field went back to the port from before the later save");
  });
});

describe("an OSC number field stepped once", () => {
  test("saves the stepped feedback port", async () => {
    await mount();
    await eventually(() => assert.equal((screen.getByLabelText("OSC feedback port") as HTMLInputElement).value, "9000"));
    increase("OSC feedback port");
    await settle({ turns: 3 });
    assert.deepEqual(writes().map((w) => w.body), [{ port: 9001 }], "the feedback port saved was not the stepped one");
  });

  test("saves the stepped target port", async () => {
    await mount();
    increase("Port");
    await settle({ turns: 3 });
    assert.deepEqual(writes().map((w) => w.body), [{ patch: { config: { port: 8001 } } }], "the target port saved was not the stepped one");
  });

  test("saves the stepped subscribe interval", async () => {
    await mount();
    increase("Subscribe interval seconds");
    await settle({ turns: 3 });
    assert.deepEqual(writes().map((w) => w.body), [{ patch: { config: { subscribeIntervalSec: 10 } } }], "the interval saved was not the stepped one");
  });
});

// maxLength is the browser's to enforce, which jsdom does not do for typed text;
// what is checked is that each field carries the bound the server refuses past.
describe("an OSC target's text fields", () => {
  test("stop at the length the server takes, so a long one is prevented rather than refused", async () => {
    await mount();
    const max = (label: string) => (screen.getByLabelText(label) as HTMLInputElement).maxLength;
    assert.deepEqual([max("Target name"), max("Host"), max("Subscribe address")], [80, 253, 253]);
  });
});
