// The Q-SYS panel pages, through the real route components against a stubbed
// server: /qsys/<slug> (the panel full screen), /qsys/manage (the operator's page)
// and the not-found panel. Which paths hide the chrome is pinned in
// active-page.test.tsx, against the real router.
//
// What is asserted is what the page says and what it sends: the header's
// connection line, the offline card's words, the manage page's sections, and
// that a woken page sends nothing until it has read the Core's state again.
//
// NOT unit-tested here, and checked in a browser instead: how the pages LOOK.
// jsdom loads no stylesheet and lays nothing out, so the kiosk surface's colours,
// the header's height, the card's place over the layout and the panel grid's
// columns all read as nothing here. Those were driven in a real page against a
// fake Core.
//
// The new pages and the Q-SYS store run through the React Compiler, as the built
// app runs them (react-compiler-hook.ts): a read outside a hook's snapshot works
// uncompiled and freezes compiled.
//
// Every name and id is invented.
//
// A DOM node is never handed to assert as a value: on a failure the reporter
// inspects it, walks the whole jsdom graph and the run dies with no message.

import { strict as assert } from "node:assert";
import { after, afterEach, beforeEach, describe, test } from "node:test";

import { compileWithReactCompiler } from "../../test-fixtures/react-compiler-hook.js";
import { installDom, resetClientCaches, unmountAndTeardown } from "../../test-dom.js";
import { FakeEventSource } from "../../test-fixtures/fake-event-source.js";
import { ok, reply, stubFetchWithLog } from "../../test-fixtures/fetch-log.js";

const compiled = compileWithReactCompiler((url) => /\/renderer\/(app|main)\/qsys\/[^/]+\.tsx?$/.test(url) && !/\.test\.tsx?$/.test(url));
const teardown = installDom();
(globalThis as { EventSource?: unknown }).EventSource = FakeEventSource;
(globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = class {
  observe(): void {}
  disconnect(): void {}
  unobserve(): void {}
};
(window as unknown as { matchMedia: unknown }).matchMedia = () => ({
  matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
});
(window.HTMLElement.prototype as { getBoundingClientRect: () => unknown }).getBoundingClientRect = () => ({
  x: 0, y: 0, top: 0, left: 0, right: 200, bottom: 200, width: 200, height: 200,
});

const { render, cleanup, fireEvent, act, screen, within } = await import("@testing-library/react");
const React = (await import("react")).default;
const { createRootRoute, createRoute, createRouter, createMemoryHistory, RouterProvider } = await import("@tanstack/react-router");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { QsysPanelRoute, OFFLINE_BODY, OFFLINE_TITLE, NO_CORE_TITLE } = await import("./qsys-panel-route.js");
const { QsysTimingContext, QSYS_TIMING } = await import("./qsys-timing.js");
const { QsysManageRoute, QsysManagePanelRoute } = await import("./qsys-manage-route.js");
const { __resetForTests: resetStageState, shareStageState } = await import("../../main/use-stage-state.js");
const { __resetReplayCacheForTests, __sseFallback } = await import("../../lib/api.js");
const { __resetQsysPanelsForTests } = await import("../../main/qsys/use-qsys-values.js");
const { slugTakenMessage } = await import("@main/types/qsys");
const { ConfirmHost } = await import("../../components/ui/confirm-dialog.js");
const { OPEN_KEY } = await import("./allowlist-groups.js");
const { ALLOWLIST_GROUP_KEY, BROWSER_GROUP_KEY } = await import("../../editor/qsys-group-chips.js");
// The layout editor opened in place draws tooltips, as the shell provides them.
const { TooltipProvider } = await import("../../components/ui/tooltip-provider.js");

after(() => unmountAndTeardown(cleanup, teardown));

const MIX = "Lobby_Mixer";
const NOW = "2026-01-01T00:00:00.000Z";
const block = (kind: "volunteer" | "staff", slug: string) => ({ kind, slug, siblings: [], returnAfterMin: 5 });
const layoutWith = (...configs: unknown[]) => ({
  version: 1,
  canvas: { width: 1920, height: 1080, background: null },
  objects: configs.map((config, i) => ({ id: `o${i}`, x: 0, y: 0, w: 0.2, h: 0.5, z: 1, config, style: {} })),
});
const MUTE = { type: "qsys-mute", binding: { component: MIX, control: "mute" } };
const METER = { type: "qsys-meter", binding: { component: MIX, control: "meter" }, form: "bar" };

const ZONE = { id: "v-zone", name: "Zone 1", kind: "custom", surface: "console", createdAt: NOW, layout: layoutWith(MUTE, METER), qsys: block("volunteer", "zone-1") };
const BOOTH = { id: "v-booth", name: "Booth", kind: "custom", surface: "console", createdAt: NOW, layout: layoutWith(MUTE), qsys: block("staff", "booth") };

interface Server {
  views: unknown[];
  status: { connected: boolean; state: "connected" | "reconnecting" | "offline"; configured: boolean; designName: string | null; isEmulator: boolean | null };
  ready: boolean;
  values: Record<string, unknown>;
  holdReads: ((release: () => void) => void) | null;
  reads: number;
  writes: Record<string, unknown>[];
  subscribes: string[][];
  bindings: { status: number; body: unknown };
  patches: { url: string; body: Record<string, unknown> }[];
  patchAnswer: { status: number; body: unknown };
  puts: Record<string, unknown>[];
  /** Entries sent to /api/qsys/allowlist/remove. */
  removed: { component: string; control: string }[];
  /** Bodies sent to /api/qsys/allowlist/allow, and a refusal to answer the next with. */
  allows: Record<string, unknown>[];
  allowRefusal: { status: number; body: unknown } | null;
  /** How many more entries the fake's list says it holds. */
  allowRoom: number;
  /** Panel export asks (panel ids), the preview's answer, and the view imports sent (/api/views/import). */
  exportAsks: string[][];
  preview: { status: number; body: unknown };
  viewImports: Record<string, unknown>[];
  importReport: Record<string, unknown>;
  /** Imports sent, and how the next one is answered. */
  imports: Record<string, unknown>[];
  importAnswer: { status: number; body: unknown } | null;
  posts: Record<string, unknown>[];
  allow: { entries: unknown[]; invalid: string | null; rev: string };
  /** While set, a PUT of the allowlist, or an Allow, answers only once it resolves. */
  holdWrite: Promise<void> | null;
  /** What /api/qsys/catalog answers. */
  catalog: typeof CATALOG;
  repairs: unknown[];
  pinSet: boolean;
  pinPuts: unknown[];
  dismissed: { url: string; body: unknown }[];
  /** Reads answered 500. */
  failReads: string[];
  /** The component groups, and the bodies PUT to them. */
  groups: { groups: { name: string; prefix: string }[]; rev: string };
  groupPuts: { groups: unknown[]; rev?: string }[];
  /** When set, the next PUT of the groups is answered with it. */
  groupRefusal: { status: number; body: unknown } | null;
}

let server: Server;
function freshServer(): Server {
  return {
    views: [ZONE, BOOTH],
    status: { connected: true, state: "connected", configured: true, designName: "Main design", isEmulator: true },
    ready: true,
    values: { mute: false, meter: -30 },
    holdReads: null,
    reads: 0,
    writes: [],
    subscribes: [],
    bindings: { status: 200, body: [] },
    patches: [],
    patchAnswer: { status: 200, body: {} },
    puts: [],
    removed: [],
    exportAsks: [],
    preview: { status: 200, body: PREVIEW },
    viewImports: [],
    importReport: IMPORT_REPORT,
    allows: [],
    allowRefusal: null,
    allowRoom: 1000,
    imports: [],
    importAnswer: null,
    posts: [],
    allow: structuredClone(ALLOW),
    catalog: structuredClone(CATALOG),
    holdWrite: null,
    repairs: [],
    pinSet: false,
    pinPuts: [],
    dismissed: [],
    failReads: [],
    groups: { groups: [], rev: "g1" },
    groupPuts: [],
    groupRefusal: null,
  };
}

const ALLOW = {
  rev: "r1",
  entries: [
    { component: MIX, control: "gain", label: "", min: -100, max: 20, confirm: "none" },
    { component: MIX, control: "mute", label: "", min: null, max: null, confirm: "none" },
  ],
  invalid: null as string | null,
};
const CATALOG = {
  designCode: "d1",
  components: [
    {
      name: MIX,
      type: "mixer",
      controls: [
        { Name: "mute", Type: "Boolean" },
        { Name: "meter", Type: "Float", ValueMin: -100, ValueMax: 20 },
        // A measured range (-100..+10) and one with no measured taper (-100..+20).
        { Name: "output.1.gain", Type: "Float", ValueMin: -100, ValueMax: 10 },
        { Name: "output.2.gain", Type: "Float", ValueMin: -100, ValueMax: 20 },
        // Read-only: never a control a panel could write, so never offered for the allowlist.
        { Name: "peak", Type: "Float", Direction: "Read", ValueMin: -100, ValueMax: 20 },
      ],
    },
  ],
};

/** What the server's preview says of a two-panel file: one panel lands at a new address, three components are missing. */
const PREVIEW = {
  panels: [
    { id: "a", name: "Sanctuary mixer", slug: "sanctuary", landsAt: "sanctuary", kind: "staff", objects: 24 },
    { id: "b", name: "Lobby volume", slug: "zone-1", landsAt: "zone-1-2", kind: "volunteer", objects: 17 },
  ],
  objects: 41,
  coreConnected: true,
  missing: [
    { component: "Sanctuary_Mixer", type: "mixer", objects: 14, perPanel: [{ id: "a", objects: 9 }, { id: "b", objects: 5 }], controls: ["gain", "mute"], candidates: ["Main_Mixer", "Stage_Mixer"] },
    { component: "Lobby_Gain", type: "gain", objects: 6, perPanel: [{ id: "b", objects: 6 }], controls: ["gain"], candidates: [] },
  ],
  missingSiblings: [],
};
const IMPORT_REPORT = {
  skipped: [] as string[],
  images: { written: 0, shared: 0, failed: [] as string[] },
  qsysPanels: [
    { id: "n1", name: "Sanctuary mixer", slug: "sanctuary", missingSiblings: [], kind: "volunteer", fileKind: "staff" },
    { id: "n2", name: "Lobby volume", slug: "zone-1-2", renamedFrom: "zone-1", missingSiblings: ["greenroom"], kind: "volunteer", fileKind: "volunteer" },
  ],
  qsysImport: { remaps: [{ from: "Sanctuary_Mixer", to: "Main_Mixer", objects: 14 }], unbound: 6 },
};

const f = stubFetchWithLog((url, init) => {
  if (server.failReads.includes(url) && (init?.method ?? "GET") === "GET") return reply(500, { error: "boom" });
  if (url === "/api/qsys/panels/export") {
    const ids = (JSON.parse(String(init?.body ?? "{}")) as { panelIds: string[] }).panelIds;
    server.exportAsks.push(ids);
    return ok({ kind: "stage-utility-view", version: 1, views: ids.map((id) => ({ id })) });
  }
  if (url === "/api/qsys/panels/import-preview") return reply(server.preview.status, server.preview.body);
  if (url === "/api/views/import") {
    server.viewImports.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
    return ok(server.importReport);
  }
  if (url.includes("/api/state")) return ok({ views: server.views, outputs: [], appName: "Stage Utility" });
  if (url.endsWith("/qsys-inactive/dismiss")) {
    server.dismissed.push({ url, body: JSON.parse(String(init?.body ?? "{}")) as unknown });
    return ok({ views: server.views, outputs: [] });
  }
  if (url.includes("/api/events/subscribe")) {
    server.subscribes.push((JSON.parse(String(init?.body ?? "{}")) as { channels: string[] }).channels);
    return ok({});
  }
  if (url.startsWith("/api/qsys/values")) {
    server.reads++;
    const answer = () => ok({ ready: server.ready, values: Object.entries(server.values).map(([control, value]) => ({ component: MIX, control, value, string: String(value) })) });
    const hold = server.holdReads;
    if (hold) return new Promise((resolve) => hold(() => resolve(answer())));
    return answer();
  }
  if (url === "/api/qsys/status") return ok(server.status);
  if (url === "/api/qsys/groups" && init?.method === "PUT") {
    if (server.groupRefusal) return reply(server.groupRefusal.status, server.groupRefusal.body);
    const body = JSON.parse(String(init.body ?? "{}")) as { groups: { name: string; prefix: string }[]; rev?: string };
    if (body.rev !== undefined && body.rev !== server.groups.rev) return reply(409, { error: "the component groups were changed since this list was read", code: "rev-changed" });
    server.groupPuts.push(body);
    server.groups = { groups: body.groups, rev: `g${server.groupPuts.length + 1}` };
    return ok(server.groups);
  }
  if (url === "/api/qsys/groups") return ok(server.groups);
  if (url === "/api/qsys/allowlist" && init?.method === "PUT") {
    const body = JSON.parse(String(init.body ?? "{}")) as { entries: unknown[]; rev?: string };
    // As the server does: a save naming a revision other than the stored one is refused.
    if (body.rev !== undefined && body.rev !== server.allow.rev) return reply(409, { error: "the allowlist was changed since this list was read", code: "rev-changed" });
    server.puts.push(body);
    server.allow = { entries: body.entries, invalid: null, rev: `r${server.puts.length + 1}` };
    const answer = ok({ entries: body.entries, rev: server.allow.rev });
    return server.holdWrite ? server.holdWrite.then(() => answer) : answer;
  }
  if (url === "/api/qsys/allowlist/allow") {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    server.allows.push(body);
    if (server.allowRefusal) return reply(server.allowRefusal.status, server.allowRefusal.body);
    // What the real route would add on this catalog: the two ranged, writable gains the list lacks.
    const added = [-10, -20].map((_, i) => ({ component: MIX, control: `output.${i + 1}.gain`, label: "", min: -100, max: i === 0 ? 10 : 20, confirm: "none" }));
    if (body.dryRun === true) return ok({ count: added.length, components: 1, room: server.allowRoom });
    const entries = [...(server.allow.entries as unknown[]), ...added];
    server.allow = { entries, invalid: null, rev: `allowed${server.allows.length}` };
    const answer = ok({ entries, rev: server.allow.rev, added });
    return server.holdWrite ? server.holdWrite.then(() => answer) : answer;
  }
  if (url === "/api/qsys/allowlist/remove") {
    const body = JSON.parse(String(init?.body ?? "{}")) as { component: string; control: string };
    server.removed.push(body);
    const entries = (server.allow.entries as { component: string; control: string }[]).filter((e) => !(e.component === body.component && e.control === body.control));
    server.allow = { entries, invalid: null, rev: `removed${server.removed.length}` };
    return ok({ entries, rev: server.allow.rev });
  }
  if (url === "/api/qsys/allowlist/export") return ok({ format: "stage-utility-qsys-allowlist", version: 1, entries: server.allow.entries });
  if (url === "/api/qsys/allowlist/import") {
    const sent = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    // As the server does: an import naming a revision other than the stored one is refused.
    if (sent.rev !== undefined && sent.rev !== server.allow.rev) return reply(409, { error: "the allowlist was changed since this list was read", code: "rev-changed" });
    server.imports.push(sent);
    if (server.importAnswer) return reply(server.importAnswer.status, server.importAnswer.body);
    const entries = (server.imports.at(-1)!.entries ?? []) as unknown[];
    server.allow = { entries, invalid: null, rev: "imported" };
    return ok({ entries, rev: "imported" });
  }
  if (url === "/api/qsys/allowlist") return ok(server.allow);
  if (url === "/api/qsys/pin" && init?.method === "PUT") {
    const { pin } = JSON.parse(String(init.body ?? "{}")) as { pin: unknown };
    server.pinPuts.push(pin);
    server.pinSet = pin !== null;
    return ok({ set: server.pinSet });
  }
  if (url === "/api/qsys/pin") return ok({ set: server.pinSet });
  if (url === "/api/qsys/panel-repairs") return ok(server.repairs);
  // Read by the layout editor opened in place; an empty {} takes the editor down.
  if (url.startsWith("/api/cues/manifest")) return ok({ version: 1, switches: [], buttons: [] });
  if (url.startsWith("/api/layout-groups")) return ok([]);
  if (url === "/api/qsys/catalog") return ok(server.catalog);
  if (url === "/api/qsys/bindings") return reply(server.bindings.status, server.bindings.body);
  if (url === "/api/qsys/write") {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    server.writes.push(body);
    return ok({ ok: true, value: body.value, string: String(body.value), clamped: false });
  }
  if (url === "/api/views" && init?.method === "POST") {
    server.posts.push(JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>);
    return reply(201, { views: server.views, outputs: [] });
  }
  if (url.startsWith("/api/views/") && init?.method === "PATCH") {
    server.patches.push({ url, body: JSON.parse(String(init.body ?? "{}")) as Record<string, unknown> });
    return reply(server.patchAnswer.status, server.patchAnswer.body);
  }
  return ok({});
});
after(async () => {
  await new Promise((r) => setTimeout(r, 300));
  f.restore();
});

beforeEach(() => {
  localStorage.removeItem(OPEN_KEY);
  localStorage.removeItem(ALLOWLIST_GROUP_KEY);
  localStorage.removeItem(BROWSER_GROUP_KEY);
  server = freshServer();
  __resetReplayCacheForTests();
  __resetQsysPanelsForTests();
  __sseFallback.noteStream(true);
});
afterEach(() => {
  cleanup();
  resetStageState();
});

const wait = (ms: number) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });

