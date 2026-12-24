// feed-transfer-panels.test.tsx — Export and Import on the Video feeds page,
// driven through the real route with a stubbed fetch.
//
// Not covered, and why: jsdom loads no stylesheet and reports every
// offsetHeight as zero, so the panel's placement beside the list, the tag
// colours and the diff line's strike-through are checked in a real browser, not
// here. The download itself is the browser following an <a download>; what is
// asserted is the address it would follow.

import { strict as assert } from "node:assert";
import { after, afterEach, beforeEach, test } from "node:test";

import { eventually, installRenderDom, resetClientCaches, settle, unmountAndTeardown } from "../../test-dom.js";
import { DEFAULT_VIDEO_PORTS } from "@main/types/video";

const teardown = installRenderDom();

const { render, screen, cleanup, fireEvent } = await import("@testing-library/react");
const React = await import("react");
const { VideoFeedsRoute } = await import("./video-feeds-route.js");
const { exportHref, groupLabel } = await import("./feed-transfer-panels.js");
const { serverZoneApartFromBrowser } = await import("../../test-fixtures/zones.js");
const { zonedDateKey } = await import("@main/services/app-timezone");
const { createMemoryHistory, createRootRoute, createRouter, RouterProvider } = await import("@tanstack/react-router");

type VideoState = import("@main/types/video").VideoState;
type VideoFeedView = import("@main/types/video").VideoFeedView;

after(() => unmountAndTeardown(cleanup, teardown));

class StubIntersectionObserver {
  observe(): void {}
  disconnect(): void {}
  unobserve(): void {}
}

const PORTS = DEFAULT_VIDEO_PORTS;

const FEEDS: VideoFeedView[] = [
  {
    id: "box", name: "BOX", kind: "pull", sourceLine: "", hasPassword: true,
    source: { kind: "pull", url: "rtsp://192.0.2.31:554/box", username: "" },
    play: { via: "relay", whep: "/video/box/whep", hls: "/video/box/index.m3u8" }, status: { state: "standby" },
  },
  {
    id: "obs", name: "OBS Lobby", kind: "push", sourceLine: "",
    source: { kind: "push", protocol: "srt" },
    play: { via: "relay", whep: "/video/obs/whep", hls: "/video/obs/index.m3u8" }, status: { state: "waiting" },
  },
  {
    id: "resi", name: "Resi", kind: "embed", sourceLine: "",
    source: { kind: "embed", player: "resi", ref: "https://control.resi.io/x" },
    play: { via: "embed", src: "https://control.resi.io/x" }, status: { state: "embed" },
  },
];

const STATE: VideoState = {
  rev: 1, relay: { state: "off" }, kinds: ["pull", "push", "embed", "external"], ports: PORTS,
  binaryPresent: true, archivePresent: true, feeds: FEEDS, screens: [],
};

const PREVIEW = {
  server: "Prod", createdAt: "2026-10-01T00:00:00.000Z", hasPasswords: true,
  feeds: [
    { id: "box", name: "BOX", kind: "pull", status: "differs", here: "a".repeat(32), filePassword: true, differences: [{ field: "url", here: "rtsp://192.0.2.31:554/box", file: "rtsp://192.0.2.99:554/box" }, { field: "password" }] },
    { id: "gym", name: "GYM", kind: "pull", status: "new", here: "", differences: [] },
    { id: "resi", name: "Resi", kind: "embed", status: "same", here: "b".repeat(32), differences: [] },
    { id: "odd", name: "Odd", kind: "teleport", status: "invalid", here: "", differences: [], error: "This build does not offer teleport." },
  ],
  absent: ["OBS Lobby"],
  ports: { file: { ...PORTS, rtmp: 2935 }, here: PORTS, same: false },
};

const FILE = {
  kind: "stage-utility-video-feeds", version: 1, appVersion: "1", createdAt: "x", source: { server: "Prod" },
  feeds: [
    { id: "box", name: "BOX", source: { kind: "pull", url: "rtsp://192.0.2.99:554/box", username: "" } },
    { id: "gym", name: "GYM", source: { kind: "pull", url: "rtsp://192.0.2.50:554/gym", username: "" } },
    { id: "resi", name: "Resi", source: FEEDS[2]!.source },
    { id: "odd", name: "Odd", source: { kind: "teleport" } },
  ],
  ports: { ...PORTS, rtmp: 2935 },
};

