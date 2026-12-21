// A captions view whose stage state could not be read says so, rather than
// "Loading…" for ever, and draws once the state arrives.
//
// Not reachable from today's two mounts: StageView and LayoutRenderer both
// draw their own error before rendering this view without a state. The view
// still says what is true when it is drawn alone, and the retry is the store's:
// the next `stage:state-changed` frame (the stream's connect burst carries one)
// replaces the error, as the second half below shows.
//
// How it looks is not asserted (jsdom loads no stylesheet).

import { strict as assert } from "node:assert";
import { after, afterEach, beforeEach, test } from "node:test";

import { eventually, installRenderDom, settle, resetClientCaches } from "../test-dom.js";

const teardown = installRenderDom();

const { FakeEventSource } = await import("../test-fixtures/fake-event-source.js");
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

(globalThis as unknown as { fetch: unknown }).fetch = async (input: unknown) => {
  if (String(input) === "/api/state") throw new Error("no route to host");
  if (String(input).startsWith("/api/prodcom/transcript")) return { ok: true, status: 200, json: async () => [], text: async () => "[]" };
  return { ok: true, status: 200, json: async () => ({}), text: async () => "{}" };
};

const { render, cleanup, act } = await import("@testing-library/react");
const React = (await import("react")).default;
const { TranscriptionView } = await import("./transcription-view.js");
const { __resetForTests } = await import("./use-stage-state.js");

after(async () => {
  cleanup();
  await settle();
  teardown();
});
beforeEach(async () => {
  cleanup();
  await resetClientCaches();
  __resetForTests();
});
afterEach(async () => {
  cleanup();
  await settle();
});

test("a stage state that failed to load is said, not drawn as loading, and the next frame draws the view", async () => {
  let c!: HTMLElement;
  await act(async () => {
    c = render(React.createElement(TranscriptionView)).container;
    await settle();
    await settle();
  });
  await eventually(() => assert.ok((c.textContent ?? "").includes("Could not load stage state"), `got ${JSON.stringify(c.textContent)}`));
  assert.ok(!(c.textContent ?? "").includes("Loading"), "a failed load still reads as loading");
  await act(async () => {
    FakeEventSource.last!.push("stage:state-changed", { captionChannelColors: {}, followProdcomColors: false });
    await settle();
  });
  await eventually(() => assert.ok((c.textContent ?? "").includes("Waiting for transcript"), `got ${JSON.stringify(c.textContent)}`));
});
