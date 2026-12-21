// The cue lamps against the race between the manifest read and the pushes.
//
// The manifest read carries every switch's state as of when the server answered.
// A `cues:all` push that lands while that read is out is newer than it, so it
// must survive the read's snapshot, on the first read and on every re-read a
// manifest event starts. And of two reads out at once, only the later one may
// land: the earlier one answers with the manifest it replaced.

import { strict as assert } from "node:assert";
import { after, afterEach, beforeEach, test } from "node:test";

import { eventually, installRenderDom, settle, resetClientCaches } from "../test-dom.js";

const teardown = installRenderDom();

const { FakeEventSource } = await import("../test-fixtures/fake-event-source.js");
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

/** Each manifest read, in the order they went out, answered when the test says. */
let reads: ((body: unknown) => void)[] = [];

(globalThis as unknown as { fetch: unknown }).fetch = async (input: unknown) => {
  const url = String(input);
  if (url.startsWith("/api/cues/manifest")) {
    const body = await new Promise<unknown>((resolve) => reads.push(resolve));
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
  }
  return { ok: true, status: 200, json: async () => ({}), text: async () => "{}" };
};

const { render, cleanup, act } = await import("@testing-library/react");
const React = (await import("react")).default;
const { useCueLiveStatus } = await import("./use-cue-live.js");

after(async () => {
  cleanup();
  await settle();
  teardown();
});
beforeEach(async () => {
  cleanup();
  await resetClientCaches();
  reads = [];
});
afterEach(async () => {
  cleanup();
  await settle();
});

function manifest(version: number, hazeState: "on" | "off"): unknown {
  return {
    version,
    server: { name: "t", lanUrl: null },
    switches: [{ id: "haze", name: "Haze", room: "", on: "haze_on", off: "haze_off", toggle: false, state: hazeState, available: true }],
    buttons: [],
  };
}

/** What the hook holds, as text a test can read off the page. */
function Probe() {
  const { value } = useCueLiveStatus(true);
  return React.createElement("p", null, value ? `v${value.manifest.version} haze:${value.states.get("haze")?.state ?? "-"}` : "none");
}

async function mount(): Promise<HTMLElement> {
  let container!: HTMLElement;
  await act(async () => {
    container = render(React.createElement(Probe)).container;
    await settle();
  });
  await eventually(() => assert.equal(reads.length, 1, "the manifest read never went out"));
  return container;
}

async function push(e: unknown): Promise<void> {
  await act(async () => {
    FakeEventSource.last!.push("cues:all", e);
    await settle();
  });
}

async function answer(n: number, body: unknown): Promise<void> {
  await act(async () => {
    reads[n](body);
    await settle();
  });
}

const shows = (c: HTMLElement) => c.textContent ?? "";

test("a push that lands before the first manifest read answers survives it", async () => {
  const c = await mount();
  await push({ type: "state", id: "haze", state: "on" });
  await answer(0, manifest(3, "off"));
  await eventually(() => assert.equal(shows(c), "v3 haze:on", "the read's older snapshot overwrote the push"));
});

test("a push that lands during a re-read survives it", async () => {
  const c = await mount();
  await answer(0, manifest(3, "off"));
  await eventually(() => assert.equal(shows(c), "v3 haze:off"));
  await push({ type: "manifest", version: 4 });
  await eventually(() => assert.equal(reads.length, 2, "a manifest event re-reads"));
  await push({ type: "state", id: "haze", state: "on" });
  await answer(1, manifest(4, "off"));
  await eventually(() => assert.equal(shows(c), "v4 haze:on", "the re-read's older snapshot overwrote the push"));
});

test("of two reads out at once, the earlier one answering last does not land", async () => {
  const c = await mount();
  await push({ type: "manifest", version: 4 });
  await eventually(() => assert.equal(reads.length, 2));
  await answer(1, manifest(4, "on"));
  await eventually(() => assert.equal(shows(c), "v4 haze:on"));
  await answer(0, manifest(3, "off"));
  assert.equal(shows(c), "v4 haze:on", "a superseded read replaced the newer manifest");
});
