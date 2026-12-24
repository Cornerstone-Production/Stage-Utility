// The OSC panel's number fields save the number the field committed.
//
// Each one used to ignore the number NumberInput hands to onCommit and re-read
// its own state, which React has not updated inside the event that stepped it:
// the save carried the value from before the step.
//
// Nothing below passes a DOM node to assert: every query is coerced first.

import { strict as assert } from "node:assert";
import { after, afterEach, describe, test } from "node:test";

import { eventually, installRenderDom, settle, unmountAndTeardown } from "../test-dom.js";
import { ok, reply, stubFetchWithLog } from "../test-fixtures/fetch-log.js";

const teardown = installRenderDom();

const { render, screen, cleanup, fireEvent, act } = await import("@testing-library/react");
const React = await import("react");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { TooltipProvider, Toaster } = await import("./ui/index.js");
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
/** Every write the panel sent, as method, path and parsed body. */
const writes: { method: string; path: string; body: Record<string, unknown> }[] = [];
const stub = stubFetchWithLog((url, init) => {
  const path = new URL(url, "http://x").pathname;
  const method = init?.method ?? "GET";
  if (method === "GET") return path === "/api/osc/feedback-port" ? ok({ port: 9000 }) : ok(path === "/api/osc/targets" ? [TARGET] : []);
  const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
  // The shared event stream reports its subscriptions whenever it settles; that is not the panel's write.
  if (path.startsWith("/api/events/")) return ok({});
  writes.push({ method, path, body });
  const stalled = held;
  if (path === "/api/osc/feedback-port" && stalled !== null && stalled.port === body.port) return stalled.answer;
  if (path === "/api/osc/feedback-port") return refusal ? reply(400, { error: refusal }) : ok({ port: body.port });
  return ok([TARGET]);
});

after(() => {
  stub.restore();
  unmountAndTeardown(cleanup, teardown);
});
afterEach(() => {
  cleanup();
  __resetReplayCacheForTests();
  writes.length = 0;
  refusal = null;
  held = null;
});

async function mount(): Promise<void> {
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: 0, retry: false } } });
  render(React.createElement(QueryClientProvider, { client }, React.createElement(TooltipProvider, null, React.createElement(OscTargetsPanel), React.createElement(Toaster))));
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
    assert.deepEqual(writes.map((w) => w.body), [{ port: 9100 }]);
    assert.equal(field.value, "9000", "the field kept a port the server refused");
    assert.ok(stub.logs.some((l) => l.tag === "osc" && /The port could not be opened/.test(l.message)), "the refusal never reached /log");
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
    assert.deepEqual(writes.map((w) => w.body), [{ port: 9001 }], "the feedback port saved was not the stepped one");
  });

  test("saves the stepped target port", async () => {
    await mount();
    increase("Port");
    await settle({ turns: 3 });
    assert.deepEqual(writes.map((w) => w.body), [{ patch: { config: { port: 8001 } } }], "the target port saved was not the stepped one");
  });

  test("saves the stepped subscribe interval", async () => {
    await mount();
    increase("Subscribe interval seconds");
    await settle({ turns: 3 });
    assert.deepEqual(writes.map((w) => w.body), [{ patch: { config: { subscribeIntervalSec: 10 } } }], "the interval saved was not the stepped one");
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