/** A group's header button on the allowlist, by Code Name. */
const groupButton = (name: string) => document.querySelector(`[data-qsys-allow-group="${name}"] button[aria-expanded]`) as HTMLButtonElement;
/** Open a group as the operator does: its header is the button. */
const openGroup = async (name: string) => {
  if (groupButton(name).getAttribute("aria-expanded") === "true") return;
  act(() => {
    fireEvent.click(groupButton(name));
  });
  await wait(10);
};

let client: InstanceType<typeof QueryClient>;

async function open(path: string) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  // The page's client holds the stage state, as router.tsx wires it.
  shareStageState(client);
  const root = createRootRoute();
  const routes = [
    createRoute({ getParentRoute: () => root, path: "/qsys/manage", component: QsysManageRoute }),
    createRoute({ getParentRoute: () => root, path: "/qsys/manage/$slug", component: QsysManagePanelRoute }),
    createRoute({ getParentRoute: () => root, path: "/qsys/$slug", component: QsysPanelRoute }),
  ];
  const router = createRouter({ routeTree: root.addChildren(routes), history: createMemoryHistory({ initialEntries: [path] }) });
  routerRef = router as unknown as typeof routerRef;
  render(
    React.createElement(
      QsysTimingContext.Provider,
      // The offline card after 50 ms without the Core and 150 ms without the page's stream.
      { value: { ...QSYS_TIMING, coreLostAfterMs: 50, pageLostAfterMs: 150 } },
      React.createElement(QueryClientProvider, { client }, React.createElement(TooltipProvider, null, React.createElement(RouterProvider, { router }))),
    ),
  );
  await wait(60);
}

let routerRef: { state: { location: { pathname: string; search: Record<string, unknown> } } };
const where = () => ({ path: routerRef.state.location.pathname, search: { ...routerRef.state.location.search } });

const line = () => document.querySelector("[data-connection-line]")?.textContent ?? "";
const muteButton = () => document.querySelector('[data-qsys-object="qsys-mute"] button') as HTMLElement;
const muteState = () => (document.querySelector('[data-qsys-object="qsys-mute"]') as HTMLElement).dataset.state;
const pushStatus = (p: Server["status"]) => act(() => FakeEventSource.last!.push("qsys:status", p));

describe("Q-SYS panel pages", () => {
  test("the pages and the panel store run through the React Compiler here", () => {
    assert.deepEqual(compiled(), [
      "allowlist-groups.ts",
      "allowlist-table.tsx",
      "component-groups-section.tsx",
      "fader-scale.ts",
      "meter-tween.ts",
      "qsys-cog-menu.tsx",
      "qsys-manage-route.tsx",
      "qsys-objects.tsx",
      "qsys-panel-import.tsx",
      "qsys-panel-route.tsx",
      "qsys-paths.ts",
      "qsys-timing.ts",
      "use-auto-return.ts",
      "use-dismiss.ts",
      "use-pin-set.ts",
      "use-qsys-status.ts",
      "use-qsys-values.ts",
    ]);
  });

  test("/qsys/<slug> draws the panel: its name, the connection line, and live objects", async () => {
    await open("/qsys/zone-1");
    assert.equal(document.querySelector("h1")?.textContent, "Zone 1");
    assert.equal(line(), "Connected to sound system");
    assert.equal(muteState(), "live");
    assert.equal(document.querySelector("[data-qsys-offline]") !== null, false);
    assert.equal(screen.queryByText(/Edit/) !== null, false, "a panel opened full screen offers no way into the editor");
  });

  test("a volunteer panel's meters come on the volunteer channel, a staff panel's on the staff one", async () => {
    await open("/qsys/zone-1");
    await wait(250);
    const volunteer = server.subscribes.at(-1) ?? [];
    assert.ok(volunteer.includes("qsys:meters:volunteer"), `subscribed: ${JSON.stringify(volunteer)}`);
    assert.ok(!volunteer.includes("qsys:meters:staff"), "the volunteer panel also took the staff rate");
    cleanup();
    await open("/qsys/booth");
    await wait(250);
    assert.ok((server.subscribes.at(-1) ?? []).includes("qsys:meters:staff"));
  });

  test("an unknown slug shows a not-found panel, not a blank page", async () => {
    let releaseState: () => void = () => {};
    const real = globalThis.fetch;
    // Hold the views: until they are known, nothing says "not found".
    globalThis.fetch = ((input: unknown, init?: RequestInit) =>
      String(input).includes("/api/state") ? new Promise((resolve) => (releaseState = () => resolve(real(input as string, init)))) : real(input as string, init)) as typeof fetch;
    try {
      await open("/qsys/no-such-panel");
      assert.equal(document.querySelector("[data-qsys-not-found]") !== null, false, "said not found before the views were read");
      releaseState();
      await wait(60);
      const nf = document.querySelector("[data-qsys-not-found]");
      assert.ok(nf, "a blank page");
      assert.match(nf!.textContent ?? "", /There is no panel here/);
      assert.match(nf!.textContent ?? "", /\/qsys\/no-such-panel/);
      assert.equal(nf!.querySelector("a") !== null, false, "a volunteer's not-found page links into the app");
    } finally {
      globalThis.fetch = real;
    }
  });

  test("when the Core cannot be reached, the offline card says so in the approved words, and the panel takes no input", async () => {
    await open("/qsys/zone-1");
    server.status = { ...server.status, connected: false, state: "reconnecting", designName: null };
    server.ready = false;
    pushStatus(server.status);
    await wait(10);
    assert.equal(document.querySelector("[data-qsys-offline]") !== null, false, "a blip shorter than the delay covered the panel");
    await wait(80);
    const card = document.querySelector("[data-qsys-offline]");
    assert.ok(card, "no offline card");
    assert.match(card!.textContent ?? "", new RegExp(OFFLINE_TITLE));
    assert.ok((card!.textContent ?? "").includes(OFFLINE_BODY));
    assert.equal(OFFLINE_TITLE, "Audio controls are offline");
    assert.equal(OFFLINE_BODY, "This page can't reach the sound system, so nothing here will change anything. Use the Q-SYS panel on the wall, or find a tech.");
    assert.equal(line(), "Sound system offline");
    act(() => {
      fireEvent.click(muteButton());
    });
    await wait(20);
    assert.equal(server.writes.length, 0, "an offline panel wrote");
    // Back: the card goes, and input opens once the panel is read again.
    server.status = { ...server.status, connected: true, state: "connected", designName: "Main design" };
    server.ready = true;
    pushStatus(server.status);
    await wait(60);
    assert.equal(document.querySelector("[data-qsys-offline]") !== null, false);
    assert.equal(line(), "Connected to sound system");
  });

  test("with no Core set up, the panel says so, its objects are disabled, and a volunteer panel has no way to settings", async () => {
    server.status = { connected: false, state: "offline", configured: false, designName: null, isEmulator: null };
    server.ready = false;
    await open("/qsys/zone-1");
    const strip = document.querySelector("[data-qsys-no-core]");
    assert.ok(strip, "no warning");
    assert.match(strip!.textContent ?? "", new RegExp(NO_CORE_TITLE));
    assert.equal(strip!.querySelector("a") !== null, false, "a volunteer panel links to settings");
    assert.equal(muteState(), "offline");
    assert.equal(document.querySelector("[data-qsys-offline]") !== null, false, "no Core is not an outage");
    cleanup();
    __resetQsysPanelsForTests();
    await open("/qsys/booth");
    assert.equal(document.querySelector("[data-qsys-no-core] a")?.getAttribute("href"), "/settings/integrations", "a staff panel has the link");
    cleanup();
    __resetQsysPanelsForTests();
    // A volunteer device whose cog took it to the staff panel: no way to settings.
    await open("/qsys/booth?return=zone-1");
    assert.ok(document.querySelector("[data-qsys-no-core]"));
    assert.equal(document.querySelector("[data-qsys-no-core] a") !== null, false, "a volunteer device reached settings through a staff panel");
    cleanup();
    __resetQsysPanelsForTests();
    // And the other way: a volunteer panel stays without the link, whatever its home.
    await open("/qsys/zone-1?return=booth");
    assert.ok(document.querySelector("[data-qsys-no-core]"));
    assert.equal(document.querySelector("[data-qsys-no-core] a") !== null, false, "a volunteer panel got the settings link from a staff home");
    cleanup();
    __resetQsysPanelsForTests();
    await open("/qsys/manage/zone-1");
    assert.equal(document.querySelector("[data-qsys-no-core] a")?.getAttribute("href"), "/settings/integrations", "the shell has the link");
    assert.ok(screen.getByText("Edit"), "the panel stays editable in the shell");
    // The shell's context bar names the page; the panel's header does not say it twice.
    assert.equal(document.querySelectorAll("[data-qsys-panel] h1").length, 0);
    assert.match(line(), /No Q-SYS Core is set up/);
  });

  test("after the page was hidden, values re-hydrate before input is accepted", async () => {
    await open("/qsys/zone-1");
    assert.equal(muteState(), "live");
    const reads = server.reads;
    // An iPad sleeps; meanwhile a UCI mutes it.
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    act(() => {
      document.dispatchEvent(new window.Event("visibilitychange"));
    });
    server.values.mute = true;
    // It wakes, and its read of the Core's state is slow to come back.
    let release: () => void = () => {};
    server.holdReads = (r) => (release = r);
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    act(() => {
      document.dispatchEvent(new window.Event("visibilitychange"));
    });
    await wait(60);
    assert.ok(server.reads > reads, "the woken page did not read the Core's state");
    assert.equal(muteState(), "offline", "the panel took input before the read landed");
    assert.equal(line(), "Reconnecting to sound system");
    act(() => {
      fireEvent.click(muteButton());
    });
    await wait(20);
    assert.equal(server.writes.length, 0, "a tap before the read landed was sent");
    server.holdReads = null;
    release();
    await wait(60);
    assert.equal(muteState(), "live");
    assert.equal(line(), "Connected to sound system");
    assert.equal(muteButton().getAttribute("aria-pressed"), "true", "it shows the Core's value from the read, the UCI's mute");
    act(() => {
      fireEvent.click(muteButton());
    });
    await wait(20);
    assert.deepEqual(server.writes.map((w) => w.value), [false], "a tap after the read writes once (positive control)");
  });
});

