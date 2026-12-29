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

import { fakeNetwork } from "@main/services/fixtures/fake-network";
import { installRenderDom, settle } from "../test-dom.js";
import { appProviders } from "../test-fixtures/app-providers.js";
import { FakeEventSource } from "../test-fixtures/fake-event-source.js";

const teardown = installRenderDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;
fakeNetwork({});

const { render, screen, act } = await appProviders();
const { useStageLiveWiring, __resetStaleOfferForTests } = await import("./live-wiring.js");
const { markUpdatePending, pendingUpdate, takeJustUpdated, __resetForTests } = await import("./update-lifecycle.js");
const { __resetReplayCacheForTests } = await import("../lib/api.js");
const { __resetToastsForTests } = await import("../components/ui/toast.js");

after(teardown);
beforeEach(() => {
  __resetForTests();
  __resetReplayCacheForTests();
  __resetToastsForTests();
  __resetStaleOfferForTests();
  sessionStorage.clear();
  delete (window as unknown as { __APP_VERSION__?: string }).__APP_VERSION__;
});

function Wired() {
  useStageLiveWiring();
  return null;
}

const status = (lastResult: { ok: boolean } | null, restartPending: boolean) => ({
  phase: "idle",
  version: "9.0.0",
  error: null,
  restartPending,
  lastResult: lastResult && { ...lastResult, finishedAt: "2020-01-02T03:00:00.000Z", log: lastResult.ok ? "" : "[update] npm run build failed" },
});

async function pressedUpdateThenStatus(lastResult: { ok: boolean } | null, restartPending = false) {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    render(<Wired />);
    await settle();
    markUpdatePending();
    await act(async () => FakeEventSource.last?.push("update:status", status(lastResult, restartPending)));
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

test("a run whose restart is still waiting is not taken for a finished update", async () => {
  await pressedUpdateThenStatus({ ok: true }, true);
  assert.equal(takeJustUpdated(), null, "the page said the old version was the update, installed");
  assert.equal(pendingUpdate(), null);
});

// Settings is never reloaded under an operator (use-stage-state.ts), so a server
// that changed version with no update pending from this page (a run marked stalled
// that finished after all, or an update started elsewhere) left Settings on old
// client code with nothing saying so. It says so, with a Reload the operator presses.
const hello = (version: string) => act(async () => FakeEventSource.last?.push("server:hello", { version }));
const STALE = "This page is from an earlier version of the server. Reload to use the version now running.";

test("a server now on another version than this page offers a Reload, and does not reload by itself", async () => {
  (window as unknown as { __APP_VERSION__?: string }).__APP_VERSION__ = "aaa1111";
  render(<Wired />);
  await settle();
  await hello("bbb2222");
  await settle();
  assert.ok(screen.getByText(STALE), "nothing said this page is older than the server");
  assert.ok(screen.getByRole("button", { name: "Reload" }));
  assert.equal(takeJustUpdated(), null, "it reloaded onto the success banner");
});

test("a server on this page's own version says nothing", async () => {
  (window as unknown as { __APP_VERSION__?: string }).__APP_VERSION__ = "aaa1111";
  render(<Wired />);
  await settle();
  await hello("aaa1111");
  await settle();
  assert.equal(screen.queryByText(STALE), null);
});
