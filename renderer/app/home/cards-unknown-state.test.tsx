// A Home card that has not heard back yet must not claim a false state.
//
// useObsStatus/useReaperStatus/useSplStatus/useScoresStatus all return
// `{ value, known }`, and RecordingCard/SplCard/ScoresCard (cards.tsx) and
// ScreensCard (readiness.ts's onlineKnown) gate their negative claims on
// `known` — see use-status-channel.ts's own header for why `value === null`
// cannot carry this on its own. Before this fix these cards read `null` the
// same way whether that meant "not yet known" or "genuinely disconnected",
// which is what made Home's cards claim "Offline" and "one or more offline"
// on the strength of nothing but their own unset default.
//
// Driven through the real cards with a fake network whose read never answers —
// the honest shape of "the read is still in flight" — and, separately, one
// that resolves to a real disconnected answer, to prove the card corrects
// itself rather than staying on the placeholder forever.

import { strict as assert } from "node:assert";
import { after, afterEach, test, type TestContext } from "node:test";

import { eventually, installRenderDom, settle, unmountAndTeardown } from "../../test-dom.js";
import { fakeNetwork } from "@main/services/fixtures/fake-network";
import { idleReads } from "../../test-fixtures/idle-reads.js";

const teardown = installRenderDom();

const { render, cleanup } = await import("@testing-library/react");
const React = await import("react");
const { RecordingCard, StreamingCard, SplCard, ScreensCard, ScoresCard } = await import("./cards.js");
const { RouterContextProvider, createRootRoute, createRouter, createMemoryHistory } = await import("@tanstack/react-router");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(() => cleanup());

// ScreensCard's "Screens" reading is a router Link (to="/screens"), which
// needs a router in context — the same setup recent-services-reads.test.tsx
// uses for RecentServicesCard's "Open History" link.
const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory({ initialEntries: ["/"] }) });
await router.load();
function withRouter(el: React.ReactElement) {
  return React.createElement(RouterContextProvider as never, { router }, el);
}

/** Never settles — the read genuinely still in flight, never failed either. */
function pending(): Promise<never> {
  return new Promise(() => {});
}

async function mount(el: React.ReactElement) {
  const view = render(el);
  await settle();
  return view;
}

/** The reads a Recording card opens, and the ones a Streaming card opens. */
const RECORDING = ["GET /api/obs/status", "GET /api/reaper/status"] as const;
const STREAMING = ["GET /api/resi/status", "GET /api/youtube/status", "GET /api/obs/status"] as const;

/** Every read in `reads` answers "not connected", except the one named in `held`, which never settles. */
function statusReads(t: TestContext, reads: readonly (typeof RECORDING | typeof STREAMING)[number][], held: () => string | undefined = () => undefined) {
  const answers = idleReads(...reads);
  return fakeNetwork(
    Object.fromEntries(Object.entries(answers).map(([route, answer]) => [route, () => (route === held() ? pending() : answer)])),
    t,
  );
}

test("RecordingCard: unresolved reads render the placeholder, not Offline", async (t) => {
  fakeNetwork(Object.fromEntries(RECORDING.map((route) => [route, pending])), t);
  const { container } = await mount(
    React.createElement(RecordingCard, { now: Date.now() }),
  );
  const text = container.textContent ?? "";
  assert.ok(!/Offline/.test(text), `unresolved reads must not claim Offline — got ${JSON.stringify(text)}`);
  assert.ok(!/no recorder connected/.test(text), `unresolved reads must not name a reason — got ${JSON.stringify(text)}`);
  assert.match(text, /—/, "expected the placeholder dash while unknown");
});

test("RecordingCard: once both reads answer disconnected, it correctly says Offline", async (t) => {
  statusReads(t, RECORDING);
  const { container } = await mount(
    React.createElement(RecordingCard, { now: Date.now() }),
  );
  await eventually(() => {
    const text = container.textContent ?? "";
    assert.match(text, /Offline/, "a settled, genuinely disconnected answer must still read Offline");
    assert.match(text, /no recorder connected/);
  });
});

// A card named for one source waits for that source only, captioned with its name.
const WAITS: { card: "RecordingCard" | "StreamingCard"; prop: "recorder" | "platform"; named: string; other: string }[] = [
  { card: "RecordingCard", prop: "recorder", named: "OBS", other: "GET /api/reaper/status" },
  { card: "RecordingCard", prop: "recorder", named: "REAPER", other: "GET /api/obs/status" },
  { card: "StreamingCard", prop: "platform", named: "Resi", other: "GET /api/youtube/status" },
  { card: "StreamingCard", prop: "platform", named: "YouTube", other: "GET /api/obs/status" },
  { card: "StreamingCard", prop: "platform", named: "OBS", other: "GET /api/resi/status" },
];
// "any" waits for every source, and is captioned "Recording" / "Streaming".
const ANY: { card: "RecordingCard" | "StreamingCard"; caption: string; routes: readonly (typeof RECORDING | typeof STREAMING)[number][] }[] = [
  { card: "RecordingCard", caption: "Recording", routes: RECORDING },
  { card: "StreamingCard", caption: "Streaming", routes: STREAMING },
];
const ROUTE_OF: Record<string, string> = { OBS: "GET /api/obs/status", REAPER: "GET /api/reaper/status", Resi: "GET /api/resi/status", YouTube: "GET /api/youtube/status" };
const cardOf = (name: string) => (name === "RecordingCard" ? RecordingCard : StreamingCard);
const readsOf = (card: string) => (card === "RecordingCard" ? RECORDING : STREAMING);