// What the review saw of each local feed, handed back so the server can tell an edit since.
const EXPECT = { box: "a".repeat(32), gym: "", resi: "b".repeat(32), odd: "" };

interface Call { method: string; url: string; body?: unknown }

/** What GET /api/state answers: the app's zone and the server clock's. */
let stageState: { timezone: string | null; hostTimezone: string } | Record<string, never> = {};

function stub(
  report: unknown = { added: ["GYM"], addedIds: ["gym"], replaced: ["BOX"], kept: [], same: ["Resi"], skipped: [{ name: "Odd", reason: "This build does not offer teleport." }], newPushPasswords: ["OBS"], passwordsCleared: ["BOX"], passwordsLeftBehind: [], passwordsWritten: 0, portsApplied: false },
  /** Holds the review's answer until it settles, for a test that needs it in flight. */
  previewGate?: Promise<void>,
  /** What the review answers; the server's own order, whatever the file's is. */
  preview: unknown = PREVIEW,
) {
  const calls: Call[] = [];
  const real = globalThis.fetch;
  const realIo = (globalThis as unknown as { IntersectionObserver?: unknown }).IntersectionObserver;
  const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body, text: async () => "" }) as unknown as Response;
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const url = String(input);
    calls.push({ method, url, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
    if (url.endsWith("/api/video/state")) return ok(STATE);
    if (url.endsWith("/api/state")) return ok(stageState);
    if (url.endsWith("/api/video/probe")) return ok({ feeds: {} });
    if (url.endsWith("/api/integrations")) return ok({ descriptors: [], states: [] });
    if (url.endsWith("/usage")) return ok({ layouts: [] });
    if (/\/push(\?.*)?$/.test(url)) return ok({ protocol: "srt", address: "srt://192.0.2.1:8890", password: "x" });
    if (url.endsWith("/api/video/import/preview")) {
      await previewGate;
      return ok(preview);
    }
    if (url.endsWith("/api/video/import")) return ok(report);
    return ok({});
  }) as typeof fetch;
  (globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = StubIntersectionObserver;
  return {
    calls,
    restore() {
      globalThis.fetch = real;
      (globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = realIo;
    },
  };
}

function mount() {
  const root = createRootRoute({ component: () => React.createElement(VideoFeedsRoute) });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ["/"] }) });
  return render(React.createElement(RouterProvider, { router } as never));
}

/** After mount(): the page is a spinner until its first read lands, and how many
 *  turns that takes depends on the machine, so wait for the page itself. */
async function pageReady(): Promise<void> {
  await settle();
  await settle();
  await eventually(() => assert.ok(screen.getByRole("heading", { name: "Video feeds" }), "the page never left its spinner"));
}

beforeEach(async () => {
  cleanup();
  await resetClientCaches();
  stageState = {};
});
afterEach(() => cleanup());

const link = () => screen.getByRole("link", { name: /Download/ }) as HTMLAnchorElement;

test("the group checkbox label never says \"All 1 feeds\"", () => {
  assert.equal(groupLabel(3, 3), "All 3 feeds");
  assert.equal(groupLabel(2, 3), "2 of 3 feeds");
  assert.equal(groupLabel(0, 3), "0 of 3 feeds");
  assert.equal(groupLabel(1, 1), "1 feed");
});

test("exportHref sends no feeds= for every feed, so a later feed is not left out", () => {
  const all = ["a", "b"];
  assert.equal(exportHref({ allIds: all, chosenIds: all, ports: false, passwords: false }), "/api/video/export");
  assert.equal(exportHref({ allIds: all, chosenIds: ["b"], ports: true, passwords: true }), "/api/video/export?feeds=b&ports=1&passwords=1");
});

