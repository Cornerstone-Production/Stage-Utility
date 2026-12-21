// video-relay-ports.test.tsx — the Advanced page's Video relay ports card:
// prefilled from GET /api/video/state, saved through PATCH /api/video/ports,
// and the rule's error shown inline rather than swallowed.

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import { eventually, installRenderDom, settle, unmountAndTeardown } from "../../test-dom.js";
import { DEFAULT_VIDEO_PORTS } from "@main/types/video";

const teardown = installRenderDom();

const { render, cleanup, fireEvent, screen } = await import("@testing-library/react");
const { __resetReplayCacheForTests } = await import("../../lib/api.js");
const { VideoRelayPortsPanel } = await import("./video-relay-ports.js");
const { ConfirmHost } = await import("../../components/ui/confirm-dialog.js");

type VideoPorts = import("@main/types/video").VideoPorts;

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(() => {
  cleanup();
  __resetReplayCacheForTests();
});

const PORTS: VideoPorts = DEFAULT_VIDEO_PORTS;

interface Call {
  method: string;
  url: string;
  body?: unknown;
}

interface StubOpts {
  patchError?: string;
  /** Feeds the relay is carrying, by status.state; the relay is "running" when any is given. */
  running?: { feeds: ("live" | "delayed" | "waiting")[] };
}

function stubFetch(ports: VideoPorts, opts: StubOpts = {}) {
  const calls: Call[] = [];
  const fn = (async (input: string | URL, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const url = String(input);
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    calls.push({ method, url, body });
    if (method === "GET" && url.endsWith("/api/video/state")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          rev: 1,
          relay: opts.running ? { state: "running", version: "1", ports } : { state: "off" },
          kinds: [],
          ports,
          feeds: (opts.running?.feeds ?? []).map((state, i) => ({
            id: `f${i}`,
            name: `Cam ${i}`,
            kind: "push",
            source: { kind: "push", protocol: "rtmp" },
            status: { state },
          })),
        }),
        text: async () => "",
      } as unknown as Response;
    }
    if (method === "PATCH" && url.endsWith("/api/video/ports")) {
      if (opts.patchError) {
        return { ok: false, status: 400, json: async () => ({ error: opts.patchError }), text: async () => "" } as unknown as Response;
      }
      return { ok: true, status: 200, json: async () => ({ ports: body }), text: async () => "" } as unknown as Response;
    }
    return { ok: true, status: 200, json: async () => ({}), text: async () => "" } as unknown as Response;
  }) as typeof fetch;
  return { fn, calls };
}

async function renderPanel(ports: VideoPorts = PORTS, opts: StubOpts = {}) {
  const { fn, calls } = stubFetch(ports, opts);
  const realFetch = globalThis.fetch;
  globalThis.fetch = fn;
  const c = render(
    <>
      <VideoRelayPortsPanel />
      <ConfirmHost />
    </>,
  );
  await settle();
  // The ports are a read behind the first paint; every test starts from them.
  await eventually(() =>
    assert.equal(screen.getByRole("textbox", { name: "RTMP" }).getAttribute("value"), String(ports.rtmp), "the ports never loaded"),
  );
  return { ...c, calls, restore: () => (globalThis.fetch = realFetch) };
}

test("prefills all six ports from the server", async () => {
  const c = await renderPanel();
  try {
    assert.equal(screen.getByRole("textbox", { name: "RTMP" }).getAttribute("value"), "1935");
    assert.equal(screen.getByRole("textbox", { name: "SRT" }).getAttribute("value"), "8890");
    assert.equal(screen.getByRole("textbox", { name: "Video to screens (UDP)" }).getAttribute("value"), "8189");
    assert.equal(screen.getByRole("textbox", { name: "WebRTC signalling" }).getAttribute("value"), "8889");
    assert.equal(screen.getByRole("textbox", { name: "HLS" }).getAttribute("value"), "8888");
    assert.equal(screen.getByRole("textbox", { name: "Relay API" }).getAttribute("value"), "9997");
  } finally {
    c.restore();
  }
});