for (const w of WAITS) {
  test(`${w.card} for ${w.named}: answers once ${w.named} has, whatever the other sources are doing`, async (t) => {
    statusReads(t, readsOf(w.card), () => w.other);
    const { container } = await mount(React.createElement(cardOf(w.card) as never, { [w.prop]: w.named, now: Date.now() }));
    await eventually(() => {
      const text = container.textContent ?? "";
      assert.match(text, /Offline/);
      assert.ok(text.includes(w.named), `caption should name ${w.named}: ${JSON.stringify(text)}`);
    });
  });

  test(`${w.card} for ${w.named}: shows the placeholder, captioned ${w.named}, while ${w.named} has not answered`, async (t) => {
    statusReads(t, readsOf(w.card), () => ROUTE_OF[w.named]);
    const { container } = await mount(React.createElement(cardOf(w.card) as never, { [w.prop]: w.named, now: Date.now() }));
    await settle({ turns: 3 });
    const text = container.textContent ?? "";
    assert.match(text, /—/);
    assert.ok(text.includes(w.named), `caption should name ${w.named}: ${JSON.stringify(text)}`);
    assert.ok(!/Offline/.test(text), `must not claim Offline before ${w.named} answers: ${JSON.stringify(text)}`);
  });
}

for (const a of ANY) {
  test(`${a.card} for any: waits for every source, captioned ${a.caption}, while one has not answered`, async (t) => {
    const answers = idleReads(...a.routes);
    let held: string | undefined;
    let release = () => {};
    fakeNetwork(
      Object.fromEntries(
        Object.entries(answers).map(([route, answer]) => [
          route,
          () => (route === held ? new Promise((resolve) => { release = () => resolve(answer); }) : answer),
        ]),
      ),
      t,
    );
    for (const route of a.routes) {
      held = route;
      const { container } = await mount(React.createElement(cardOf(a.card) as never, { now: Date.now() }));
      await settle({ turns: 3 });
      const text = container.textContent ?? "";
      assert.match(text, /—/, `${route} pending: ${JSON.stringify(text)}`);
      assert.ok(text.includes(a.caption), `caption should read ${a.caption}: ${JSON.stringify(text)}`);
      assert.ok(!/Offline/.test(text), `${route} pending, must not claim Offline: ${JSON.stringify(text)}`);
      cleanup();
      // Answered before the next round: the app joins a read still on its way, and that round
      // would wait for this source as well as its own.
      release();
      await settle();
    }
  });
}

test("SplCard: an unresolved read renders the placeholder, not Smaart offline", async (t) => {
  fakeNetwork({ "GET /api/spl/metrics": pending }, t);
  const { container } = await mount(React.createElement(SplCard, {}));
  const text = container.textContent ?? "";
  assert.ok(!/offline/i.test(text), `unresolved SPL read must not claim offline — got ${JSON.stringify(text)}`);
  assert.match(text, /—/);
});

test("ScoresCard: an unresolved read renders the placeholder, not No teams followed", async (t) => {
  fakeNetwork({ "GET /api/scores/status": pending }, t);
  const { container } = await mount(React.createElement(ScoresCard, {}));
  const text = container.textContent ?? "";
  assert.ok(!/No teams followed/.test(text), `unresolved scores read must not claim no teams are followed — got ${JSON.stringify(text)}`);
  assert.match(text, /—/);
});

test("ScoresCard: once the read answers no teams followed, it correctly says so", async (t) => {
  fakeNetwork(idleReads("GET /api/scores/status"), t);
  const { container } = await mount(React.createElement(ScoresCard, {}));
  await eventually(() =>
    assert.match(container.textContent ?? "", /No teams followed/, "a settled, genuinely unconnected answer must still say so"),
  );
});

test("ScreensCard: unknown presence renders the placeholder count, not a false offline claim", () => {
  const outputs = [
    { id: "d1", name: "Lobby", viewId: "v1" },
    { id: "d2", name: "Foyer", viewId: "v1" },
  ] as unknown as Output[];
  const { container } = render(
    withRouter(React.createElement(ScreensCard, { outputs, onlineOutputIds: [], onlineKnown: false })),
  );
  const text = container.textContent ?? "";
  assert.ok(!/one or more offline/.test(text), `unknown presence must not claim screens are offline — got ${JSON.stringify(text)}`);
  assert.match(text, /—\/2/, "expected the placeholder count while presence is unknown");
});

test("ScreensCard: control — the same empty set, once known, is a real failure", () => {
  const outputs = [
    { id: "d1", name: "Lobby", viewId: "v1" },
    { id: "d2", name: "Foyer", viewId: "v1" },
  ] as unknown as Output[];
  const { container } = render(
    withRouter(React.createElement(ScreensCard, { outputs, onlineOutputIds: [], onlineKnown: true })),
  );
  const text = container.textContent ?? "";
  assert.match(text, /one or more offline/, "a settled empty presence must still fail");
  assert.match(text, /0\/2/);
});