test("Export opens in place of the editor, builds its link from the ticks, and reads Choose a feed with none", async () => {
  const g = stub();
  try {
    mount();
    await pageReady();
    fireEvent.click(screen.getByRole("button", { name: /Export/ }));
    await settle();

    assert.equal(screen.getByRole("button", { name: /Export/ }).getAttribute("aria-pressed"), "true");
    assert.equal(screen.queryByLabelText("Feed settings"), null, "the editor is replaced, not shown beside");
    assert.equal(link().getAttribute("href"), "/api/video/export");
    assert.ok(screen.getByText("All 3 feeds"));

    fireEvent.click(screen.getByRole("checkbox", { name: "OBS Lobby" }));
    await settle();
    assert.ok(screen.getByText("2 of 3 feeds"));
    assert.equal(screen.getByRole("checkbox", { name: "All feeds" }).getAttribute("aria-checked"), "mixed");
    assert.equal(link().getAttribute("href"), "/api/video/export?feeds=box,resi");

    fireEvent.click(screen.getByRole("checkbox", { name: "Relay ports" }));
    await settle();
    assert.equal(link().getAttribute("href"), "/api/video/export?feeds=box,resi&ports=1");

    fireEvent.click(screen.getByRole("checkbox", { name: "Passwords" }));
    await settle();
    assert.equal(link().getAttribute("href"), "/api/video/export?feeds=box,resi&ports=1&passwords=1");
    assert.ok(screen.getByText(/in plain text/), "the warning shows with passwords ticked");
    assert.ok(screen.getByText(/log in to the BOX camera/));
    assert.equal(screen.queryByText(/publish to OBS Lobby/), null, "OBS Lobby is unticked, so it is not named");

    fireEvent.click(screen.getByRole("checkbox", { name: "All feeds" }));
    await settle();
    fireEvent.click(screen.getByRole("checkbox", { name: "All feeds" }));
    await settle();
    assert.equal(screen.queryByRole("link", { name: /Download/ }), null);
    const disabled = screen.getByRole("button", { name: "Choose a feed" }) as HTMLButtonElement;
    assert.equal(disabled.disabled, true);
  } finally {
    g.restore();
  }
});

test("Import: pick a file, review it, choose, and the request carries exactly the choices", async () => {
  const g = stub();
  try {
    const { container } = mount();
    await pageReady();
    fireEvent.click(screen.getByRole("button", { name: /Import/ }));
    await settle();

    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File([JSON.stringify(FILE)], "feeds.json", { type: "application/json" })] } });
    await settle();
    await settle();

    const preview = await eventually(() => {
      const found = g.calls.find((c) => c.url.endsWith("/api/video/import/preview"));
      assert.ok(found, "the file was not sent for review");
      return found;
    });
    assert.deepEqual(preview.body, FILE);

    // The review draws once the server has answered the preview.
    await eventually(() => assert.ok(screen.getByText(/feeds\.json · from Prod · 4 feeds · with passwords/)));
    assert.ok(screen.getByText("Differs"));
    assert.ok(screen.getByText("New"));
    assert.ok(screen.getByText("Same as here"));
    assert.ok(screen.getByText("Can't import"));
    assert.ok(screen.getByText("This build does not offer teleport."));
    assert.ok(screen.getByText("password set in the file · importing replaces this server's"), "a file password is never called same or different");
    assert.ok(screen.getByText("rtsp://192.0.2.50:554/gym"), "a new feed shows where it comes from");
    assert.ok(screen.getByText(/OBS Lobby is not in the file/));
    assert.ok(screen.getByRole("button", { name: "Import 2 feeds" }), "new plus replace");

    // The default for a differing feed is the file's; keeping this server's drops it from the count.
    const pick = container.querySelector('select[aria-label="BOX: which to keep"]') as HTMLSelectElement;
    assert.equal(pick.value, "replace");
    fireEvent.change(pick, { target: { value: "keep" } });
    await settle();
    assert.ok(screen.getByRole("button", { name: "Import 1 feed" }));
    fireEvent.change(pick, { target: { value: "replace" } });
    await settle();

    // Ports are off until asked for.
    const ports = screen.getByRole("checkbox", { name: "Use the file's relay ports" });
    assert.equal(ports.getAttribute("aria-checked"), "false");
    fireEvent.click(ports);
    await settle();

    fireEvent.click(screen.getByRole("button", { name: "Import 2 feeds" }));
    await settle();
    await settle();

    const apply = await eventually(() => {
      const found = g.calls.find((c) => c.method === "POST" && c.url.endsWith("/api/video/import"));
      assert.ok(found, "Import never posted");
      return found;
    });
    assert.deepEqual(apply.body, { bundle: FILE, choices: { box: "replace" }, expect: EXPECT, ports: true });

    await eventually(() => assert.ok(screen.getByText("Imported 2 feeds")));
    assert.ok(screen.getByText(/Added GYM/));
    assert.ok(screen.getByText(/Replaced BOX with the file's/));
    assert.ok(screen.getByText(/Resi was already the same/));
    assert.ok(screen.getByText(/Skipped Odd: This build does not offer teleport\./));
    assert.ok(screen.getByText(/OBS has a new publish password on this server: paste the new publish password into each device/));
    assert.ok(screen.getByText(/BOX now pulls from a different address, so the password saved here for the old one was cleared/));
    assert.ok(screen.getByText(/GYM is pulled from a device/));
    assert.ok(screen.getByRole("button", { name: "Import another" }));
  } finally {
    g.restore();
  }
});