describe("a panel that loses Stage Utility", () => {
  test("after the page's own stream has been down a while, the offline card covers it; back, it reads before input", async () => {
    await open("/qsys/zone-1");
    assert.equal(muteState(), "live");
    act(() => __sseFallback.noteStream(false));
    await wait(60);
    assert.equal(document.querySelector("[data-qsys-offline]") !== null, false, "a short drop covered the panel");
    assert.equal(line(), "Reconnecting to sound system");
    await wait(150);
    const card = document.querySelector("[data-qsys-offline]");
    assert.equal(card !== null, true, "no card while the page could not reach Stage Utility");
    assert.ok((card!.textContent ?? "").includes(OFFLINE_BODY));
    assert.equal(line(), "Sound system offline");
    // Back, but its read is slow: no card, and no input until the read lands.
    let release: () => void = () => {};
    server.holdReads = (r) => (release = r);
    server.values.mute = true;
    act(() => __sseFallback.noteStream(true));
    await wait(60);
    assert.equal(document.querySelector("[data-qsys-offline]") !== null, false, "the card stayed after the stream came back");
    assert.equal(muteState(), "offline", "input opened before the read landed");
    act(() => {
      fireEvent.click(muteButton());
    });
    await wait(20);
    assert.equal(server.writes.length, 0, "a tap before the read was sent");
    server.holdReads = null;
    release();
    await wait(60);
    assert.equal(muteState(), "live");
    assert.equal(muteButton().getAttribute("aria-pressed"), "true", "it shows the Core's value from the read");
  });
});

