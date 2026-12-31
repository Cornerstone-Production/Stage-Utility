// The live line under the OBS and REAPER status settings, once the recorder has
// answered: which of its outputs counts as active for each OBS mode, and the words
// for connected-but-idle. (Before it answers, and when it answers "not connected",
// wall-status-unknown.test.tsx has it.)

import { strict as assert } from "node:assert";
import type { ReactNode } from "react";
import { after, describe, test } from "node:test";

import { settle, installRenderDom } from "../test-dom.js";
import { appProviders } from "../test-fixtures/app-providers.js";
import { fakeNetwork } from "@main/services/fixtures/fake-network";
import { FakeEventSource } from "../test-fixtures/fake-event-source.js";

const teardown = installRenderDom();
(globalThis as { EventSource?: unknown }).EventSource = FakeEventSource;

const { render, cleanup, client } = await appProviders();
const { ObsLiveLabel, ReaperLiveLabel } = await import("./inspector.js");

after(teardown);

/** What the recorders answer to the one render in hand. */
let obsStatus: object = {};
let reaperStatus: object = {};
fakeNetwork({
  "GET /api/obs/status": () => obsStatus,
  "GET /api/reaper/status": () => reaperStatus,
});

async function labelFor(el: ReactNode, obs: object, reaper: object = {}): Promise<string> {
  obsStatus = obs;
  reaperStatus = reaper;
  try {
    // Each label is read from an empty cache, as a page opened afresh: the same status is answered differently in turn.
    client().clear();
    const view = render(el);
    for (let i = 0; i < 6; i++) await settle();
    return view.container.textContent ?? "";
  } finally {
    cleanup();
  }
}

const OBS_ON = { connected: true, recording: false, recordPaused: false, streaming: false, virtualCam: false };
const mode = (m: string) => <ObsLiveLabel mode={m} />;

describe("OBS's live line", () => {
  test("each mode watches its own output", async () => {
    assert.equal(await labelFor(mode("recording"), { ...OBS_ON, recording: true }), "Active now");
    assert.equal(await labelFor(mode("streaming"), { ...OBS_ON, streaming: true }), "Active now");
    assert.equal(await labelFor(mode("virtualcam"), { ...OBS_ON, virtualCam: true }), "Active now");
    assert.equal(await labelFor(mode("streaming"), { ...OBS_ON, recording: true, virtualCam: true }), "Connected · idle");
    assert.equal(await labelFor(mode("virtualcam"), { ...OBS_ON, recording: true, streaming: true }), "Connected · idle");
    assert.equal(await labelFor(mode("recording"), { ...OBS_ON, streaming: true, virtualCam: true }), "Connected · idle");
  });

  test("not connected, whatever else it says", async () => {
    assert.equal(await labelFor(mode("recording"), { ...OBS_ON, connected: false, recording: true }), "Not connected");
  });
});

describe("REAPER's live line", () => {
  const reaper = (r: object) => labelFor(<ReaperLiveLabel />, {}, r);
  test("recording, idle and not connected", async () => {
    assert.equal(await reaper({ connected: true, recording: true }), "Recording now");
    assert.equal(await reaper({ connected: true, recording: false }), "Connected · idle");
    assert.equal(await reaper({ connected: false, recording: true }), "Not connected");
  });
});