test("Import shows each new feed's own address when the review lists the feeds in another order than the file", async () => {
  const g = stub(undefined, undefined, { ...PREVIEW, feeds: [...PREVIEW.feeds].reverse() });
  try {
    const { container } = mount();
    await pageReady();
    fireEvent.click(screen.getByRole("button", { name: /Import/ }));
    await settle();
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File([JSON.stringify(FILE)], "feeds.json", { type: "application/json" })] } });
    await settle();
    await settle();
    await eventually(() => assert.ok(screen.getByText("rtsp://192.0.2.50:554/gym"), "the new feed showed another feed's address"));
  } finally {
    g.restore();
  }
});

test("Import with this server's feed kept and the ports left alone says exactly that", async () => {
  const g = stub();
  try {
    const { container } = mount();
    await pageReady();
    fireEvent.click(screen.getByRole("button", { name: /Import/ }));
    await settle();
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File([JSON.stringify(FILE)], "feeds.json")] } });
    await settle();
    await settle();
    const keep = await eventually(() => container.querySelector('select[aria-label="BOX: which to keep"]') as HTMLSelectElement);
    assert.ok(keep, "the review never offered the choice");
    fireEvent.change(keep, { target: { value: "keep" } });
    await settle();
    fireEvent.click(await eventually(() => screen.getByRole("button", { name: "Import 1 feed" })));
    await settle();
    const apply = await eventually(() => {
      const found = g.calls.find((c) => c.method === "POST" && c.url.endsWith("/api/video/import"));
      assert.ok(found, "Import never posted");
      return found;
    });
    assert.deepEqual(apply.body, { bundle: FILE, choices: { box: "keep" }, expect: EXPECT, ports: false });
  } finally {
    g.restore();
  }
});

test("Import refuses a file of the wrong kind by name, without sending it", async () => {
  const g = stub();
  try {
    const { container } = mount();
    await pageReady();
    fireEvent.click(screen.getByRole("button", { name: /Import/ }));
    await settle();
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File([JSON.stringify({ kind: "stage-utility-view", views: [] })], "view.json")] } });
    await settle();
    await settle();
    await eventually(() => assert.ok(screen.getByText(/That is a "stage-utility-view" file, not a video feeds export\./)));
    assert.equal(g.calls.some((c) => c.url.includes("/import")), false);
  } finally {
    g.restore();
  }
});

test("a second file dropped while the first is being reviewed is ignored, so the review shown is the one in flight", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const g = stub(undefined, gate);
  try {
    mount();
    await pageReady();
    fireEvent.click(screen.getByRole("button", { name: /Import/ }));
    await settle();

    const zone = screen.getByText(/Drop a video feeds file here/);
    const drop = (name: string) =>
      fireEvent.drop(zone, { dataTransfer: { files: [new File([JSON.stringify(FILE)], name, { type: "application/json" })] } });
    drop("first.json");
    await settle();
    drop("second.json");
    await settle();
    release();
    await settle();
    await settle();

    await eventually(() => assert.ok(screen.getByText(/first\.json · from Prod/)));
    assert.equal(g.calls.filter((c) => c.url.endsWith("/api/video/import/preview")).length, 1, "the second drop was sent for review as well");
  } finally {
    release();
    g.restore();
  }
});