describe("/qsys/manage", () => {
  test("a restored backup's repaired panel addresses are said; Home is never offered as a panel", async () => {
    server.repairs = [{ viewId: "v-x", name: "Zone 1 copy", from: "zone-1", to: "zone-1-2", why: "shared" }];
    const HOME = { id: "home", name: "Home", kind: "custom", surface: "console", createdAt: NOW, layout: layoutWith(MUTE) };
    server.views = [ZONE, BOOTH, HOME];
    await open("/qsys/manage");
    await wait(60);
    assert.match(document.querySelector("[data-qsys-repairs]")?.textContent ?? "", /"Zone 1 copy" shared \/qsys\/zone-1 with an earlier panel, so it opens at \/qsys\/zone-1-2 now/);
    assert.equal(screen.queryByText("Make it a panel") !== null, false, "Home was offered as a panel");
  });

  test("a save over a list changed elsewhere is refused, shows what changed beside the edits, and Save waits until they are reviewed", async () => {
    await open("/qsys/manage");
    await wait(60);
    await openGroup(MIX);
    act(() => {
      fireEvent.change(screen.getByLabelText(`Max for ${MIX} gain`), { target: { value: "0" } });
      fireEvent.blur(screen.getByLabelText(`Max for ${MIX} gain`));
    });
    // Another operator saves meanwhile: the gain's limits moved and a control was added.
    server.allow = {
      entries: [
        { component: MIX, control: "gain", label: "", min: -50, max: 10, confirm: "none" },
        { component: MIX, control: "mute", label: "", min: null, max: null, confirm: "none" },
        { component: MIX, control: "talk", label: "", min: null, max: null, confirm: "hold" },
      ],
      invalid: null,
      rev: "elsewhere",
    };
    const save = () => screen.getByText("Save the allowlist").closest("button") as HTMLButtonElement;
    act(() => {
      fireEvent.click(save());
    });
    await wait(40);
    assert.equal(server.puts.length, 0, "the save overwrote someone else's list");
    const box = () => document.querySelector("[data-qsys-allowlist-conflict]");
    assert.match(box()?.textContent ?? "", /changed somewhere else/);
    assert.deepEqual(
      [...document.querySelectorAll("[data-qsys-allowlist-changes] li")].map((li) => li.textContent?.replace(/\s+/g, " ").trim()),
      [`${MIX} gain limits, label or hold changed`, `${MIX} talk added`],
    );
    assert.match(document.querySelector("[data-qsys-allowlist-now]")?.textContent ?? "", /talk.*no limits, hold/);
    // The edits stay where they were, beside the new list.
    assert.equal((screen.getByLabelText(`Max for ${MIX} gain`) as HTMLInputElement).value, "0", "the edits were thrown away");
    // A second press sends nothing: Save is off until the operator has looked.
    assert.equal(save().disabled, true, "Save stayed on after a refused save");
    act(() => {
      fireEvent.click(save());
    });
    await wait(40);
    assert.equal(server.puts.length, 0, "a second press saved the stale edits over the new list");
    act(() => {
      fireEvent.click(document.querySelector("[data-qsys-allowlist-reviewed]")!);
    });
    await wait(10);
    assert.equal(save().disabled, false);
    act(() => {
      fireEvent.click(save());
    });
    await wait(40);
    assert.equal(server.puts.length, 1, "the reviewed save did not go");
    assert.equal(server.puts[0].rev, "elsewhere", "the reviewed save did not name the list it was reviewed against");
  });

  test("after a refused save, Discard my edits shows the list as it is now", async () => {
    await open("/qsys/manage");
    await wait(60);
    await openGroup(MIX);
    act(() => {
      fireEvent.change(screen.getByLabelText(`Max for ${MIX} gain`), { target: { value: "0" } });
      fireEvent.blur(screen.getByLabelText(`Max for ${MIX} gain`));
    });
    server.allow = { entries: [{ component: MIX, control: "gain", label: "", min: -50, max: 10, confirm: "none" }], invalid: null, rev: "elsewhere" };
    act(() => {
      fireEvent.click(screen.getByText("Save the allowlist"));
    });
    await wait(40);
    act(() => {
      fireEvent.click(screen.getByText("Discard my edits"));
    });
    await wait(10);
    assert.equal(document.querySelector("[data-qsys-allowlist-conflict]") === null, true);
    assert.equal((screen.getByLabelText(`Min for ${MIX} gain`) as HTMLInputElement).value, "-50");
  });

  test("panel settings kept aside are shown; one on a custom console restores, one on a display says what to do first", async () => {
    const kept = { kind: "volunteer", slug: "lobby" };
    const WALL = { id: "v-wall", name: "Lobby wall", kind: "custom", surface: "display", createdAt: NOW, layout: layoutWith(), qsysInactive: [kept] };
    const SPARE = { id: "v-spare", name: "Spare", kind: "custom", surface: "console", createdAt: NOW, layout: layoutWith(), qsysInactive: [{ kind: "staff", slug: "spare" }] };
    server.views = [ZONE, BOOTH, WALL, SPARE];
    await open("/qsys/manage");
    await wait(60);
    const box = document.querySelector("[data-qsys-kept-aside]")!;
    assert.match(box.textContent ?? "", /Lobby wall.*\/qsys\/lobby.*Make it a custom console first/);
    assert.deepEqual([...box.querySelectorAll("button")].map((b) => (b.textContent ?? "").trim()), ["Dismiss", "Restore as panel", "Dismiss"], "a display was offered a restore");
    act(() => {
      fireEvent.click(screen.getByText("Restore as panel"));
    });
    await wait(40);
    assert.equal(server.patches.at(-1)?.url, "/api/views/v-spare");
    assert.deepEqual(server.patches.at(-1)?.body, { qsys: { kind: "staff", slug: "spare", siblings: [], returnAfterMin: 5 } });
  });

  test("restoring onto a view that is a panel now asks first, saying its settings go aside", async () => {
    render(React.createElement(ConfirmHost));
    const kept = { kind: "staff", slug: "old-zone", siblings: [], returnAfterMin: 5 };
    server.views = [{ ...ZONE, qsysInactive: [kept] }, BOOTH];
    await open("/qsys/manage");
    await wait(60);
    act(() => {
      fireEvent.click(screen.getByText("Restore as panel"));
    });
    await wait(40);
    assert.equal(server.patches.length, 0, "it restored without asking");
    assert.match(document.body.textContent ?? "", /is the panel at \/qsys\/zone-1 now\. Its settings are kept aside/);
    act(() => {
      fireEvent.click(screen.getByText("Restore"));
    });
    await wait(60);
    assert.deepEqual(server.patches.at(-1)?.body, { qsys: kept });
  });

  test("Dismiss forgets kept-aside settings only once confirmed, and sends them whole", async () => {
    render(React.createElement(ConfirmHost));
    const odd = { kind: "guest", slug: "Foyer" };
    server.views = [ZONE, BOOTH, { id: "v-spare", name: "Spare", kind: "custom", surface: "console", createdAt: NOW, layout: layoutWith(), qsysInactive: [odd] }];
    await open("/qsys/manage");
    await wait(60);
    act(() => {
      fireEvent.click(document.querySelector("[data-qsys-dismiss]")!);
    });
    await wait(40);
    assert.deepEqual(server.dismissed, [], "it dismissed without asking");
    act(() => {
      fireEvent.click([...document.querySelectorAll("button")].find((b) => b.textContent === "Dismiss" && !b.hasAttribute("data-qsys-dismiss"))!);
    });
    await wait(60);
    assert.deepEqual(server.dismissed, [{ url: "/api/views/v-spare/qsys-inactive/dismiss", body: { entry: odd } }]);
  });

  test("a read that failed says so: the connection, and the load's repairs", async () => {
    server.failReads = ["/api/qsys/status", "/api/qsys/panel-repairs"];
    await open("/qsys/manage");
    await wait(60);
    assert.equal(document.querySelector("[data-qsys-connection]")?.getAttribute("data-qsys-connection"), "failed");
    assert.match(document.querySelector("[data-qsys-connection]")?.textContent ?? "", /Couldn't read the Q-SYS connection; see \/log/);
    assert.ok(document.querySelector("[data-qsys-repairs-failed]"), "a failed repairs read looked like no repairs");
  });

  test("/qsys/manage/<old address> leads to the renamed panel", async () => {
    server.views = [{ ...ZONE, qsys: { ...block("volunteer", "zone-one"), aliases: ["zone-1"] } }, BOOTH];
    await open("/qsys/manage/zone-1");
    await wait(40);
    assert.equal(where().path, "/qsys/manage/zone-one");
    assert.ok(document.querySelector('[data-qsys-panel="zone-one"]'));
  });

  test("the editor stays open only while the panel may be edited in place, as on a console page", async () => {
    await open("/qsys/manage/zone-1");
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await wait(40);
    assert.equal(document.querySelector("[data-editor-canvas]") !== null, true, "Edit did not open the editor");
    // A state in which the panel is no longer a console (a surface the server would refuse,
    // but a pushed state can carry): the editor closes instead of editing what may not be edited.
    act(() => FakeEventSource.last!.push("stage:state-changed", { views: [{ ...ZONE, surface: "display" }, BOOTH], outputs: [], appName: "Stage Utility" }));
    await wait(40);
    assert.equal(document.querySelector("[data-editor-canvas]") !== null, false, "the editor stayed open on a view that may not be edited in place");
  });

  // Not unit-tested: that the hover Edit pill sits clear of the header's address and kind
  // text. That is layout (jsdom loads no stylesheet and measures every box as 0); it was
  // checked in a browser by comparing the two boxes.
  test("in the shell, a panel's header carries its address and kind", async () => {
    await open("/qsys/manage/zone-1");
    assert.match(document.querySelector("[data-qsys-shell-note]")?.textContent ?? "", /\/qsys\/zone-1.*Volunteer panel/);
  });

  test("/qsys/manage lists panels with kind, binding problems, connection, allowlist, PIN and rates", async () => {
    server.bindings = {
      status: 200,
      body: [
        { panelId: "v-booth", objectId: "o0", address: { component: MIX, control: "gone" }, problem: "missing-control" },
        { panelId: "v-booth", objectId: "o1", address: { component: MIX, control: "free" }, problem: "not-allowed" },
      ],
    };
    await open("/qsys/manage");
    await wait(60);
    const zone = document.querySelector('[data-qsys-panel-card="zone-1"]')!;
    const booth = document.querySelector('[data-qsys-panel-card="booth"]')!;
    assert.match(zone.textContent ?? "", /Zone 1/);
    assert.match(zone.textContent ?? "", /\/qsys\/zone-1/);
    assert.equal(zone.querySelector("[data-kind]")?.textContent, "Volunteer panel");
    assert.equal(zone.querySelector("[data-problems]") !== null, false);
    assert.equal(booth.querySelector("[data-kind]")?.textContent, "Staff panel");
    assert.equal(booth.querySelector("[data-problems]")?.textContent, "2 binding problems");
    assert.equal(zone.querySelector("a")?.getAttribute("href"), "/qsys/manage/zone-1");
    assert.match(document.querySelector("[data-qsys-connection]")?.textContent ?? "", /Connected to Main design \(Emulate\)/);
    assert.match(document.querySelector('[data-qsys-allow-group="Lobby_Mixer"]')?.textContent ?? "", /Lobby_Mixer.*Mixer.*2 controls/);
    assert.ok(screen.getByText("Add all controls Zone 1 uses"), "no add-all for a panel");
    const report = document.querySelector('[data-qsys-bindings="ok"]')!;
    assert.match(report.textContent ?? "", /Booth.*Lobby_Mixer gone.*no such control/);
    assert.ok(document.querySelector("[data-qsys-pin]"), "no staff PIN section");
    assert.equal(document.querySelector("[data-qsys-rates]")?.getAttribute("href"), "/settings/integrations");
  });

  test("/qsys/manage lists the fader ranges with no measured taper, with their controls, and says when there are none", async () => {
    const fader = (control: string) => ({ type: "qsys-fader", binding: { component: MIX, control }, orientation: "vertical", showDb: true, steps: false, stepDb: 1 });
    server.views = [{ ...BOOTH, layout: layoutWith(fader("output.1.gain"), fader("output.2.gain"), MUTE) }];
    await open("/qsys/manage");
    await wait(60);
    const rows = [...document.querySelectorAll("[data-qsys-untapered]")].map((n) => [n.getAttribute("data-qsys-untapered"), n.textContent]);
    assert.equal(rows.length, 1, JSON.stringify(rows));
    assert.equal(rows[0]![0], "mixer -100..20");
    assert.match(rows[0]![1] ?? "", /Lobby_Mixer output\.2\.gain/);
    assert.doesNotMatch(rows[0]![1] ?? "", /output\.1\.gain/, "a fader on a measured range was listed");
    cleanup();
    // The stage state outlives an unmount, as on a page: the second mount reads the new views.
    await resetClientCaches();
    __resetQsysPanelsForTests();
    server.views = [{ ...BOOTH, layout: layoutWith(fader("output.1.gain")) }];
    await open("/qsys/manage");
    await wait(60);
    assert.match(document.querySelector('[data-qsys-tapers="ok"]')?.textContent ?? "", /Every fader has a measured taper/);
  });

  test("a panel's sibling that no panel has is listed, once and by name, and is not an error", async () => {
    server.views = [
      { ...ZONE, qsys: { ...block("volunteer", "zone-1"), siblings: ["booth", "gone-1", "gone-2"] } },
      BOOTH,
    ];
    await open("/qsys/manage");
    await wait(60);
    const gaps = document.querySelector("[data-qsys-missing-siblings]");
    assert.ok(gaps, "a sibling that does not exist is not reported");
    assert.match(gaps!.textContent ?? "", /Zone 1: gone-1, gone-2/);
    assert.equal((gaps!.textContent ?? "").includes("booth"), false, "a sibling that exists was reported missing");
    cleanup();
    await resetClientCaches();
    __resetQsysPanelsForTests();
    server.views = [ZONE, BOOTH];
    await open("/qsys/manage");
    await wait(60);
    assert.equal(document.querySelector("[data-qsys-missing-siblings]"), null, "nothing is missing and something is said");
  });

  test("the binding report says when the check could not run, and when there is no Core to check against", async () => {
    // Both are 503 from the server (main/services/routes/qsys-routes.test.ts); the code tells them apart.
    server.bindings = { status: 503, body: { error: "the binding check could not run: the saved views or the allowlist could not be read; see /log", code: "check-failed" } };
    await open("/qsys/manage");
    await wait(60);
    const failed = document.querySelector('[data-qsys-bindings="failed"]')?.textContent ?? "";
    assert.match(failed, /^The binding check could not run: the saved views or the allowlist could not be read/, "a check that could not run read as no Core, or said so twice");
    cleanup();
    server.bindings = { status: 503, body: { error: "the Q-SYS Core is not connected", code: "not-connected" } };
    await open("/qsys/manage");
    await wait(60);
    assert.match(document.querySelector('[data-qsys-bindings="offline"]')?.textContent ?? "", /Connect a Core/);
  });

  test("slugs are unique: saving a duplicate is refused with a message", async () => {
    // The server's refusal, word for word (main/services/routes/qsys-panel-block-route.test.ts proves it refuses).
    const message = slugTakenMessage("zone-1", { name: "Zone 1" });
    server.patchAnswer = { status: 400, body: { error: message } };
    await open("/qsys/manage");
    await wait(60);
    act(() => {
      fireEvent.click(screen.getByLabelText("Settings for Booth"));
    });
    await wait(20);
    const address = screen.getByLabelText("Address") as HTMLInputElement;
    act(() => {
      fireEvent.change(address, { target: { value: "zone-1" } });
    });
    act(() => {
      fireEvent.click(screen.getByText("Save"));
    });
    await wait(40);
    assert.deepEqual(server.patches.at(-1)?.body, { qsys: { kind: "staff", slug: "zone-1", siblings: [], returnAfterMin: 5 } });
    assert.equal(document.querySelector("[data-qsys-refused]")?.textContent, message, "the refusal was not shown");
    assert.ok(screen.getByLabelText("Address"), "the dialog closed on a refused save");
  });

  test("the allowlist: a limit edited and saved, a row removed at once; an empty box touched marks nothing edited", async () => {
    // A numeric control with no limits yet, beside the gain and the (non-numeric) mute.
    render(React.createElement(ConfirmHost));
    (server.allow.entries as unknown[]).push({ component: MIX, control: "output.2.gain", label: "", min: null, max: null, confirm: "none" });
    await open("/qsys/manage");
    await wait(60);
    await openGroup(MIX);
    const rows = () => [...document.querySelectorAll("[data-qsys-allow-row]")] as HTMLElement[];
    const boxes = (row: HTMLElement) => [...row.querySelectorAll("input")] as HTMLInputElement[];
    // The empty Min of a control with no limits yet, focused and left: NumberInput reports nothing for a
    // click in and out, so the list is not marked edited and Add-all stays enabled.
    const emptyMin = boxes(rows()[2])[0];
    act(() => {
      fireEvent.focus(emptyMin);
      fireEvent.blur(emptyMin);
    });
    await wait(10);
    assert.equal(screen.queryByText("Save the allowlist") !== null, false, "touching an empty box marked the list edited");
    assert.equal((screen.getByText("Add all controls Zone 1 uses") as HTMLButtonElement).disabled, false);
    // Tighten the gain's max and save.
    const gainMax = boxes(rows()[0])[1];
    act(() => {
      fireEvent.change(gainMax, { target: { value: "0" } });
      fireEvent.blur(gainMax);
    });
    await wait(10);
    assert.equal((screen.getByText("Add all controls Zone 1 uses") as HTMLButtonElement).disabled, true, "add-all over unsaved edits");
    act(() => {
      fireEvent.click(screen.getByText("Save the allowlist"));
    });
    await wait(40);
    assert.deepEqual((server.puts.at(-1)!.entries as { max: unknown }[]).map((e) => e.max), [0, null, null]);
    assert.equal(screen.queryByText("Save the allowlist") !== null, false, "still edited after a save");
    // Remove the mute: its own action, once confirmed, with no Save to find.
    act(() => {
      fireEvent.click(screen.getByLabelText(`Remove ${MIX} mute`));
    });
    await wait(10);
    assert.deepEqual(server.removed, [], "the entry went before it was confirmed");
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    });
    await wait(40);
    assert.deepEqual(server.removed, [{ component: MIX, control: "mute" }]);
    assert.equal(server.puts.length, 1, "removing went through a whole-list save");
    assert.equal(rows().length, 2);
    assert.equal(screen.queryByText("Save the allowlist") !== null, false, "a removal left an unsaved edit");
    // Over unsaved limits a saved row cannot be removed (the page would reload under the edits); a row only the edits hold can.
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Add a control" }));
    });
    await wait(40);
    act(() => {
      fireEvent.click(document.querySelector(`[data-qsys-component="${MIX}"]`)!);
    });
    await wait(10);
    act(() => {
      fireEvent.click(document.querySelector('[data-qsys-control="output.1.gain"]')!);
    });
    await wait(10);
    assert.equal(rows().length, 3);
    assert.equal((screen.getByLabelText(`Remove ${MIX} gain`) as HTMLButtonElement).disabled, true, "a saved row was removable over unsaved edits");
    act(() => {
      fireEvent.click(screen.getByLabelText(`Remove ${MIX} output.1.gain`));
    });
    await wait(10);
    assert.equal(rows().length, 2, "a row only the edits held could not be dropped");
    assert.equal(server.removed.length, 1, "dropping an unsaved row asked the server");
  });

  test("Add a control picks from the Core's writable controls, lands as an unsaved row at the Core's range, and saves", async () => {
    await open("/qsys/manage");
    await wait(60);
    const opener = () => screen.getByRole("button", { name: "Add a control" }) as HTMLButtonElement;
    assert.equal(opener().disabled, false);
    act(() => {
      fireEvent.click(opener());
    });
    await wait(40);
    act(() => {
      fireEvent.click(document.querySelector(`[data-qsys-component="${MIX}"]`)!);
    });
    await wait(10);
    const offered = [...document.querySelectorAll("[data-qsys-browser] [data-qsys-control]")].map((b) => (b as HTMLElement).dataset.qsysControl);
    // gain and mute are on the list already; peak is read-only. output.1.gain is bound by no panel.
    assert.deepEqual(offered, ["meter", "output.1.gain", "output.2.gain"]);
    act(() => {
      fireEvent.click(document.querySelector('[data-qsys-control="output.1.gain"]')!);
    });
    await wait(10);
    assert.equal(server.puts.length, 0, "adding saved straight away");
    assert.ok(screen.getByText("Save the allowlist"), "the add is an unsaved edit");
    act(() => {
      fireEvent.click(screen.getByText("Save the allowlist"));
    });
    await wait(40);
    assert.deepEqual(server.puts.at(-1)!.entries, [
      { component: MIX, control: "gain", label: "", min: -100, max: 20, confirm: "none" },
      { component: MIX, control: "mute", label: "", min: null, max: null, confirm: "none" },
      { component: MIX, control: "output.1.gain", label: `${MIX} output.1.gain`, min: -100, max: 10, confirm: "none" },
    ]);
    // Now on the list, it is not offered again.
    act(() => {
      fireEvent.click(opener());
    });
    await wait(40);
    act(() => {
      fireEvent.click(document.querySelector(`[data-qsys-component="${MIX}"]`)!);
    });
    await wait(10);
    assert.equal(document.querySelector('[data-qsys-browser] [data-qsys-control="output.1.gain"]'), null);
  });

  test("Allow all writable on a component, and Allow every writable control behind a confirmation that counts, add at once; a refusal leaves the list as it was", async () => {
    render(React.createElement(ConfirmHost));
    await open("/qsys/manage");
    await wait(60);
    await openGroup(MIX);
    const rowsNow = () => document.querySelectorAll("[data-qsys-allow-row]").length;
    assert.equal(rowsNow(), 2);
    // A refusal says why and leaves the list as it is.
    server.allowRefusal = { status: 409, body: { error: "the allowlist was changed since this list was read", code: "rev-changed" } };
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Add a control" }));
    });
    await wait(40);
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: `Allow all writable controls of ${MIX}` }));
    });
    await wait(40);
    assert.equal(rowsNow(), 2, "a refused allow changed the list");
    assert.match(document.querySelector('[role="alert"]')?.textContent ?? "", /changed since this list was read\. The list is shown as it is now/, "a stale revision did not say the list was read again");
    server.allowRefusal = null;
    server.allows.length = 0;
    // (b) from the component's row in Add a control.
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Add a control" }));
    });
    await wait(40);
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: `Allow all writable controls of ${MIX}` }));
    });
    await wait(40);
    assert.deepEqual(server.allows, [{ scope: "component", component: MIX, rev: "r1" }], "the component allow did not name the component and the revision it read");
    assert.equal(rowsNow(), 4);
    assert.equal(server.puts.length, 0, "an allow went through a whole-list save");
    assert.match(document.body.textContent ?? "", /Allowed 2 writable controls of Lobby_Mixer/);
    // (c) over the room the list has: said before asking, nothing sent but the preview.
    server.allowRoom = 1;
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Allow every writable control" }));
    });
    await wait(40);
    assert.match(document.body.textContent ?? "", /room for 1 more, so nothing was allowed/);
    assert.equal(document.querySelector('[role="alertdialog"], [role="dialog"]'), null, "a confirmation promised what would be refused");
    assert.deepEqual(server.allows.slice(1), [{ scope: "all", dryRun: true }], "more than the preview was sent");
    server.allowRoom = 1000;
    // (c) names how many controls and components, and that the list then protects nothing; Cancel adds nothing.
    server.allows.length = 0;
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Allow every writable control" }));
    });
    await wait(40);
    assert.deepEqual(server.allows, [{ scope: "all", dryRun: true }], "the count was not asked of the server");
    const dialog = document.querySelector('[role="alertdialog"], [role="dialog"]')?.textContent ?? "";
    assert.match(dialog, /adds 2 controls on 1 component/);
    assert.match(dialog, /protects nothing/);
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    });
    await wait(40);
    assert.equal(server.allows.length, 1, "cancelling still allowed");
    assert.equal(rowsNow(), 4);
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Allow every writable control" }));
    });
    await wait(40);
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Allow 2" }));
    });
    await wait(40);
    assert.deepEqual(server.allows.at(-1), { scope: "all", rev: "allowed1" });
  });

  test("Export on a card downloads that panel as <address>-panel.json; Select panels exports several in one file", async () => {
    const names: string[] = [];
    const anchor = Object.getPrototypeOf(document.createElement("a")) as { click: () => void };
    const click = anchor.click;
    anchor.click = function (this: HTMLAnchorElement) {
      names.push(this.download);
    };
    const urlApi = URL as unknown as { createObjectURL?: (b: Blob) => string; revokeObjectURL?: (u: string) => void };
    const before = { c: urlApi.createObjectURL, r: urlApi.revokeObjectURL };
    urlApi.createObjectURL = () => "#blob";
    urlApi.revokeObjectURL = () => {};
    try {
      await open("/qsys/manage");
      await wait(60);
      act(() => {
        fireEvent.click(screen.getByRole("button", { name: "Export Zone 1" }));
      });
      await wait(40);
      assert.deepEqual(server.exportAsks, [["v-zone"]]);
      assert.deepEqual(names, ["zone-1-panel.json"]);
      // The mode: cards become checkboxes, nothing exports until one is picked.
      act(() => {
        fireEvent.click(screen.getByRole("button", { name: "Select panels" }));
      });
      assert.match(document.querySelector("[data-qsys-export-bar]")?.textContent ?? "", /Pick the panels to export/);
      const go = () => within(document.querySelector("[data-qsys-export-bar]") as HTMLElement).getByRole("button", { name: /^Export/ }) as HTMLButtonElement;
      assert.equal(go().disabled, true, "export was on with nothing picked");
      assert.equal(screen.queryByRole("button", { name: "Export Zone 1" }), null, "a card's own Export stayed in select mode");
      act(() => {
        fireEvent.click(screen.getByRole("checkbox", { name: "Select Zone 1" }));
        fireEvent.click(screen.getByRole("checkbox", { name: "Select Booth" }));
      });
      assert.equal(go().textContent, "Export 2 panels");
      act(() => {
        fireEvent.click(go());
      });
      await wait(40);
      assert.deepEqual(server.exportAsks.at(-1)?.sort(), ["v-booth", "v-zone"]);
      assert.equal(names.at(-1), "stage-utility-panels.json");
      assert.equal(document.querySelector("[data-qsys-export-bar]"), null, "select mode stayed on after an export");
    } finally {
      anchor.click = click;
      urlApi.createObjectURL = before.c;
      urlApi.revokeObjectURL = before.r;
    }
  });

  const chooseFile = async (text = "{}") => {
    const input = screen.getByLabelText("Panel file to import") as HTMLInputElement;
    act(() => {
      fireEvent.change(input, { target: { files: [new File([text], "sanctuary-panels.json", { type: "application/json" })] } });
    });
    await wait(60);
  };
  const next = async () => {
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Next" }));
    });
    await wait(20);
  };
  const openImport = async () => {
    await open("/qsys/manage");
    await wait(60);
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Import panels" }));
    });
    await wait(20);
  };
  const dialogText = () => document.querySelector("[data-qsys-import]")?.textContent ?? "";

  test("Import: four steps from the server's preview, a kind per panel, a component match, then nothing is written until the last button", async () => {
    await openImport();
    assert.match(dialogText(), /Choose a file you exported from Stage Utility/);
    assert.equal((screen.getByRole("button", { name: "Next" }) as HTMLButtonElement).disabled, true, "Next was on with no file");
    await chooseFile();
    // Step one lists what the server's preview says the file holds.
    assert.match(dialogText(), /sanctuary-panels\.json\s*2 panels, 41 objects/);
    assert.match(dialogText(), /Sanctuary mixer\s*\/qsys\/sanctuary\s*Staff · 24 objects/);
    await next();
    // Kind: keep by default; one panel's own choice makes the all-panels switch say mixed.
    assert.match(dialogText(), /Each panel keeps the kind it was exported with/);
    act(() => {
      fireEvent.change(screen.getByLabelText("Kind for Sanctuary mixer"), { target: { value: "volunteer" } });
    });
    assert.match(dialogText(), /Mixed\. Each panel below has its own choice/);
    await next();
    // Components: every picker starts at Leave unbound, same-type candidates only; a type with no match is not blocking.
    const pick = screen.getByLabelText("Component for Sanctuary_Mixer") as HTMLSelectElement;
    assert.equal(pick.value, "", "a picker did not start at Leave unbound");
    assert.deepEqual([...pick.options].map((o) => o.value), ["", "Main_Mixer", "Stage_Mixer"]);
    assert.match(document.querySelector('[data-qsys-import-missing="Lobby_Gain"]')?.textContent ?? "", /No Gain components in this design; stays unbound/);
    assert.match(dialogText(), /0 of 2 matched.*0 objects rebound.*20 stay unbound/);
    act(() => {
      fireEvent.change(pick, { target: { value: "Main_Mixer" } });
    });
    assert.match(dialogText(), /Rebinds 14 objects to Main_Mixer/);
    assert.match(dialogText(), /1 of 2 matched.*14 objects rebound.*6 stay unbound/);
    await next();
    // Review: where each panel lands, and what is sent only on the last button.
    assert.match(dialogText(), /Lobby volume\s*Opens at \/qsys\/zone-1-2, since \/qsys\/zone-1 is taken here\s*Volunteer/);
    assert.match(dialogText(), /Sanctuary_Mixer → Main_Mixer, 14 objects/);
    assert.match(dialogText(), /6 objects will stay unbound until you bind them in the editor/);
    assert.deepEqual(server.viewImports, [], "something was imported before the last button");
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Import 2 panels" }));
    });
    await wait(60);
    assert.deepEqual((server.viewImports as Record<string, unknown>[]).map((b) => [b.qsysKinds, b.qsysRemap]), [[{ a: "volunteer" }, { Sanctuary_Mixer: "Main_Mixer" }]]);
    // The result is a view in the same dialog.
    assert.match(dialogText(), /Imported 2 panels/);
    assert.match(dialogText(), /Lobby volume\s*Opens at \/qsys\/zone-1-2\. \/qsys\/zone-1 is taken here; that panel is untouched/);
    assert.match(dialogText(), /Sanctuary mixer.*Volunteer \(file: staff\)/);
    assert.match(dialogText(), /Sanctuary_Mixer → Main_Mixer, 14 objects rebound/);
    assert.match(dialogText(), /6 objects stay unbound\. They are on the binding check/);
    assert.match(dialogText(), /Lobby volume names greenroom for its cog menu/);
    assert.match(dialogText(), /The allowlist does not travel in a file/);
  });

  test("Import: what the import itself reports as not done is on the result, and every panel with a missing sibling is named", async () => {
    server.importReport = {
      ...IMPORT_REPORT,
      skipped: ["The running server did not pick the views up. Restart it before editing them."],
      images: { written: 0, shared: 0, failed: ["layout-images/logo.png"] },
      qsysPanels: [
        { id: "n1", name: "Sanctuary mixer", slug: "sanctuary", missingSiblings: ["greenroom"], kind: "staff", fileKind: "staff" },
        { id: "n2", name: "Lobby volume", slug: "lobby-2", missingSiblings: ["foyer"], kind: "volunteer", fileKind: "volunteer" },
      ],
    };
    await openImport();
    await chooseFile();
    await next();
    await next();
    await next();
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Import 2 panels" }));
    });
    await wait(60);
    const notes = document.querySelector("[data-qsys-import-notes]")?.textContent ?? "";
    assert.match(notes, /did not pick the views up/, "a 200 carrying a restart notice read as a clean success");
    assert.match(notes, /logo\.png could not be written/);
    assert.match(dialogText(), /Sanctuary mixer names greenroom/);
    assert.match(dialogText(), /Lobby volume names foyer/, "only the first panel with a missing sibling was named");
  });

  test("Import: a clean result carries no notes box", async () => {
    await openImport();
    await chooseFile();
    await next();
    await next();
    await next();
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Import 2 panels" }));
    });
    await wait(60);
    assert.equal(document.querySelector("[data-qsys-import-notes]"), null);
  });

  test("Import with no Core: the Components step is skipped, the review says so, and the result says the bindings were not checked", async () => {
    server.preview = { status: 200, body: { ...PREVIEW, coreConnected: false, missing: [] } };
    await openImport();
    await chooseFile();
    await next();
    await next();
    assert.match(dialogText(), /Ready to import/, "the Components step was shown with nothing to match against");
    assert.match(dialogText(), /No Q-SYS Core is connected, so components are not matched and the bindings are not checked/);
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Back" }));
    });
    assert.match(dialogText(), /Staff or volunteer decides/, "Back did not skip the Components step too");
    await next();
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Import 2 panels" }));
    });
    await wait(60);
    assert.deepEqual(server.viewImports[0]?.qsysRemap, {});
  });

  test("Import: a file the server refuses shows the server's message on step one, and cannot go on", async () => {
    const message = "import — view \"Lobby volume\" has Q-SYS panel settings that are refused: an address is lowercase letters, digits and single hyphens";
    server.preview = { status: 400, body: { error: message } };
    await openImport();
    await chooseFile();
    assert.equal(document.querySelector("[data-qsys-import-refused]")?.textContent, message);
    assert.equal((screen.getByRole("button", { name: "Next" }) as HTMLButtonElement).disabled, true);
    assert.deepEqual(server.viewImports, []);
    // A file that is not JSON never reaches the server.
    await chooseFile("not json {");
    assert.match(document.querySelector("[data-qsys-import-refused]")?.textContent ?? "", /not JSON/);
  });

  test("a listed control the Core says is not a number shows what it is in place of empty limit boxes", async () => {
    await open("/qsys/manage");
    await wait(60);
    await openGroup(MIX);
    // mute is a Boolean on the Core: no limits to set. gain is numeric and keeps its boxes.
    assert.equal(screen.queryByLabelText(`Min for ${MIX} mute`), null, "an on-off control offered a min box");
    assert.equal(screen.queryByLabelText(`Max for ${MIX} mute`), null);
    assert.match(document.querySelector("[data-qsys-allow-kind]")?.textContent ?? "", /on-off control, no limits/);
    assert.ok(screen.getByLabelText(`Min for ${MIX} gain`), "a numeric control lost its min box");
    assert.equal(document.querySelectorAll("[data-qsys-allow-kind]").length, 1);
  });

  test("Add a control is off, with its reason, while the Core is not connected", async () => {
    server.status = { connected: false, state: "reconnecting", configured: true, designName: null, isEmulator: null };
    await open("/qsys/manage");
    await wait(60);
    assert.equal((screen.getByRole("button", { name: "Add a control" }) as HTMLButtonElement).disabled, true);
    assert.match(document.body.textContent ?? "", /Adding a control needs the Core connected/);
  });

  test("Export is off, with its reason, while the table holds unsaved edits", async () => {
    await open("/qsys/manage");
    await wait(60);
    await openGroup(MIX);
    // The allowlist's own Export: each panel card has an Export of its own too.
    const exp = () => within(document.querySelector("[data-qsys-allowlist-actions]") as HTMLElement).getByText("Export").closest("button") as HTMLButtonElement;
    assert.equal(exp().disabled, false);
    act(() => {
      fireEvent.change(screen.getByLabelText(`Max for ${MIX} gain`), { target: { value: "0" } });
      fireEvent.blur(screen.getByLabelText(`Max for ${MIX} gain`));
    });
    await wait(10);
    assert.equal(exp().disabled, true, "Export stayed on over unsaved edits, so it would download a list the table does not show");
    assert.match(document.body.textContent ?? "", /Save or discard your edits before .*exporting/);
  });

  test("Export downloads the allowlist file; Import sends a file once confirmed and shows the server's answer", async () => {
    render(React.createElement(ConfirmHost));
    const saved: Blob[] = [];
    const urlApi = URL as unknown as { createObjectURL?: (b: Blob) => string; revokeObjectURL?: (u: string) => void };
    const before = { c: urlApi.createObjectURL, r: urlApi.revokeObjectURL };
    urlApi.createObjectURL = (b) => (saved.push(b), "#blob");
    urlApi.revokeObjectURL = () => {};
    try {
      await open("/qsys/manage");
      await wait(60);
      act(() => {
        fireEvent.click(within(document.querySelector("[data-qsys-allowlist-actions]") as HTMLElement).getByText("Export"));
      });
      await wait(40);
      const file = JSON.parse(await saved[0]!.text()) as { format: string; entries: unknown[] };
      assert.equal(file.format, "stage-utility-qsys-allowlist");
      assert.equal(file.entries.length, 2);
    } finally {
      urlApi.createObjectURL = before.c;
      urlApi.revokeObjectURL = before.r;
    }
    const pick = (text: string) => {
      const input = screen.getByLabelText("Allowlist file to import") as HTMLInputElement;
      act(() => {
        fireEvent.change(input, { target: { files: [new File([text], "list.json", { type: "application/json" })] } });
      });
    };
    await openGroup(MIX);
    const body = { format: "stage-utility-qsys-allowlist", version: 1, entries: [{ component: MIX, control: "meter", label: "m", min: -100, max: 20, confirm: "none" }] };
    pick(JSON.stringify(body));
    await wait(40);
    assert.equal(server.imports.length, 0, "it imported without asking");
    act(() => {
      fireEvent.click(screen.getByText("Replace the list"));
    });
    await wait(60);
    assert.deepEqual(server.imports.at(-1), { ...body, rev: "r1" });
    assert.match(document.body.textContent ?? "", /Imported 1 control\./);
    assert.match(document.querySelector("[data-qsys-allowlist]")?.textContent ?? "", /meter/);
    // A refusal is shown as the server said it, and the list stays.
    server.importAnswer = { status: 400, body: { error: "this is not a Q-SYS allowlist file" } };
    pick(JSON.stringify({ nope: true }));
    await wait(40);
    act(() => {
      fireEvent.click(screen.getByText("Replace the list"));
    });
    await wait(60);
    assert.match(screen.getByRole("alert").textContent ?? "", /Nothing was imported: .*not a Q-SYS allowlist file/);
    assert.match(document.querySelector("[data-qsys-allowlist]")?.textContent ?? "", /meter/);
    // A file that is not JSON never reaches the server.
    const sent = server.imports.length;
    pick("{ not json");
    await wait(40);
    assert.equal(server.imports.length, sent);
    assert.match(screen.getByRole("alert").textContent ?? "", /not JSON/);
  });

  test("an import refused because the list changed elsewhere reads it again, so the next try goes through", async () => {
    render(React.createElement(ConfirmHost));
    await open("/qsys/manage");
    await wait(60);
    await openGroup(MIX);
    const body = { format: "stage-utility-qsys-allowlist", version: 1, entries: [{ component: MIX, control: "meter", label: "m", min: -100, max: 20, confirm: "none" }] };
    const importOnce = async () => {
      act(() => {
        fireEvent.change(screen.getByLabelText("Allowlist file to import"), { target: { files: [new File([JSON.stringify(body)], "list.json", { type: "application/json" })] } });
      });
      await wait(40);
      act(() => {
        fireEvent.click(screen.getByText("Replace the list"));
      });
      await wait(60);
    };
    // Someone saves after this page read the list.
    server.allow = { entries: [{ component: MIX, control: "talk", label: "", min: null, max: null, confirm: "none" }], invalid: null, rev: "elsewhere" };
    await importOnce();
    assert.equal(server.imports.length, 0, "the stale import went through");
    assert.match(screen.getByRole("alert").textContent ?? "", /Nothing was imported: .*changed somewhere else/);
    assert.match(document.querySelector("[data-qsys-allowlist]")?.textContent ?? "", /talk/, "the page kept showing the list it read before");
    await importOnce();
    assert.deepEqual(server.imports.at(-1), { ...body, rev: "elsewhere" }, "the retry did not name the list as it is now");
    assert.match(document.body.textContent ?? "", /Imported 1 control\./);
  });

  test("an import over a stored-invalid list is refused: the refusal is shown, the invalid notice stays, nothing claims success", async () => {
    render(React.createElement(ConfirmHost));
    const reason = "the stored allowlist is not valid (entry 1: min must not be above max), so nothing is writable; it is kept until a save replaces it";
    server.allow = { entries: [], invalid: reason, rev: "r1" };
    server.importAnswer = { status: 409, body: { error: reason } };
    await open("/qsys/manage");
    await wait(60);
    const body = { format: "stage-utility-qsys-allowlist", version: 1, entries: [] };
    act(() => {
      fireEvent.change(screen.getByLabelText("Allowlist file to import"), { target: { files: [new File([JSON.stringify(body)], "list.json", { type: "application/json" })] } });
    });
    await wait(40);
    act(() => {
      fireEvent.click(screen.getByText("Replace the list"));
    });
    await wait(60);
    assert.match(screen.getByRole("alert").textContent ?? "", /Nothing was imported: .*not valid/);
    assert.equal(/Imported \d+ control/.test(document.body.textContent ?? ""), false, "a refused import said it imported");
    assert.match(document.body.textContent ?? "", /min must not be above max/, "the invalid notice went away");
    assert.ok(screen.getByText("Start a new, empty list"));
  });

  test("a panel's settings save its kind and address and keep its siblings and return time", async () => {
    server.views = [{ ...ZONE, qsys: { kind: "volunteer", slug: "zone-1", siblings: ["booth"], returnAfterMin: 9 } }, BOOTH];
    await open("/qsys/manage");
    await wait(60);
    act(() => {
      fireEvent.click(screen.getByLabelText("Settings for Zone 1"));
    });
    await wait(20);
    act(() => {
      fireEvent.click(screen.getByLabelText(/Staff panel/));
    });
    act(() => {
      fireEvent.change(screen.getByLabelText("Address"), { target: { value: "zone-one" } });
    });
    assert.match(document.querySelector("[data-qsys-old-address]")?.textContent ?? "", /\/qsys\/zone-1 keeps leading here/);
    act(() => {
      fireEvent.click(screen.getByText("Save"));
    });
    await wait(40);
    assert.deepEqual(server.patches.at(-1)?.body, { qsys: { kind: "staff", slug: "zone-one", siblings: ["booth"], returnAfterMin: 9 } });
    assert.equal(screen.queryByLabelText("Address") !== null, false, "the dialog stayed open after a save");
  });

  test("a panel's settings choose the panels its cog lists and how long a device may be away", async () => {
    server.views = [
      { ...ZONE, qsys: { kind: "volunteer", slug: "zone-1", siblings: ["gone"], returnAfterMin: 5 } },
      BOOTH,
      { ...BOOTH, id: "v-lobby", name: "Lobby", qsys: block("volunteer", "lobby") },
    ];
    await open("/qsys/manage");
    await wait(60);
    act(() => {
      fireEvent.click(screen.getByLabelText("Settings for Zone 1"));
    });
    await wait(20);
    const box = (name: string) =>
      [...document.querySelectorAll("[data-qsys-siblings] label")].find((l) => l.textContent?.includes(name))!.querySelector("button") as HTMLElement;
    assert.deepEqual([...document.querySelectorAll("[data-qsys-siblings] label")].map((l) => l.textContent?.replace(/\/qsys\/.*/, "")), ["Booth", "Lobby"], "the panel itself, or not every other panel, was offered");
    act(() => {
      fireEvent.click(box("Lobby"));
    });
    act(() => {
      fireEvent.click(box("Booth"));
    });
    act(() => {
      fireEvent.click(box("Booth"));
    });
    const minutes = screen.getByLabelText("Minutes before going back") as HTMLInputElement;
    act(() => {
      fireEvent.change(minutes, { target: { value: "1" } });
    });
    act(() => {
      fireEvent.blur(minutes);
    });
    act(() => {
      fireEvent.click(screen.getByText("Save"));
    });
    await wait(40);
    // The missing sibling is kept, for /qsys/manage to list; the booth was ticked and unticked.
    assert.deepEqual(server.patches.at(-1)?.body, { qsys: { kind: "volunteer", slug: "zone-1", siblings: ["gone", "lobby"], returnAfterMin: 1 } });
  });

  test("the staff PIN section sets, changes and removes the PIN, and never shows it back", async () => {
    render(React.createElement(ConfirmHost));
    await open("/qsys/manage");
    await wait(40);
    const section = () => document.querySelector("[data-qsys-pin]") as HTMLElement;
    assert.equal(section().dataset.qsysPin, "none");
    assert.match(section().textContent ?? "", /No staff PIN is set/);
    const field = () => section().querySelector("input") as HTMLInputElement;
    assert.equal(field().type, "password");
    act(() => {
      fireEvent.change(field(), { target: { value: "12a" } });
    });
    assert.equal(field().value, "12", "a letter got into the PIN");
    assert.equal((screen.getByText("Set PIN").closest("button") as HTMLButtonElement).disabled, true, "three digits could be saved");
    act(() => {
      fireEvent.change(field(), { target: { value: "0123" } });
    });
    act(() => {
      fireEvent.click(screen.getByText("Set PIN"));
    });
    await wait(40);
    assert.deepEqual(server.pinPuts, ["0123"], "the PIN went as a number, or not at all");
    assert.equal(section().dataset.qsysPin, "set");
    assert.equal(field().value, "", "the PIN stayed on the page");
    act(() => {
      fireEvent.click(screen.getByText("Remove PIN"));
    });
    await wait(40);
    act(() => {
      fireEvent.click(screen.getByText("Remove the PIN"));
    });
    await wait(60);
    assert.deepEqual(server.pinPuts, ["0123", null], "the PIN could not be removed");
    assert.equal(section().dataset.qsysPin, "none");
  });

  test("a new panel opens only once the page's own state has it", async () => {
    await open("/qsys/manage");
    await wait(60);
    act(() => {
      fireEvent.click(screen.getByText("New panel"));
    });
    await wait(20);
    act(() => {
      fireEvent.change(screen.getByPlaceholderText("Zone 1"), { target: { value: "Side Stage" } });
    });
    act(() => {
      fireEvent.click(screen.getByText("Make the panel"));
    });
    await wait(40);
    assert.deepEqual(server.posts.at(-1), { name: "Side Stage", kind: "custom", surface: "console", qsys: { kind: "volunteer", slug: "side-stage", siblings: [], returnAfterMin: 5 } });
    assert.equal(document.querySelector("[data-qsys-not-found]") !== null, false, "opened before the view arrived: a not-found page");
    assert.ok(screen.getByText("Make the panel"), "left the dialog before the view arrived");
    const SIDE = { ...ZONE, id: "v-side", name: "Side Stage", qsys: block("volunteer", "side-stage") };
    server.views = [ZONE, BOOTH, SIDE];
    // The shell's live wiring puts a pushed state into this query; done by hand here.
    act(() => client.setQueryData(["stage:getState"], { views: server.views, outputs: [], appName: "Stage Utility" }));
    await wait(80);
    assert.equal(document.querySelector('[data-qsys-panel="side-stage"]') !== null, true, "the new panel did not open");
  });
});

