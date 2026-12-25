// update-lock-read.test.tsx — the Updates panel, when the update lock cannot be
// read.
//
// The lock starts null, which reads as "not locked", and its read used to
// `.catch(() => {})`: a failed read in the middle of a service drew a plain
// Restart. Restart is the one update action the server does not refuse on its
// own (an update and a track switch answer 409), so the button was the only
// thing standing between a mid-service restart and the operator. An unread lock
// now guards Restart as an active one does and says why; a later read that
// works takes it away.
//
// NOTHING BELOW PASSES A DOM NODE AS AN ASSERT OPERAND.

import { strict as assert } from "node:assert";
import { after, afterEach, test, type TestContext } from "node:test";

import type { UpdateStatus } from "@main/types/state";
import { FakeEventSource } from "../../test-fixtures/fake-event-source.js";
import { installRenderDom, settle } from "../../test-dom.js";
import { appProviders } from "../../test-fixtures/app-providers.js";
import { alerts } from "../../test-fixtures/fetch-log.js";
import { fakeNetwork, type FakeNetwork, type FakeRequest } from "@main/services/fixtures/fake-network";

const teardown = installRenderDom();

(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { render, screen, fireEvent, act } = await appProviders();
const { UpdatesPanel } = await import("./advanced-section.js");
const { __resetReplayCacheForTests: resetReplayCache } = await import("../../lib/api.js");

after(teardown);
// The stream replays each channel's last frame to a late subscriber, so a push
// in one case would be one more lock read in the next.
afterEach(resetReplayCache);

/** An update status with nothing pending, so exactly one Restart is on screen. */
const STATUS = {
  isGitRepo: true,
  canUpdate: true,
  selfRecovers: true,
  branch: "beta",
  tracks: ["beta", "main"],
  version: "9.9.9",
  currentSha: "aaaaaaa",
  currentDate: "2020-01-01T00:00:00.000Z",
  behind: 0,
  behindUserFacing: 0,
  currentTag: "v9.9.9",
  targetTag: "v9.9.9",
  releasesBehind: 0,
  tagBased: true,
  latestSha: "aaaaaaa",
  latestDate: "2020-01-01T00:00:00.000Z",
  changelog: [],
  lastCheckedAt: "2020-01-02T00:00:00.000Z",
  phase: "idle",
  step: null,
  restartPending: false,
  lastResult: null,
  error: null,
} as unknown as UpdateStatus;

/** The update lock read, answered by `lock`: the server's answer, or a throw for a read that fails. */
function stubNetwork(t: TestContext, lock: (req: FakeRequest) => unknown) {
  return fakeNetwork({ "GET /api/update/lock": lock }, t);
}

const UNLOCKED = { active: false, reasons: [] };

async function mount(status: UpdateStatus = STATUS): Promise<void> {
  render(
    <UpdatesPanel
      updateStatus={status}
      autoUpdate={{ mode: "manual", dayOfWeek: null, hour: 3 }}
      handlers={{ handleCheckUpdates: async () => {}, handleApplyUpdate: async () => {}, handleSetAutoUpdate: async () => {} } as unknown as Parameters<
        typeof UpdatesPanel
      >[0]["handlers"]}
    />,
  );
  await settle();
  await settle();
}

const restartLabel = () =>
  screen.queryByRole("button", { name: /Restart anyway/ }) ? "Restart anyway" : screen.queryByRole("button", { name: /^Restart$/ }) ? "Restart" : "none";

test("an unread lock guards Restart, says why, and reaches the log", async (t) => {
  const net = stubNetwork(t, () => {
    throw new TypeError("fetch failed");
  });
  await mount();
  assert.match(alerts(), /Couldn't read the update lock/i);
  assert.equal(restartLabel(), "Restart anyway", "an unread lock is not an unlocked server");
  fireEvent.click(screen.getByRole("button", { name: /Restart anyway/ }));
  await settle();
  assert.equal(!!screen.queryByText(/Couldn't check for a service/), true, "the dialog says it could not tell");
  assert.ok(
    net.logs.some((l) => l.tag === "updater" && /could not read the update lock/.test(l.message)),
    `expected an [updater] line — got ${JSON.stringify(net.logs)}`,
  );
});

test("a later read that works takes the guard away", async (t) => {
  let lockFails = true;
  stubNetwork(t, () => {
    if (lockFails) throw new TypeError("fetch failed");
    return UNLOCKED;
  });
  await mount();
  assert.equal(restartLabel(), "Restart anyway");
  lockFails = false;
  // The panel re-reads the lock whenever a service goes live or idle.
  await act(async () => FakeEventSource.last?.push("pco:live", null));
  await settle();
  await settle();
  assert.equal(restartLabel(), "Restart");
  assert.equal(alerts(), "");
});

test("with an update waiting on a restart, an unread lock guards both restart controls", async (t) => {
  stubNetwork(t, () => {
    throw new TypeError("fetch failed");
  });
  // The deferred update's banner carries the second restart control.
  await mount({ ...STATUS, restartPending: true } as UpdateStatus);
  assert.equal(screen.queryAllByRole("button", { name: /Restart anyway/ }).length, 2, "Restart and Restart now alike");
  assert.equal(!!screen.queryByRole("button", { name: /Restart now/ }), false, "the banner's is not offered plain");
});

test("an older lock read failing after a newer one worked does not bring the guard back", async (t) => {
  // The first read is still out when a service going idle prompts a second,
  // which answers first; then the first fails.
  let failFirst: (e: Error) => void = () => {};
  const net: FakeNetwork = stubNetwork(t, () => {
    if (net.sent("GET /api/update/lock").length === 1) return new Promise((_, reject) => { failFirst = reject; });
    return UNLOCKED;
  });
  await mount();
  await act(async () => FakeEventSource.last?.push("pco:live", null));
  await settle();
  await act(async () => failFirst(new TypeError("fetch failed")));
  await settle();
  assert.equal(net.sent("GET /api/update/lock").length, 2);
  assert.equal(restartLabel(), "Restart", "the newest answer is the lock");
  assert.equal(alerts(), "");
});

test("control: a lock that reads as inactive leaves Restart plain, with no alert", async (t) => {
  const net = stubNetwork(t, () => UNLOCKED);
  await mount();
  assert.equal(restartLabel(), "Restart");
  assert.equal(alerts(), "");
  assert.deepEqual(net.logs, []);
});
