// The page that pressed Update now reads the run's end from update:status. A run
// that failed leaves the server on the old build with `error` null and the
// failure in `lastResult`, and the page read that as finished: it reloaded and
// showed "Update installed successfully", which also hid the failed-update
// notice beneath it. Found driving a failed update in a browser.
//
// Driven through the real hook and onNotification, with pushes on a fake
// EventSource. The reload itself is a timer, held by mock timers and never run.

import { strict as assert } from "node:assert";
import { after, beforeEach, mock, test } from "node:test";

import { installRenderDom, settle, unmountAndTeardown } from "../test-dom.js";
import { FakeEventSource } from "../test-fixtures/fake-event-source.js";

const teardown = installRenderDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;
(globalThis as unknown as { fetch: unknown }).fetch = async () => ({ ok: true, status: 200, json: async () => ({}) });

const { render, cleanup, act } = await import("@testing-library/react");
const React = await import("react");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { useStageLiveWiring } = await import("./live-wiring.js");
const { markUpdatePending, pendingUpdate, takeJustUpdated, __resetForTests } = await import("./update-lifecycle.js");
const { __resetReplayCacheForTests } = await import("../lib/api.js");

const clients: InstanceType<typeof QueryClient>[] = [];
after(() => {
  for (const qc of clients) qc.clear();
  unmountAndTeardown(cleanup, teardown);
});
beforeEach(() => {
  cleanup();
  __resetForTests();
  __resetReplayCacheForTests();
  sessionStorage.clear();
});

function mount() {
  const qc = new QueryClient();
  clients.push(qc);
  function Wired() {
    useStageLiveWiring();
    return null;
  }
  render(React.createElement(QueryClientProvider, { client: qc }, React.createElement(Wired)));
}

const status = (lastResult: { ok: boolean } | null) => ({
  phase: "idle",
  version: "9.0.0",
  error: null,
  lastResult: lastResult && { ...lastResult, finishedAt: "2020-01-02T03:00:00.000Z", log: lastResult.ok ? "" : "[update] npm run build failed" },
});

async function pressedUpdateThenStatus(lastResult: { ok: boolean } | null) {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    mount();
    await settle();
    markUpdatePending();
    await act(async () => FakeEventSource.last?.push("update:status", status(lastResult)));
    await settle();
  } finally {
    mock.timers.reset();
  }
}

test("a run that failed is not taken for a finished update: no reload, no success banner", async () => {
  await pressedUpdateThenStatus({ ok: false });
  assert.equal(takeJustUpdated(), null, "the page reloaded onto the success banner after a failed update");
  assert.equal(pendingUpdate(), null, "the page is still waiting for an update that failed");
});

test("a run that succeeded still reloads onto the success banner", async () => {
  await pressedUpdateThenStatus({ ok: true });
  assert.deepEqual(takeJustUpdated(), { version: "9.0.0" });
});
