// advanced-update-restart.test.tsx — the Updates card tells the truth about restarting.
//
// Where an update restarts the server itself (Homebrew: brew stops the service and
// swaps the keg), "Install, restart when I say" cannot be kept, so the card does not
// offer it and says what happens instead. Every other install keeps the three modes.
//
// NOTHING BELOW PASSES A DOM NODE AS AN ASSERT OPERAND.

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import type { UpdateStatus } from "@main/types/state";
import { FakeEventSource } from "../../test-fixtures/fake-event-source.js";
import { installRenderDom, settle, unmountAndTeardown } from "../../test-dom.js";
import { ok, stubFetchWithLog } from "../../test-fixtures/fetch-log.js";

const teardown = installRenderDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { render, cleanup } = await import("@testing-library/react");
const React = await import("react");
const { UpdatesPanel } = await import("./advanced-section.js");
const { ConfirmHost, TooltipProvider } = await import("../../components/ui/index.js");
const { __resetReplayCacheForTests: resetReplayCache } = await import("../../lib/api.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(async () => {
  cleanup();
  await settle();
  resetReplayCache();
});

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

const SENTENCE = "An update restarts the server when it installs.";

/** The card as the operator reads it: its text, and the title of every mode button. */
async function card(status: UpdateStatus, mode: "manual" | "auto-install" | "auto-full"): Promise<{ text: string; hints: string[] }> {
  const f = stubFetchWithLog(() => ok({ active: false, reasons: [] }));
  try {
    const { container } = render(
      React.createElement(
        TooltipProvider,
        null,
        React.createElement(UpdatesPanel, {
          updateStatus: status,
          autoUpdate: { mode, dayOfWeek: null, hour: 3 },
          handlers: { handleCheckUpdates: async () => {}, handleApplyUpdate: async () => {}, handleSetAutoUpdate: async () => {} } as unknown as Parameters<typeof UpdatesPanel>[0]["handlers"],
        }),
        React.createElement(ConfirmHost, null),
      ),
    );
    await settle();
    await settle();
    const text = container.textContent ?? "";
    const labels = [...container.querySelectorAll("[role=radio], [role=tab], button")].map((b) => (b.textContent ?? "").trim());
    return { text, hints: labels };
  } finally {
    f.restore();
  }
}

test("Homebrew: the card says an update restarts the server, and offers no restart-when-told mode", async () => {
  const { text, hints } = await card({ ...STATUS, canDeferRestart: false }, "auto-full");
  assert.ok(text.includes(SENTENCE), `the sentence is missing from: ${text}`);
  assert.ok(!hints.includes("Install"), `an Install-and-wait mode is offered: ${hints.join(" | ")}`);
  assert.ok(hints.includes("Install + restart") && hints.includes("Manual"), `the other modes remain: ${hints.join(" | ")}`);
  assert.ok(!text.includes("waits."), "the held-restart paragraph is drawn");
});

test("a checkout or a one-line install: all three modes, no sentence, the held-restart paragraph as before", async () => {
  const offered = await card(STATUS, "manual");
  assert.ok(!offered.text.includes(SENTENCE), "the Homebrew sentence is drawn on an install that can hold the restart");
  for (const label of ["Manual", "Install", "Install + restart"]) assert.ok(offered.hints.includes(label), `${label} missing: ${offered.hints.join(" | ")}`);

  const held = await card(STATUS, "auto-install");
  assert.ok(held.text.includes("Displays keep running the old one until you press Restart"), "the held-restart paragraph is gone");
  assert.ok(!held.text.includes(SENTENCE));
});