test("selecting a feed or Add feed returns to the editor", async () => {
  const g = stub();
  try {
    mount();
    await pageReady();
    fireEvent.click(screen.getByRole("button", { name: /Export/ }));
    await settle();
    assert.ok(screen.getByRole("complementary", { name: "Export video feeds" }));
    fireEvent.click(screen.getByRole("button", { name: /Add feed/ }));
    await settle();
    assert.equal(screen.queryByRole("complementary", { name: "Export video feeds" }), null);
    assert.ok(screen.getByRole("complementary", { name: "Feed settings" }));
  } finally {
    g.restore();
  }
});

// The server names the download by the app's date, which with no zone set is its
// own clock's. The name the panel shows has to be that one, not the browser's.
test("Export names the file by the server's date when no app time zone is set", async () => {
  const host = serverZoneApartFromBrowser(Date.now());
  stageState = { timezone: null, hostTimezone: host };
  const g = stub();
  try {
    mount();
    await pageReady();
    await settle();
    fireEvent.click(screen.getByRole("button", { name: /Export/ }));
    await settle();
    const want = `stage-utility-video-feeds-${zonedDateKey(Date.now(), host)}.json`;
    assert.ok(screen.queryByText(want), `the panel did not show ${want}: ${screen.queryByText(/stage-utility-video-feeds-/)?.textContent ?? "no name at all"}`);
  } finally {
    g.restore();
  }
});

test("a kind in the file that is an Object.prototype member is shown as written", async () => {
  // KIND_WORD[v] ?? v answered with Object's constructor, a function React draws as nothing.
  const preview = {
    ...PREVIEW,
    feeds: [{ ...PREVIEW.feeds[0], differences: [{ field: "kind", here: "pull", file: "constructor" }] }],
  };
  const g = stub(undefined, undefined, preview);
  try {
    const { container } = mount();
    await pageReady();
    fireEvent.click(screen.getByRole("button", { name: /Import/ }));
    await settle();
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File([JSON.stringify(FILE)], "feeds.json", { type: "application/json" })] } });
    await settle();
    await settle();
    await eventually(() => assert.ok(screen.getByText("pulled"), "a real kind lost its word"));
    assert.ok(screen.getByText("constructor"), "the file's own text was not shown");
  } finally {
    g.restore();
  }
});

/** Imports FILE against a stubbed reply carrying `passwordsLeftBehind`, and
 *  returns the report's text once it is drawn. */
async function reportFor(passwordsLeftBehind: string[]): Promise<string> {
  const g = stub({ added: ["GYM"], addedIds: ["gym"], replaced: [], kept: [], same: [], skipped: [], newPushPasswords: [], passwordsCleared: [], passwordsLeftBehind, passwordsWritten: 0, portsApplied: false });
  try {
    const { container } = mount();
    await pageReady();
    fireEvent.click(screen.getByRole("button", { name: /Import/ }));
    await settle();
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File([JSON.stringify(FILE)], "feeds.json")] } });
    await settle();
    await settle();
    fireEvent.click(await eventually(() => screen.getByRole("button", { name: /^Import \d+ feeds?$/ })));
    await settle();
    await eventually(() => assert.ok(screen.getByText(/^Imported /)));
    return (container.textContent ?? "").replace(/\s+/g, " ");
  } finally {
    g.restore();
  }
}

test("an import that cleared a leftover password names each feed that needs its password again", async () => {
  assert.ok(
    (await reportFor(["GYM"])).includes(
      "1 imported feed needs a password entered again: GYM. A password was stored under the same id, and a stored password is never reused for a newly imported feed.",
    ),
  );
  cleanup();
  await resetClientCaches();
  assert.ok((await reportFor(["GYM", "BOX", "Resi"])).includes("3 imported feeds need a password entered again: GYM, BOX and Resi. A password was stored"));
  cleanup();
  await resetClientCaches();
  assert.equal((await reportFor([])).includes("need a password entered again"), false, "the sentence shows with nothing cleared");
});