test("Save PATCHes every field, including the one just edited", async () => {
  const c = await renderPanel();
  try {
    fireEvent.change(screen.getByRole("textbox", { name: "RTMP" }), { target: { value: "21935" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await settle();

    const saved = await eventually(() => {
      const found = c.calls.find((call) => call.method === "PATCH" && call.url.endsWith("/api/video/ports"));
      assert.ok(found, "Save never PATCHed /api/video/ports");
      return found;
    });
    assert.deepEqual(saved.body, { ...PORTS, rtmp: 21935 });
    await eventually(() => assert.ok(screen.getByText("Saved.")));
  } finally {
    c.restore();
  }
});

test("a refused save shows the rule inline, rather than swallowing it", async () => {
  const c = await renderPanel(PORTS, { patchError: "Every port must be different." });
  try {
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await settle();
    await eventually(() => assert.match(screen.getByRole("alert").textContent ?? "", /must be different/));
  } finally {
    c.restore();
  }
});

test("the Loading placeholder does not carry the setting id: only the real form does", async () => {
  const realFetch = globalThis.fetch;
  // A read that never answers: the panel stays on its placeholder.
  globalThis.fetch = (() => new Promise(() => {})) as typeof fetch;
  try {
    const { container } = render(<VideoRelayPortsPanel />);
    await settle();
    assert.match(container.textContent ?? "", /Loading…/);
    assert.equal(container.querySelector("[data-setting-id]"), null, "the placeholder is counted as the ports row");
  } finally {
    globalThis.fetch = realFetch;
  }
});

const patches = (calls: Call[]) => calls.filter((c) => c.method === "PATCH" && c.url.endsWith("/api/video/ports"));

test("Save on a running relay carrying feeds asks first, names the count, and sends nothing until accepted", async () => {
  const c = await renderPanel(PORTS, { running: { feeds: ["live", "delayed", "waiting"] } });
  try {
    fireEvent.change(screen.getByRole("textbox", { name: "RTMP" }), { target: { value: "21935" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    const dialog = await eventually(() => screen.getByRole("alertdialog"));
    assert.match(dialog.textContent ?? "", /2 feeds/, "the dialog does not say how many feeds drop");
    assert.match(dialog.textContent ?? "", /reconnect/);
    assert.equal(patches(c.calls).length, 0, "the ports were sent before the operator answered");
    fireEvent.click(screen.getByRole("button", { name: "Restart relay" }));
    await eventually(() => assert.equal(patches(c.calls).length, 1));
    assert.deepEqual(patches(c.calls)[0].body, { ...PORTS, rtmp: 21935 });
  } finally {
    c.restore();
  }
});

test("declining the restart sends nothing", async () => {
  const c = await renderPanel(PORTS, { running: { feeds: ["live"] } });
  try {
    fireEvent.change(screen.getByRole("textbox", { name: "RTMP" }), { target: { value: "21935" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await eventually(() => screen.getByRole("alertdialog"));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await settle();
    assert.equal(patches(c.calls).length, 0);
    assert.equal(screen.queryByText("Saved."), null);
  } finally {
    c.restore();
  }
});

test("no confirm when no feed is live, or when no port changed", async () => {
  const idle = await renderPanel(PORTS, { running: { feeds: ["waiting"] } });
  try {
    fireEvent.change(screen.getByRole("textbox", { name: "RTMP" }), { target: { value: "21935" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await eventually(() => assert.equal(patches(idle.calls).length, 1));
    assert.equal(screen.queryByRole("alertdialog"), null);
  } finally {
    idle.restore();
  }
  cleanup();
  __resetReplayCacheForTests();
  const same = await renderPanel(PORTS, { running: { feeds: ["live"] } });
  try {
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await eventually(() => assert.equal(patches(same.calls).length, 1));
    assert.equal(screen.queryByRole("alertdialog"), null, "re-saving the same ports restarts nothing, so it must not ask");
  } finally {
    same.restore();
  }
});