// The allowlist is one collapsible group per component. How it LOOKS (the sideways scroll at a
// phone's width, the column header and Remove / Remove all staying put, the opaque backing under
// them, the Save bar sticking to the window, the chevron's turn) is not asserted here: jsdom
// loads no stylesheet and measures nothing. Those were driven in a real page against the fake
// Core, in dark and light and at 420 px.
describe("/qsys/manage allowlist, grouped by component", () => {
  const entry = (component: string, control: string, extra: Record<string, unknown> = {}) => ({ component, control, label: "", min: null, max: null, confirm: "none", ...extra });
  const rowControls = (group: string) => [...document.querySelectorAll(`[data-qsys-allow-group="${group}"] [data-qsys-allow-row]`)].map((r) => r.firstElementChild?.textContent);
  const groupNames = () => [...document.querySelectorAll("[data-qsys-allow-group]")].map((g) => (g as HTMLElement).dataset.qsysAllowGroup);
  const head = (group: string) => (document.querySelector(`[data-qsys-allow-group="${group}"]`)?.textContent ?? "").replace(/\s+/g, " ").trim();
  const click = async (el: Element) => {
    act(() => {
      fireEvent.click(el);
    });
    await wait(20);
  };
  const search = async (text: string) => {
    act(() => {
      fireEvent.change(screen.getByLabelText("Find a component or control"), { target: { value: text } });
    });
    await wait(20);
  };
  const stored = () => JSON.parse(localStorage.getItem(OPEN_KEY) ?? "null") as string[] | null;
  const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;

  /** Three components out of natural order, one the Core does not list; one control held. */
  function seed() {
    server.allow = {
      rev: "r1",
      invalid: null,
      entries: [
        entry("Interface_11", "in.10.gain", { min: -100, max: 10 }),
        entry("Interface_11", "in.9.mute", { confirm: "hold" }),
        entry("Interface_11", "in.9.gain", { min: -100, max: 10 }),
        entry("Interface_2", "level", { min: 0, max: 1 }),
        entry("Orphan", "mute"),
      ],
    };
    const num = (Name: string) => ({ Name, Type: "Float", ValueMin: -100, ValueMax: 10 });
    server.catalog.components.push(
      { name: "Interface_11", type: "mixer", controls: [num("in.10.gain"), num("in.9.gain"), { Name: "in.9.mute", Type: "Boolean" }] },
      { name: "Interface_2", type: "router_with_output", controls: [{ Name: "level", Type: "Float", ValueMin: 0, ValueMax: 1 }] },
    );
  }

  test("groups sort by Code Name in natural order, all collapsed, each saying what it holds", async () => {
    seed();
    await open("/qsys/manage");
    assert.deepEqual(groupNames(), ["Interface_2", "Interface_11", "Orphan"], "groups are not in natural order by Code Name");
    assert.equal(document.querySelectorAll("[data-qsys-allow-row]").length, 0, "a collapsed group drew its control rows");
    assert.deepEqual([...document.querySelectorAll("[data-qsys-allow-group] button[aria-expanded]")].map((b) => b.getAttribute("aria-expanded")), ["false", "false", "false"]);
    assert.match(head("Interface_2"), /^Interface_2 Router with output 1 control Remove all$/, "the type word, count or a hold pill is wrong");
    assert.match(head("Interface_11"), /^Interface_11 Mixer 3 controls 1 hold Remove all$/);
    assert.equal(head("Orphan"), "Orphan 1 control Remove all", "a component the Core does not list should show no type word");
    assert.equal(document.querySelector("[data-qsys-allowlist-summary]")?.textContent, "5 controls on 3 components");
    assert.equal(document.querySelectorAll("[data-qsys-group-holds]").length, 1, "a hold pill on a group with no hold");
  });

  test("opening a group shows its controls in natural order, and the choice is kept in this browser", async () => {
    seed();
    await open("/qsys/manage");
    await click(groupButton("Interface_11"));
    assert.deepEqual(rowControls("Interface_11"), ["in.9.gain", "in.9.mute", "in.10.gain"], "controls are not in natural order");
    assert.equal(groupButton("Interface_11").getAttribute("aria-expanded"), "true");
    assert.deepEqual(stored(), ["Interface_11"]);
    // A visit later the group is still open.
    cleanup();
    await open("/qsys/manage");
    assert.equal(groupButton("Interface_11").getAttribute("aria-expanded"), "true", "the open group was not kept");
    assert.equal(rowControls("Interface_11").length, 3);
    await click(groupButton("Interface_11"));
    assert.equal(rowControls("Interface_11").length, 0);
    assert.deepEqual(stored(), []);
    // Open all and Close all.
    await click(button("Open all"));
    assert.equal(document.querySelectorAll("[data-qsys-allow-row]").length, 5);
    assert.deepEqual(stored()?.sort(), ["Interface_11", "Interface_2", "Orphan"]);
    await click(button("Close all"));
    assert.equal(document.querySelectorAll("[data-qsys-allow-row]").length, 0);
  });

  test("a browser that will not keep the choice still gets a working page", async () => {
    seed();
    // The page's own storage object, whichever Storage class the test runtime gives the global.
    const proto = Object.getPrototypeOf(localStorage) as Record<string, unknown>;
    const { getItem, setItem } = proto;
    proto.getItem = () => {
      throw new Error("blocked");
    };
    proto.setItem = () => {
      throw new Error("blocked");
    };
    try {
      await open("/qsys/manage");
      assert.equal(groupNames().length, 3, "the page did not draw without storage");
      await click(groupButton("Orphan"));
      assert.deepEqual(rowControls("Orphan"), ["mute"], "a choice that cannot be kept should still hold for the visit");
    } finally {
      proto.getItem = getItem;
      proto.setItem = setItem;
    }
  });

  test("search opens what it finds, marks the match, shows a control-only match as 'k of n', and clearing puts the groups back", async () => {
    seed();
    await open("/qsys/manage");
    await click(groupButton("Interface_2"));
    // A control name: only the groups holding one show, only those controls, and the group says so.
    await search("MUTE");
    assert.deepEqual(groupNames(), ["Interface_11", "Orphan"]);
    assert.deepEqual(rowControls("Interface_11"), ["in.9.mute"], "a control-only match showed the group's other controls");
    assert.match(head("Interface_11"), /1 of 3 controls/);
    assert.match(head("Orphan"), /^Orphan 1 control/, "a group matched by its only control is not partial");
    assert.deepEqual([...document.querySelectorAll("[data-qsys-allow-group] mark")].map((m) => m.textContent), ["mute", "mute"], "the match was not marked, or marked in its original case wrongly");
    // A Code Name or a type word: every control of the group.
    await search("mixer");
    assert.deepEqual(groupNames(), ["Interface_11"]);
    assert.equal(rowControls("Interface_11").length, 3);
    await search("interface_2");
    assert.deepEqual(groupNames(), ["Interface_2"]);
    // Nothing matches.
    await search("zzz");
    assert.equal(document.querySelector("[data-qsys-allowlist-none]")?.textContent, "Nothing on the list matches “zzz”.");
    // A group closed during a search stays closed through it; clearing restores what was open before it.
    await search("interface");
    await click(groupButton("Interface_11"));
    assert.equal(rowControls("Interface_11").length, 0, "a click during a search did not close the group");
    assert.deepEqual(stored(), ["Interface_2"], "a search's own opening and closing was written over the operator's choice");
    // Open all and Close all during a search act on what it shows, and leave the kept choice alone.
    await click(button("Close all"));
    assert.equal(document.querySelectorAll("[data-qsys-allow-row]").length, 0, "Close all during a search left rows open");
    assert.deepEqual(stored(), ["Interface_2"], "Close all during a search wrote the kept open groups");
    await click(button("Open all"));
    assert.equal(rowControls("Interface_11").length, 3, "Open all during a search left a group shut");
    assert.deepEqual(stored(), ["Interface_2"], "Open all during a search wrote the kept open groups");
    // A new search starts with nothing closed.
    await click(groupButton("Interface_11"));
    await search("interface_1");
    assert.equal(groupButton("Interface_11").getAttribute("aria-expanded"), "true", "a new search kept the last search's closed groups");
    await click(screen.getByLabelText("Clear search"));
    assert.deepEqual(groupNames(), ["Interface_2", "Interface_11", "Orphan"]);
    assert.deepEqual([...document.querySelectorAll("[data-qsys-allow-group] button[aria-expanded=true]")].map((b) => b.closest("[data-qsys-allow-group]")?.getAttribute("data-qsys-allow-group")), ["Interface_2"], "clearing the search did not restore the open groups");
    // Escape clears too.
    await search("orphan");
    act(() => {
      fireEvent.keyDown(screen.getByLabelText("Find a component or control"), { key: "Escape" });
    });
    await wait(20);
    assert.equal(groupNames().length, 3);
  });

  test("a group with unsaved edits says so, its Remove all waits, and Save sticks in a bar with its caption", async () => {
    seed();
    await open("/qsys/manage");
    await openGroup("Interface_11");
    assert.equal(document.querySelector("[data-qsys-allowlist-bar]") === null, true);
    act(() => {
      fireEvent.change(screen.getByLabelText("Max for Interface_11 in.9.gain"), { target: { value: "5" } });
      fireEvent.blur(screen.getByLabelText("Max for Interface_11 in.9.gain"));
    });
    await wait(20);
    assert.match(head("Interface_11"), /edited/, "the group holding the edit is not marked");
    assert.equal(document.querySelectorAll("[data-qsys-group-edited]").length, 1, "a group with no edits was marked");
    assert.equal(button("Remove all controls on Interface_11").disabled, true, "Remove all stayed on over unsaved edits");
    assert.equal(button("Remove all controls on Orphan").disabled, true);
    const bar = document.querySelector("[data-qsys-allowlist-bar]")!;
    assert.match(bar.textContent ?? "", /Save the allowlist.*Discard.*Save or discard your edits before removing a listed control/, "Save and its caption are not together");
    // Putting the value back is no edit.
    act(() => {
      fireEvent.change(screen.getByLabelText("Max for Interface_11 in.9.gain"), { target: { value: "10" } });
      fireEvent.blur(screen.getByLabelText("Max for Interface_11 in.9.gain"));
    });
    await wait(20);
    assert.equal(document.querySelectorAll("[data-qsys-group-edited]").length, 0, "an edit put back still marks its group");
    assert.equal(document.querySelector("[data-qsys-allowlist-bar]") === null, true, "an edit put back left the Save bar up");
    assert.equal(button("Remove all controls on Orphan").disabled, false, "an edit put back left Remove all off");
  });

  test("Remove all asks, then saves the list without the component at once, naming the revision it read", async () => {
    render(React.createElement(ConfirmHost));
    seed();
    f.logs.length = 0;
    await open("/qsys/manage");
    await click(button("Remove all controls on Interface_11"));
    const dialog = () => document.querySelector('[role="alertdialog"], [role="dialog"]')?.textContent ?? "";
    assert.match(dialog(), /Remove all 3 controls on Interface_11\?/);
    assert.match(dialog(), /No panel can change any of them until they are allowed again\. This saves at once\./);
    await click(screen.getByRole("button", { name: "Cancel" }));
    assert.equal(server.puts.length, 0, "cancelling saved");
    await click(button("Remove all controls on Interface_11"));
    await click(screen.getByRole("button", { name: "Remove 3 controls" }));
    await wait(40);
    assert.equal(server.puts.length, 1, "Remove all did not save in one request");
    assert.equal(server.puts[0].rev, "r1", "Remove all did not name the revision it read");
    assert.deepEqual((server.puts[0].entries as { component: string }[]).map((e) => e.component), ["Interface_2", "Orphan"]);
    assert.deepEqual(server.removed, [], "Remove all went control by control");
    assert.deepEqual(groupNames(), ["Interface_2", "Orphan"]);
    assert.match(document.body.textContent ?? "", /Removed 3 controls on Interface_11\./);
    assert.deepEqual(f.logs, [{ tag: "qsys", message: "removed all 3 controls on Interface_11 from the allowlist" }], "the removal is not on /log");
  });

  test("Remove all over a list that changed elsewhere is refused, reads the list again, and keeps it", async () => {
    render(React.createElement(ConfirmHost));
    seed();
    await open("/qsys/manage");
    server.allow = { rev: "elsewhere", invalid: null, entries: [...(server.allow.entries as unknown[]), entry("Interface_11", "extra")] };
    await click(button("Remove all controls on Interface_11"));
    await click(screen.getByRole("button", { name: "Remove 3 controls" }));
    await wait(40);
    assert.equal(server.puts.length, 0, "a stale Remove all overwrote the list");
    assert.equal((server.allow.entries as unknown[]).length, 6, "the list on the server changed");
    assert.match(document.querySelector('[role="alert"]')?.textContent ?? "", /changed since this list was read\. The list is shown as it is now/);
    assert.match(head("Interface_11"), /4 controls/, "the page did not show the list as it is now");
  });

  test("removing one control asks with the same words and keeps its title", async () => {
    render(React.createElement(ConfirmHost));
    seed();
    await open("/qsys/manage");
    await openGroup("Interface_2");
    await click(screen.getByLabelText("Remove Interface_2 level"));
    const text = document.querySelector('[role="alertdialog"], [role="dialog"]')?.textContent ?? "";
    assert.match(text, /Remove Interface_2 level from the allowlist\?/);
    assert.match(text, /No panel can change it until it is allowed again\. This saves at once\./);
  });

  test("adding a control, or allowing a component, opens its group", async () => {
    await open("/qsys/manage");
    assert.equal(groupButton(MIX).getAttribute("aria-expanded"), "false");
    await click(screen.getByRole("button", { name: "Add a control" }));
    await wait(40);
    await click(screen.getByRole("button", { name: `Allow all writable controls of ${MIX}` }));
    await wait(40);
    assert.equal(groupButton(MIX).getAttribute("aria-expanded"), "true", "an allowed component stayed collapsed");
    assert.ok(rowControls(MIX).includes("output.1.gain"), "the allowed control is not in the open group");
    // One control picked from the Core, into a group left collapsed.
    await click(groupButton(MIX));
    assert.equal(rowControls(MIX).length, 0);
    await click(screen.getByRole("button", { name: "Add a control" }));
    await wait(40);
    await click(document.querySelector(`[data-qsys-component="${MIX}"]`)!);
    await click(document.querySelector('[data-qsys-control="meter"]')!);
    assert.equal(groupButton(MIX).getAttribute("aria-expanded"), "true", "an added control's group stayed collapsed");
    assert.ok(rowControls(MIX).includes("meter"));
  });

  test("a group opened while Remove all is saving stays open, and kept, when it lands", async () => {
    render(React.createElement(ConfirmHost));
    seed();
    await open("/qsys/manage");
    await openGroup("Interface_11");
    let release!: () => void;
    server.holdWrite = new Promise<void>((resolve) => {
      release = resolve;
    });
    await click(button("Remove all controls on Interface_11"));
    await click(screen.getByRole("button", { name: "Remove 3 controls" }));
    // The save is in flight; the operator opens another group meanwhile.
    await click(groupButton("Orphan"));
    server.holdWrite = null;
    release();
    await wait(40);
    assert.deepEqual(groupNames(), ["Interface_2", "Orphan"]);
    assert.equal(groupButton("Orphan").getAttribute("aria-expanded"), "true", "the group opened during the save was shut when it landed");
    assert.deepEqual(stored(), ["Orphan"], "the save wrote an older open set over the operator's choice");
  });

  test("adding a control during a search drops the search, so the group it lands in shows, open", async () => {
    seed();
    await open("/qsys/manage");
    await search("orphan");
    assert.deepEqual(groupNames(), ["Orphan"]);
    await click(screen.getByRole("button", { name: "Add a control" }));
    await wait(40);
    await click(document.querySelector(`[data-qsys-component="${MIX}"]`)!);
    await click(document.querySelector('[data-qsys-control="meter"]')!);
    assert.equal((screen.getByLabelText("Find a component or control") as HTMLInputElement).value, "", "the search that hid the new control is still up");
    assert.ok(groupNames().includes(MIX), "the group the control landed in is hidden");
    assert.deepEqual(rowControls(MIX), ["meter"]);
  });

  test("a group opened while Allow all is in flight stays open beside the allowed one", async () => {
    seed();
    await open("/qsys/manage");
    let release!: () => void;
    server.holdWrite = new Promise<void>((resolve) => {
      release = resolve;
    });
    await click(screen.getByRole("button", { name: "Add a control" }));
    await wait(40);
    await click(screen.getByRole("button", { name: `Allow all writable controls of ${MIX}` }));
    // The Allow is in flight; the operator opens another group meanwhile.
    await click(groupButton("Orphan"));
    server.holdWrite = null;
    release();
    await wait(40);
    assert.equal(groupButton(MIX).getAttribute("aria-expanded"), "true", "the allowed component's group did not open");
    assert.equal(groupButton("Orphan").getAttribute("aria-expanded"), "true", "opening the allowed group shut the one opened during the Allow");
    assert.deepEqual(stored()?.sort(), [MIX, "Orphan"].sort());
  });

  test("a component taken off the list is forgotten as open, so allowed again later it starts closed", async () => {
    render(React.createElement(ConfirmHost));
    seed();
    await open("/qsys/manage");
    await openGroup("Orphan");
    assert.deepEqual(stored(), ["Orphan"]);
    // Its only control, removed on its own (not Remove all).
    await click(screen.getByLabelText("Remove Orphan mute"));
    await click(screen.getByRole("button", { name: "Remove" }));
    await wait(40);
    assert.deepEqual(groupNames(), ["Interface_2", "Interface_11"]);
    assert.deepEqual(stored(), [], "a group gone from the list is still kept as open");
    // Allowed again elsewhere, and the page read afresh: it does not open on its own.
    server.allow = { rev: "again", invalid: null, entries: [...(server.allow.entries as unknown[]), entry("Orphan", "mute")] };
    cleanup();
    await open("/qsys/manage");
    assert.equal(groupButton("Orphan").getAttribute("aria-expanded"), "false", "a component allowed again opened on its own");
  });

  test("1300 controls over 35 components draw collapsed, then open all at once", async () => {
    const entries: unknown[] = [];
    for (let c = 0; c < 35; c++) for (let k = 0; k < (c < 25 ? 40 : 30); k++) entries.push(entry(`Component_${c + 1}`, `output.${k + 1}.${k % 2 ? "mute" : "gain"}`, k % 2 ? {} : { min: -100, max: 10 }));
    assert.equal(entries.length, 1300);
    server.allow = { rev: "r1", invalid: null, entries };
    const t0 = performance.now();
    await open("/qsys/manage");
    const firstRender = performance.now() - t0;
    assert.equal(groupNames().length, 35);
    assert.equal(document.querySelectorAll("[data-qsys-allow-row]").length, 0, "collapsed groups drew rows");
    const t1 = performance.now();
    await click(button("Open all"));
    const openAll = performance.now() - t1;
    assert.equal(document.querySelectorAll("[data-qsys-allow-row]").length, 1300);
    // Typed a letter at a time with every group closed: a search opens what it finds. jsdom cannot show
    // that the deferred needle keeps the box responsive (act() flushes the deferred render with the
    // keystroke's), so this times the whole of each letter; the browser check measures the box itself.
    await click(button("Close all"));
    const perLetter: number[] = [];
    for (let i = 1; i <= "mute".length; i++) {
      const t = performance.now();
      await search("mute".slice(0, i));
      perLetter.push(performance.now() - t);
    }
    assert.equal(groupNames().length, 35);
    assert.equal(document.querySelectorAll("[data-qsys-allow-row]").length, 650, "a search did not open the groups it found");
    assert.match(head("Component_1"), /20 of 40 controls/);
    console.info(`[allowlist perf, jsdom] first render collapsed incl. page load and 100 ms of waits: ${firstRender.toFixed(0)} ms; Open all on 1300 rows incl. a 20 ms wait: ${openAll.toFixed(0)} ms; typing "mute", each letter incl. a 20 ms wait: ${perLetter.map((ms) => ms.toFixed(0)).join(", ")} ms`);
  });
});

