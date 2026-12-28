// The live line under the OBS and REAPER status settings, once the recorder has
// answered: which of its outputs counts as active for each OBS mode, and the words
// for connected-but-idle. (Before it answers, and when it answers "not connected",
// wall-status-unknown.test.tsx has it.)

import { strict as assert } from "node:assert";
import { after, afterEach, describe, test } from "node:test";

import { settle, installRenderDom, unmountAndTeardown } from "../test-dom.js";
import { fakeNetwork } from "@main/services/fixtures/fake-network";
import { NoStream } from "../test-fixtures/no-stream.js";

const teardown = installRenderDom();
(globalThis as { EventSource?: unknown }).EventSource = NoStream;

const { render, cleanup } = await import("@testing-library/react");
const React = await import("react");
const { ObsLiveLabel, ReaperLiveLabel } = await import("./inspector.js");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(() => cleanup());

/** What the recorders answer to the one render in hand. */
let obsStatus: object = {};
let reaperStatus: object = {};
fakeNetwork({
  "GET /api/obs/status": () => obsStatus,
  "GET /api/reaper/status": () => reaperStatus,
});

async function labelFor(el: unknown, obs: object, reaper: object = {}): Promise<string> {
  obsStatus = obs;
  reaperStatus = reaper;
  try {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    const view = render(React.createElement(QueryClientProvider, { client: qc }, el as never));
    for (let i = 0; i < 6; i++) await settle();
    return view.container.textContent ?? "";
  } finally {
    cleanup();
  }
}

const OBS_ON = { connected: true, recording: false, recordPaused: false, streaming: false, virtualCam: false };
const mode = (m: string) => React.createElement(ObsLiveLabel, { mode: m });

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
  const reaper = (r: object) => labelFor(React.createElement(ReaperLiveLabel), {}, r);
  test("recording, idle and not connected", async () => {
    assert.equal(await reaper({ connected: true, recording: true }), "Recording now");
    assert.equal(await reaper({ connected: true, recording: false }), "Connected · idle");
    assert.equal(await reaper({ connected: false, recording: true }), "Not connected");
  });
});