describe("/qsys/manage component groups", () => {
  const entry = (component: string) => ({ component, control: "gain", label: "", min: -100, max: 0, confirm: "none" });
  /** Default Code Names beside renamed ones; "MA_Dist_" and "MA_" overlap, "foyer_" differs in case. */
  const NAMES = ["MA_Dist_Mixer", "MA_Dist_Meters", "MA_Other", "foyer_selector", "Mixer_8x8_10", "Interface_3"];
  const MA = { name: "MA Distribution", prefix: "MA_Dist_" };
  const FOYER = { name: "Foyer", prefix: "Foyer_" };
  function seed(groups: { name: string; prefix: string }[]) {
    server.catalog.components.push(...NAMES.map((name) => ({ name, type: "gain", controls: [{ Name: "gain", Type: "Float", ValueMin: -100, ValueMax: 10 }] })));
    server.allow = { rev: "r1", invalid: null, entries: NAMES.map(entry) };
    server.groups = { groups, rev: "g1" };
  }
  const click = async (el: Element) => {
    act(() => {
      fireEvent.click(el);
    });
    await wait(20);
  };
  const type = async (label: string, value: string) => {
    act(() => {
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    });
    await wait(20);
  };
  const text = (el: Element | null) => (el?.textContent ?? "").replace(/\s+/g, " ").trim();
  const chips = () => [...document.querySelectorAll("[data-qsys-group-chips] button")].map((b) => `${text(b)}${b.getAttribute("aria-pressed") === "true" ? " *" : ""}`);
  const chip = (label: string) => [...document.querySelectorAll("[data-qsys-group-chips] button")].find((b) => text(b).startsWith(`${label} `))!;
  const shown = () => [...document.querySelectorAll("[data-qsys-allow-group]")].map((g) => (g as HTMLElement).dataset.qsysAllowGroup);
  const card = () => document.querySelector("[data-qsys-groups]");

  test("with no group, the card says so, and the allowlist has no chips and no group names", async () => {
    seed([]);
    await open("/qsys/manage");
    assert.match(text(card()), /No groups yet\. Without one, the allowlist and the control browser list every component, as now\./);
    assert.ok(document.querySelector("[data-qsys-group-chips]") === null, "chips drawn with no group");
    assert.equal(document.querySelectorAll("[data-qsys-in-group]").length, 0);
    assert.equal(shown().length, NAMES.length);
    // The section sits directly above the allowlist.
    const sections = [...document.querySelectorAll("section[aria-label]")].map((x) => x.getAttribute("aria-label"));
    assert.equal(sections[sections.indexOf("Allowlist") - 1], "Component groups");
  });

  test("each group lists what it takes on the Core, the longest prefix winning and case ignored", async () => {
    seed([{ name: "MA", prefix: "MA_" }, MA, FOYER, { name: "Stage", prefix: "Stage_" }]);
    await open("/qsys/manage");
    const members = (name: string) => [...document.querySelectorAll(`[data-qsys-group="${name}"] [data-qsys-group-members] span`)].map((x) => x.textContent);
    assert.deepEqual(members("MA"), ["MA_Other"]);
    assert.deepEqual(members("MA Distribution"), ["MA_Dist_Mixer", "MA_Dist_Meters"]);
    assert.deepEqual(members("Foyer"), ["foyer_selector"]);
    assert.deepEqual(members("Stage"), ["No component on this Core matches yet"]);
    assert.match(text(document.querySelector('[data-qsys-group="Foyer"]')), /Code Names starting Foyer_/);
  });

  test("the add form previews what a prefix takes, refuses a duplicate inline, and adds over the revision it read", async () => {
    seed([MA]);
    await open("/qsys/manage");
    const preview = () => text(document.querySelector("[data-qsys-group-preview]"));
    const add = () => screen.getByRole("button", { name: "Add group" }) as HTMLButtonElement;
    assert.equal(preview(), "Type the start of the Code Names to see which components it takes.");
    await type("Code Name prefix", "ma_");
    assert.equal(preview(), "MA_Other 2 more match but stay in a group with a longer prefix.");
    await type("Code Name prefix", "Nothing_");
    assert.equal(preview(), "No component on this Core starts with that.");
    assert.ok(add().disabled, "Add is on with no name");
    await type("Group name", "ma distribution");
    assert.equal(text(document.querySelector("[data-qsys-group-add] [role=alert]")), "A group already has that name.");
    assert.ok(add().disabled, "Add is on over a duplicate name");
    await type("Group name", "Lobby");
    await type("Code Name prefix", "MA_DIST_");
    assert.equal(text(document.querySelector("[data-qsys-group-add] [role=alert]")), "A group already uses that prefix.");
    assert.ok(add().disabled, "Add is on over a duplicate prefix");
    assert.equal(server.groupPuts.length, 0, "a duplicate was sent");
    await type("Code Name prefix", " MA_ ");
    await click(add());
    assert.deepEqual(server.groupPuts, [{ groups: [MA, { name: "Lobby", prefix: "MA_" }], rev: "g1" }]);
    assert.ok(document.querySelector('[data-qsys-group="Lobby"]'), "the added group is not listed");
    assert.equal((screen.getByLabelText("Group name") as HTMLInputElement).value, "", "the form was not cleared");
    // Remove saves at once, over the new revision.
    await click(screen.getByRole("button", { name: "Remove group MA Distribution" }));
    assert.deepEqual(server.groupPuts[1], { groups: [{ name: "Lobby", prefix: "MA_" }], rev: "g2" });
    assert.ok(document.querySelector('[data-qsys-group="MA Distribution"]') === null);
  });

  test("a save over groups changed elsewhere is refused, said, logged, and the groups are read again", async () => {
    seed([MA]);
    await open("/qsys/manage");
    server.groups = { groups: [FOYER], rev: "g9" };
    await click(screen.getByRole("button", { name: "Remove group MA Distribution" }));
    assert.equal(server.groupPuts.length, 0);
    assert.match(text(document.querySelector("[data-qsys-group-add] [role=alert]")), /changed somewhere else, so nothing was saved/);
    assert.ok(document.querySelector('[data-qsys-group="Foyer"]'), "the groups as they are now are not shown");
    assert.ok(f.logs.some((l) => l.tag === "qsys" && l.message.startsWith("removing the component group MA Distribution was refused")), "the refusal reached no [qsys] line");
  });

  test("a save over groups changed elsewhere whose re-read fails says the groups could not be read again", async () => {
    seed([MA]);
    await open("/qsys/manage");
    server.groups = { groups: [FOYER], rev: "g9" };
    server.failReads = ["/api/qsys/groups"];
    await click(screen.getByRole("button", { name: "Remove group MA Distribution" }));
    const alert = text(document.querySelector("[data-qsys-group-add] [role=alert]"));
    assert.match(alert, /could not be read again/);
    assert.doesNotMatch(alert, /shown as they are now/, "a stale list was called current");
  });

  test("a save refused for another reason shows the server's reason", async () => {
    seed([MA]);
    await open("/qsys/manage");
    server.groupRefusal = { status: 400, body: { error: "group 2: prefix must be 1 to 256 characters on one line" } };
    await type("Group name", "Lobby");
    await type("Code Name prefix", "Lobby_");
    await click(screen.getByRole("button", { name: "Add group" }));
    assert.equal(text(document.querySelector("[data-qsys-group-add] [role=alert]")), "group 2: prefix must be 1 to 256 characters on one line");
    assert.equal((screen.getByLabelText("Group name") as HTMLInputElement).value, "Lobby", "a refused add cleared the form");
  });

  test("an allowlist change refused over a moved list whose re-read fails says the list could not be read again", async () => {
    await open("/qsys/manage");
    server.allowRefusal = { status: 409, body: { error: "the allowlist was changed since this list was read", code: "rev-changed" } };
    server.failReads = ["/api/qsys/allowlist"];
    await click(screen.getByRole("button", { name: "Add a control" }));
    await wait(40);
    await click(screen.getByRole("button", { name: `Allow all writable controls of ${MIX}` }));
    await wait(40);
    const alert = document.querySelector('[role="alert"]')?.textContent ?? "";
    assert.match(alert, /could not be read again/);
    assert.doesNotMatch(alert, /shown as it is now/, "a stale list was called current");
  });

  test("groups that cannot be read: the card and the allowlist both say so, and the allowlist lists every component", async () => {
    seed([MA]);
    server.failReads = ["/api/qsys/groups"];
    await open("/qsys/manage");
    assert.match(text(document.querySelector('section[aria-label="Component groups"]')), /could not be read/);
    assert.equal(text(document.querySelector("[data-qsys-groups-unread]")), "The component groups could not be read, so every component is listed. See /log.");
    assert.equal(shown().length, NAMES.length);
  });

  test("a push on qsys:groups redraws the card and the chips", async () => {
    seed([]);
    await open("/qsys/manage");
    act(() => FakeEventSource.last!.push("qsys:groups", { groups: [FOYER], rev: "g2" }));
    await wait(20);
    assert.ok(document.querySelector('[data-qsys-group="Foyer"]'));
    assert.deepEqual(chips(), ["All 6 *", "Foyer 1", "Not in a group 5"]);
  });

  test("the allowlist's chips count its components by group, name the group under All, and filter", async () => {
    seed([MA, FOYER]);
    await open("/qsys/manage");
    assert.deepEqual(chips(), ["All 6 *", "MA Distribution 2", "Foyer 1", "Not in a group 3"]);
    const inGroup = (c: string) => text(document.querySelector(`[data-qsys-allow-group="${c}"] [data-qsys-in-group]`));
    assert.equal(inGroup("MA_Dist_Mixer"), "MA Distribution");
    assert.equal(inGroup("foyer_selector"), "Foyer");
    assert.equal(inGroup("Mixer_8x8_10"), "");
    await click(chip("MA Distribution"));
    assert.deepEqual(shown(), ["MA_Dist_Meters", "MA_Dist_Mixer"]);
    assert.equal(document.querySelectorAll("[data-qsys-in-group]").length, 0, "a group's name is shown inside that group");
    await click(chip("Not in a group"));
    assert.deepEqual(shown(), ["Interface_3", "MA_Other", "Mixer_8x8_10"]);
  });

  test("search looks inside the chosen group only", async () => {
    seed([MA, FOYER]);
    await open("/qsys/manage");
    await click(chip("MA Distribution"));
    // "mix" also hits Mixer_8x8_10, which is not in the group.
    act(() => {
      fireEvent.change(screen.getByLabelText("Find a component or control"), { target: { value: "mix" } });
    });
    await wait(20);
    assert.deepEqual(shown(), ["MA_Dist_Mixer"]);
    await click(chip("Foyer"));
    assert.deepEqual(shown(), []);
    assert.equal(text(document.querySelector("[data-qsys-allowlist-none]")), "Nothing on the list matches “mix”.");
  });

  test("a group with nothing on the list says so", async () => {
    seed([MA, { name: "Stage", prefix: "Stage_" }]);
    await open("/qsys/manage");
    await click(chip("Stage"));
    assert.equal(text(document.querySelector("[data-qsys-allowlist-none]")), "No allowed control is in this group.");
  });

  test("the choice is kept in this browser for the allowlist alone, and one for a group that is gone falls back to All without being forgotten", async () => {
    seed([MA, FOYER]);
    await open("/qsys/manage");
    await click(chip("Foyer"));
    assert.equal(localStorage.getItem(ALLOWLIST_GROUP_KEY), "group:Foyer");
    assert.equal(localStorage.getItem(BROWSER_GROUP_KEY), null, "the allowlist's choice was kept as the browser's");
    cleanup();
    await open("/qsys/manage");
    assert.deepEqual(chips(), ["All 6", "MA Distribution 2", "Foyer 1 *", "Not in a group 3"], "the choice was not kept");
    cleanup();
    server.groups = { groups: [MA], rev: "g2" };
    await open("/qsys/manage");
    assert.deepEqual(chips(), ["All 6 *", "MA Distribution 2", "Not in a group 4"]);
    assert.equal(shown().length, 6);
    assert.equal(localStorage.getItem(ALLOWLIST_GROUP_KEY), "group:Foyer", "the fallback was written back");
  });
  test("under a chip, Open all and Close all leave the groups outside it as they were", async () => {
    seed([MA, FOYER]);
    await open("/qsys/manage");
    const expanded = (c: string) => document.querySelector(`[data-qsys-allow-group="${c}"] button[aria-expanded]`)?.getAttribute("aria-expanded");
    // A group outside the chip, opened first.
    await click(document.querySelector('[data-qsys-allow-group="Interface_3"] button[aria-expanded]')!);
    await click(chip("MA Distribution"));
    await click(screen.getByRole("button", { name: "Open all" }));
    assert.equal(expanded("MA_Dist_Mixer"), "true");
    await click(chip("All"));
    assert.equal(expanded("Interface_3"), "true", "Open all under a chip closed a group outside it");
    assert.equal(expanded("Mixer_8x8_10"), "false", "Open all under a chip opened a group outside it");
    await click(chip("MA Distribution"));
    await click(screen.getByRole("button", { name: "Close all" }));
    await click(chip("All"));
    assert.equal(expanded("Interface_3"), "true", "Close all under a chip closed a group outside it");
    assert.equal(expanded("MA_Dist_Mixer"), "false");
  });

  test("under a chip and a search, Open all and Close all leave the groups outside the chip as they were", async () => {
    seed([MA, FOYER]);
    await open("/qsys/manage");
    const expanded = (c: string) => document.querySelector(`[data-qsys-allow-group="${c}"] button[aria-expanded]`)?.getAttribute("aria-expanded");
    act(() => {
      fireEvent.change(screen.getByLabelText("Find a component or control"), { target: { value: "gain" } });
    });
    await wait(20);
    // Every group is open for the search; close one outside the chip.
    await click(document.querySelector('[data-qsys-allow-group="Interface_3"] button[aria-expanded]')!);
    assert.equal(expanded("Interface_3"), "false");
    for (const name of ["Open all", "Close all"]) {
      await click(chip("MA Distribution"));
      await click(screen.getByRole("button", { name }));
      await click(chip("All"));
      assert.equal(expanded("Interface_3"), "false", `${name} under a chip and a search reopened a group outside it`);
    }
    assert.equal(expanded("MA_Dist_Mixer"), "false", "Close all did not close the chip's groups");
  });

  test("adding a control to a component outside the chosen chip shows All, so the new row is seen", async () => {
    seed([MA, FOYER]);
    await open("/qsys/manage");
    await click(chip("MA Distribution"));
    await click(screen.getByRole("button", { name: "Add a control" }));
    await wait(40);
    // The browser's own chips are All here: its key is not the allowlist's.
    await click(document.querySelector(`[data-qsys-component="${MIX}"]`)!);
    await click(document.querySelector('[data-qsys-control="output.1.gain"]')!);
    assert.ok(shown().includes(MIX), "the added control's component is hidden by the chip");
    assert.ok(chips().includes("All 7 *"), chips().join(", "));
    // One added inside the chosen group keeps the chip.
    await click(chip("MA Distribution"));
    server.catalog.components.find((c) => c.name === "MA_Dist_Mixer")!.controls.push({ Name: "mute", Type: "Boolean" } as never);
    await click(screen.getByRole("button", { name: "Add a control" }));
    await wait(40);
    await click(document.querySelector('[data-qsys-component="MA_Dist_Mixer"]')!);
    await click(document.querySelector('[data-qsys-control="mute"]')!);
    assert.ok(chips().includes("MA Distribution 2 *"), chips().join(", "));
  });

  test("what a group takes says why it is not known: no Core, being read, or a read that failed", async () => {
    seed([MA]);
    server.status = { ...server.status, connected: false, state: "offline" };
    await open("/qsys/manage");
    const members = () => text(document.querySelector('[data-qsys-group="MA Distribution"] [data-qsys-group-members]'));
    assert.equal(members(), "Connect a Core to see which components it takes");
    await type("Code Name prefix", "MA_");
    assert.equal(text(document.querySelector("[data-qsys-group-preview]")), "Connect a Core to see which components it takes.");
    cleanup();
    server.status = { ...server.status, connected: true, state: "connected" };
    server.failReads = ["/api/qsys/catalog"];
    await open("/qsys/manage");
    assert.equal(members(), "The Core's components could not be read; see /log");
  });
});
