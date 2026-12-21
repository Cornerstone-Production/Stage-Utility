// Mounting the hook N times must cost ONE hydrate, not N.
//
// A nine-tile producer wall mounted nine copies of this hook, each fetching the
// whole StageState and keeping its own copy to re-render on every broadcast.
// Nothing was broken by it, which is why it survived — it is a cost that only
// shows up as a slow Pi.
//
// Rendered rather than reasoned about, because the thing under test is what a
// mount COSTS, and a mount is the only way to find out. The observable is the
// url list the fetch stub records: the hook's hydrate is `stage:getState`, which
// api.ts maps to GET /api/state, so a per-consumer fetch shows up as three urls
// where one belongs.
//
// The counts are EXACT, never a floor. "fewer than three" would go on passing
// the day a fourth consumer added its own fetch, which is how this started.

import { strict as assert } from "node:assert";
import { after, afterEach, beforeEach, describe, test } from "node:test";

import { eventually, installDom, settle, resetClientCaches } from "../test-dom.js";
import { captureClientLog } from "../test-log-capture.js";

const teardown = installDom();

/**
 * An EventSource that connects to nothing but remembers who is listening.
 *
 * api.ts subscribes by `es.addEventListener(channel, handler)`, so keeping the
 * handlers here is what lets `emitStateChanged` deliver a broadcast exactly the
 * way the server would. `CLOSED` is a static on the real class and api.ts reads
 * it off the global, so the stub has to carry it too.
 */
const listeners = new Map<string, Set<(e: { data: string }) => void>>();
class StubEventSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  readyState = 1;
  onopen: unknown = null;
  onerror: unknown = null;
  onmessage: unknown = null;
  addEventListener(channel: string, handler: (e: { data: string }) => void): void {
    let set = listeners.get(channel);
    if (!set) {
      set = new Set();
      listeners.set(channel, set);
    }
    set.add(handler);
  }
  removeEventListener(channel: string, handler: (e: { data: string }) => void): void {
    listeners.get(channel)?.delete(handler);
  }
  close(): void {
    this.readyState = 2;
  }
}
(globalThis as unknown as { EventSource: unknown }).EventSource = StubEventSource;

/** Enough of a StageState for a consumer to render something identifiable. */
const BASE = {
  appName: "Stage",
  accentColor: null,
  hourCycle: "12h",
  slotsByView: {},
  slotsByLayoutObject: {},
} as unknown as StageState;

/**
 * Every url the renderer asked for, in order.
 *
 * The hydrate is the only request either consumer makes on its own; the SSE
 * channel report (`/api/events/subscribe`) is debounced past the end of a case
 * and matches neither filter below in any event.
 */
const requests: string[] = [];
(globalThis as unknown as { fetch: unknown }).fetch = async (input: unknown) => {
  const url = String(input);
  requests.push(url);
  const body = url.includes("/api/state") ? BASE : {};
  return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
};

const { render, screen, cleanup, act } = await import("@testing-library/react");
const React = (await import("react")).default;
const { reloadStageState, shareStageState, useStageState } = await import("./use-stage-state.js");
const { QueryClient } = await import("@tanstack/react-query");
const { __resetForTests: __resetFavicon, STOCK_FAVICON, STOCK_FAVICON_TYPE } = await import("../lib/apply-favicon.js");

/** Deliver a `stage:state-changed` frame to whatever subscribed to it. */
function emitStateChanged(next: unknown): void {
  const frame = { data: JSON.stringify(next) };
  for (const handler of [...(listeners.get("stage:state-changed") ?? [])]) handler(frame);
}

function Consumer(): React.ReactElement {
  const { state, isLoading } = useStageState();
  return React.createElement(
    "div",
    { "data-testid": "app-name" },
    state ? state.appName : isLoading ? "loading" : "",
  );
}

const OneConsumer = () => React.createElement(Consumer);
const ThreeConsumers = () =>
  React.createElement(
    "div",
    null,
    React.createElement(Consumer),
    React.createElement(Consumer),
    React.createElement(Consumer),
  );

after(async () => {
  await settle();
  teardown();
});
beforeEach(async () => {
  cleanup();
  // The state cache is module-level by design, and api.ts replays the last frame
  // of a hydrated channel to a late subscriber; both outlive a case, so a case
  // would inherit the previous one's state and pass or fail on test ORDER.
  await resetClientCaches();
  listeners.clear();
  requests.length = 0;
});
afterEach(async () => {
  cleanup();
  await settle();
});

describe("the state is fetched once for everyone", () => {
  test("three mounts make ONE request", async () => {
    // Not "fewer than three" — exactly one. A floor would go on passing if a
    // fourth consumer added its own fetch, which is how this started.
    requests.length = 0;
    render(React.createElement(ThreeConsumers));
    await settle();
    const hydrates = requests.filter((u) => u.includes("stage") || u.includes("state"));
    assert.equal(hydrates.length, 1, `hydrated ${hydrates.length} times for 3 consumers`);
  });

  test("a later mount gets the state already held, without refetching", async () => {
    requests.length = 0;
    const first = render(React.createElement(OneConsumer));
    await settle();
    // Not `after`: that is node:test's own `after`, imported at the top of this
    // file. Harmless while the only after() call sits outside this body, and a
    // trap the moment somebody adds a per-case teardown here.
    const before = requests.length;
    render(React.createElement(OneConsumer));
    await settle();
    assert.equal(requests.length, before, "a second consumer refetched what was already in hand");
    first.unmount();
  });

  test("a later mount is not stuck loading — the state is already there", async () => {
    // The reason `isLoading` cannot simply be per-consumer: for a tile that
    // mounts into a wall that hydrated minutes ago, the state IS in hand, so
    // starting it at `true` would flash a loading state on every new tile.
    render(React.createElement(OneConsumer));
    await settle();
    function LateConsumer(): React.ReactElement {
      const { isLoading } = useStageState();
      return React.createElement("div", { "data-testid": "late" }, isLoading ? "loading" : "ready");
    }
    // Asserted on the DOM BEFORE anything is allowed to settle. A per-consumer
    // hook starts at `true` and only clears when its own fetch resolves a
    // macrotask later, so this is the tick at which the flash is visible.
    render(React.createElement(LateConsumer));
    assert.equal(
      screen.getByTestId("late").textContent,
      "ready",
      "a tile mounting after hydrate flashed a loading state",
    );
  });

  test("every consumer sees a broadcast", async () => {
    // The point of sharing is that it stays correct. One consumer updating
    // while another shows stale state is worse than the duplicate fetches.
    render(React.createElement(ThreeConsumers));
    await settle();
    act(() => {
      emitStateChanged({ ...BASE, appName: "Changed" });
    });
    const nodes = screen.getAllByTestId("app-name");
    assert.equal(nodes.length, 3, `expected 3 consumers, found ${nodes.length}`);
    for (const node of nodes) {
      assert.equal(node.textContent, "Changed", "a consumer missed the broadcast");
    }
  });

  test("reads the state again when the public page's Worker names it as removed, and not for any other doc", async () => {
    // `publish:docs` names a doc that is also a frame only when it was removed. A state frame cannot say "nothing",
    // so the state is read again, and the page does not go on showing the last one.
    render(React.createElement(OneConsumer));
    await settle();
    assert.equal(requests.filter((u) => u.includes("/api/state")).length, 1);
    const say = (keys: string[]) => {
      for (const handler of [...(listeners.get("publish:docs") ?? [])]) handler({ data: JSON.stringify({ keys }) });
    };
    act(() => say(["servicecue-layouts", "rundown-100"]));
    await settle();
    assert.equal(requests.filter((u) => u.includes("/api/state")).length, 1, "a doc that is not the state read the state again");
    act(() => say(["state"]));
    await settle();
    assert.equal(requests.filter((u) => u.includes("/api/state")).length, 2, "the removed state was not read again");
  });

  test("unmounting one consumer does not blind the others", async () => {
    const a = render(React.createElement(OneConsumer));
    const b = render(React.createElement(OneConsumer));
    await settle();
    a.unmount();
    act(() => {
      emitStateChanged({ ...BASE, appName: "Still live" });
    });
    assert.equal(screen.getByTestId("app-name").textContent, "Still live");
    b.unmount();
  });

});

/**
 * `--brand-accent` is ONE variable on the document root, and every consumer of
 * this hook used to push to it from its own copy of the state. Every one starts
 * null, and applyAccentVar(undefined) REMOVES the override — so a component
 * mounting mid-session tore the accent off the whole page until its own fetch
 * came back. Opening a colour picker did exactly that: the panel's saved-colours
 * list calls this hook, so the click that opened it flashed every accent-coloured
 * thing on the page.
 *
 * Read off the document rather than out of the source, because the source is
 * what changed: the rule survives a rewrite, a regex over one implementation
 * does not.
 */
describe("the brand accent", () => {
  const accent = () => document.documentElement.style.getPropertyValue("--brand-accent");
  const seedAccent = () => document.documentElement.style.setProperty("--brand-accent", "#3b82f6");

  test("is not cleared by a consumer that has not hydrated", () => {
    seedAccent();
    // No settle: this is the window the bug lived in — mounted, state still null.
    render(React.createElement(OneConsumer));
    assert.equal(accent(), "#3b82f6", "an un-hydrated consumer stripped the accent off the page");
  });

  test("but a hydrated null accent still clears it — that is a real choice", async () => {
    seedAccent();
    render(React.createElement(OneConsumer));
    await settle(); // BASE.accentColor is null: the operator picked no brand colour.
    await eventually(() => assert.equal(accent(), "", "an operator's 'no accent' was ignored"));
  });

  test("a hydrated colour is applied", async () => {
    document.documentElement.style.removeProperty("--brand-accent");
    render(React.createElement(OneConsumer));
    await settle();
    act(() => {
      emitStateChanged({ ...BASE, accentColor: "#112233" });
    });
    assert.equal(accent(), "#112233", "the branding colour never reached the page");
  });
});

/**
 * The browser tab icon follows Branding → Logo on every surface, because every
 * surface adopts its StageState here. Driven through the real hook and a real
 * broadcast, and read off the `<link>` rather than out of the source.
 */
describe("the tab icon", () => {
  const LOGO = "/branding-images/0123abcd.png";
  const link = () => document.head.querySelector<HTMLLinkElement>('link[rel="icon"]');
  const href = () => link()?.getAttribute("href");

  beforeEach(() => {
    __resetFavicon();
    link()?.remove();
    const el = document.createElement("link");
    el.setAttribute("rel", "icon");
    el.setAttribute("type", STOCK_FAVICON_TYPE);
    el.setAttribute("href", STOCK_FAVICON);
    document.head.appendChild(el);
  });

  test("is not touched by a consumer that has not hydrated", () => {
    link()?.setAttribute("href", LOGO);
    render(React.createElement(OneConsumer)); // no settle: state still null
    assert.equal(href(), LOGO, "an un-hydrated consumer reset the tab icon");
  });

  test("a hydrated logo becomes the tab icon, and clearing it restores the stock icon", async () => {
    render(React.createElement(OneConsumer));
    await settle();
    assert.equal(href(), STOCK_FAVICON, "no logo should leave the stock icon");

    act(() => {
      emitStateChanged({ ...BASE, appLogo: LOGO });
    });
    assert.equal(href(), LOGO, "the uploaded logo never reached the tab icon");
    assert.equal(link()?.hasAttribute("type"), false, "a stale type was left on a custom icon");

    act(() => {
      emitStateChanged({ ...BASE, appLogo: null });
    });
    assert.equal(href(), STOCK_FAVICON, "removing the logo left the old one in the tab");
    assert.equal(link()?.getAttribute("type"), STOCK_FAVICON_TYPE);
  });

  test("a custom icon in the state wins over the logo, with its own tab background, and removing it brings the logo back", async () => {
    // The hook has to hand the art and the TAB background to applyFavicon: a helper
    // that is right in isolation and never given the fields leaves the tab on the logo.
    const ART = "/branding-images/feedbeef.png";
    const drawn: string[] = [];
    __resetFavicon(async (src, ink, background) => {
      drawn.push(`${src} ${ink} ${background}`);
      return "data:image/png;base64,ICONTAB";
    });
    render(React.createElement(OneConsumer));
    await settle();
    act(() => {
      emitStateChanged({ ...BASE, appLogo: LOGO, appLogoMonochrome: false, appIconArt: ART, appIconTabBackground: "#ffffff" });
    });
    await settle();
    await eventually(() => assert.equal(href(), "data:image/png;base64,ICONTAB", "the custom icon never reached the tab"));
    assert.deepEqual(drawn, [`${ART} null #ffffff`], "the tab's background, not the home screen's, is what it is drawn on");
    act(() => {
      emitStateChanged({ ...BASE, appLogo: LOGO, appLogoMonochrome: false, appIconArt: null });
    });
    await eventually(() => assert.equal(href(), LOGO, "removing the icon left it in the tab"));
    __resetFavicon();
  });

  test("Recolor on tints the tab icon, Recolor off leaves the logo as uploaded", async () => {
    // The flag has to travel from the broadcast to applyFavicon: this is the
    // test that the hook passes `appLogoMonochrome` at all.
    const asked: string[] = [];
    __resetFavicon(async (logo, ink) => {
      asked.push(`${logo} ${ink}`);
      return "data:image/png;base64,TINTED";
    });
    render(React.createElement(OneConsumer));
    await settle();
    act(() => {
      emitStateChanged({ ...BASE, appLogo: LOGO, appLogoMonochrome: true });
    });
    await settle();
    await eventually(() => assert.equal(href(), "data:image/png;base64,TINTED", "Recolor on never reached the tab icon"));
    await eventually(() => assert.deepEqual(asked, [`${LOGO} #161b22`]));

    act(() => {
      emitStateChanged({ ...BASE, appLogo: LOGO, appLogoMonochrome: false });
    });
    await settle();
    await eventually(() => assert.equal(href(), LOGO, "Recolor off still showed the tinted icon"));
    __resetFavicon();
  });
});

describe("a failed hydrate", () => {
  test("is reported, not left silently blank", async () => {
    // A shared cache that never retries and never says anything would leave
    // every surface on the wall permanently empty with no explanation.
    const realFetch = (globalThis as unknown as { fetch: unknown }).fetch;
    (globalThis as unknown as { fetch: unknown }).fetch = async () => {
      throw new Error("no server");
    };
    function ErrorConsumer(): React.ReactElement {
      const { error, isLoading } = useStageState();
      return React.createElement(
        "div",
        { "data-testid": "err" },
        isLoading ? "loading" : (error ?? "ok"),
      );
    }
    const log = captureClientLog();
    render(React.createElement(ErrorConsumer));
    await settle();
    try {
      await eventually(() => {
        const seen = screen.getByTestId("err").textContent ?? "";
        assert.ok(seen.includes("no server"), `error never reached the consumer (${seen})`);
      });
      await eventually(() => assert.ok(log.lines.some((l) => l.tag === "stage" && l.message === "could not read the stage state: no server"), `not on /log: ${JSON.stringify(log.lines)}`));
    } finally {
      log.restore();
      (globalThis as unknown as { fetch: unknown }).fetch = realFetch;
    }
  });

  test("does NOT blank a broadcast that beat it", async () => {
    // The wall-blanking case. api.ts replays the hello-burst frame of a hydrated
    // channel to a late subscriber, so the broadcast arriving BEFORE the read
    // resolves is the normal page load, not the rare one. The read then rejects
    // (a 15s cap on a loaded Pi, a 5xx, a wifi blip) and the catch used to stamp
    // `error` over state that is already correct — and resolveScreen() checks
    // `error` before `state`, so every routed screen drew "Could not load stage
    // state" while holding the truth, with nothing to clear it.
    //
    // Driven by holding the hydrate open rather than by timing, so the ordering
    // under test is the one asserted rather than whatever the event loop chose.
    const realFetch = (globalThis as unknown as { fetch: unknown }).fetch;
    let failHydrate!: (err: unknown) => void;
    (globalThis as unknown as { fetch: unknown }).fetch = async (input: unknown) => {
      if (String(input).includes("/api/state")) {
        return new Promise((_resolve, reject) => {
          failHydrate = reject;
        });
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => "{}" };
    };
    function Watcher(): React.ReactElement {
      const { state, error, isLoading } = useStageState();
      return React.createElement(
        "div",
        { "data-testid": "watch" },
        error ? `error:${error}` : state ? state.appName : isLoading ? "loading" : "",
      );
    }
    const log = captureClientLog();
    render(React.createElement(Watcher));
    await settle(); // subscribed, hydrate still in flight

    act(() => {
      emitStateChanged({ ...BASE, appName: "Live" });
    });
    assert.equal(screen.getByTestId("watch").textContent, "Live", "the broadcast never landed");

    await act(async () => {
      failHydrate(new Error("wifi blip"));
      await new Promise((r) => setTimeout(r, 0));
    });
    log.restore();
    (globalThis as unknown as { fetch: unknown }).fetch = realFetch;
    await eventually(() => assert.ok(log.lines.some((l) => l.tag === "stage" && l.message.includes("keeping the newer broadcast") && l.message.endsWith("wifi blip")), `not on /log: ${JSON.stringify(log.lines)}`));

    assert.equal(
      screen.getByTestId("watch").textContent,
      "Live",
      "a failed hydrate blanked live state — every routed screen now draws 'Could not load stage state'",
    );
  });

  test("a re-read a write asked for leaves the state it had on screen, and says so on /log", async () => {
    // reloadStageState is how a write that changed what the page should hold
    // (a screen made, a layout conflict discarded, Planning Center connecting)
    // asks for a fresh copy. Failing, it must not blank a console that has one.
    function Watcher(): React.ReactElement {
      const { state, error } = useStageState();
      return React.createElement("div", { "data-testid": "reread" }, error ? `error:${error}` : (state?.appName ?? ""));
    }
    render(React.createElement(Watcher));
    await eventually(() => assert.equal(screen.getByTestId("reread").textContent, "Stage"));
    const realFetch = (globalThis as unknown as { fetch: unknown }).fetch;
    const logged: string[] = [];
    (globalThis as unknown as { fetch: unknown }).fetch = async (input: unknown, init?: { body?: string }) => {
      if (String(input).includes("/api/log/client")) logged.push(String(init?.body ?? ""));
      if (String(input).includes("/api/state")) throw new Error("wifi blip");
      return { ok: true, status: 200, json: async () => ({}), text: async () => "{}" };
    };
    try {
      let landed: boolean | undefined;
      await act(async () => {
        landed = await reloadStageState();
      });
      assert.equal(landed, false, "a failed re-read told its caller it landed");
      assert.equal(screen.getByTestId("reread").textContent, "Stage", "a failed re-read blanked the state the page had");
      await eventually(() => assert.ok(logged.some((l) => l.includes("could not read the stage state again")), `not on /log: ${logged.join(" | ")}`));
    } finally {
      (globalThis as unknown as { fetch: unknown }).fetch = realFetch;
    }
  });
});

describe("a re-read a write asks for", () => {
  test("reads after the write, not by joining a read that started before it", async () => {
    // A write that changed what the page should hold asks for a fresh copy. A read
    // already out started before the write, so its answer can be the state from
    // before it: the re-read waits for it and then reads again.
    const realFetch = (globalThis as unknown as { fetch: unknown }).fetch;
    const answers: ((body: unknown) => void)[] = [];
    (globalThis as unknown as { fetch: unknown }).fetch = (input: unknown) => {
      if (!String(input).includes("/api/state")) return Promise.resolve({ ok: true, status: 200, json: async () => ({}), text: async () => "{}" });
      return new Promise((resolve) => answers.push((body) => resolve({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) })));
    };
    try {
      render(React.createElement(OneConsumer));
      await settle();
      assert.equal(answers.length, 1, "the first read is out");
      let done = false;
      const reread = reloadStageState().then(() => (done = true));
      // The write lands now; the read that went out before it answers with the state before it.
      await act(async () => {
        answers[0]!({ ...BASE, appName: "Before the write" });
        await settle();
      });
      assert.equal(done, false, "the re-read resolved on a read that started before the write");
      await eventually(() => assert.equal(answers.length, 2, "no read went out after the write"));
      await act(async () => {
        answers[1]!({ ...BASE, appName: "After the write" });
        await reread;
      });
      assert.equal(screen.getByTestId("app-name").textContent, "After the write");
    } finally {
      (globalThis as unknown as { fetch: unknown }).fetch = realFetch;
    }
  });
});

describe("a telemetry push", () => {
  test("moves the slots without re-applying the page's settings", async () => {
    // slots:devices arrives several times a second while mics are live; the accent,
    // the clock and the tab icon are read off the rest of the state and are not
    // re-applied for it.
    const SLOT = { id: "slot-1", name: "Lead vocal", device: null };
    const realFetch = (globalThis as unknown as { fetch: unknown }).fetch;
    const withSlot = { ...BASE, accentColor: "#336699", slotsByView: { v1: [SLOT] } };
    (globalThis as unknown as { fetch: unknown }).fetch = async (input: unknown) => {
      const body = String(input).includes("/api/state") ? withSlot : {};
      return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
    };
    function SlotWatcher(): React.ReactElement {
      const { state } = useStageState();
      const device = (state?.slotsByView?.v1?.[0] as { device?: { battery?: number } | null } | undefined)?.device;
      return React.createElement("div", { "data-testid": "battery" }, String(device?.battery ?? "none"));
    }
    try {
      render(React.createElement(SlotWatcher));
      await eventually(() => assert.equal(document.documentElement.style.getPropertyValue("--brand-accent"), "#336699"));
      // Something else set the accent since (the picker's live preview does): a re-apply would undo it.
      document.documentElement.style.setProperty("--brand-accent", "#aa0000");
      act(() => {
        const frame = { data: JSON.stringify({ "slot-1": { battery: 42 } }) };
        for (const handler of [...(listeners.get("slots:devices") ?? [])]) handler(frame);
      });
      assert.equal(screen.getByTestId("battery").textContent, "42", "the telemetry did not reach the slot");
      assert.equal(document.documentElement.style.getPropertyValue("--brand-accent"), "#aa0000", "a telemetry push re-applied the page's settings");
    } finally {
      (globalThis as unknown as { fetch: unknown }).fetch = realFetch;
      document.documentElement.style.removeProperty("--brand-accent");
    }
  });
});

describe("the state is kept in a query cache", () => {
  test("a write to the page's cache reaches every consumer at once, and the store's pushes land in it", async () => {
    // The operator app hands its client over (router.tsx), so an optimistic
    // write there is what the sidebar reads, not a second copy that waits for
    // the push.
    const client = new QueryClient();
    shareStageState(client);
    render(React.createElement(ThreeConsumers));
    await eventually(() => assert.equal(screen.getAllByTestId("app-name")[0]?.textContent, "Stage"));
    act(() => {
      client.setQueryData(["stage:getState"], { ...BASE, appName: "Patched" });
    });
    assert.deepEqual(screen.getAllByTestId("app-name").map((n) => n.textContent), ["Patched", "Patched", "Patched"]);
    act(() => {
      emitStateChanged({ ...BASE, appName: "Pushed" });
    });
    assert.equal(client.getQueryData<StageState>(["stage:getState"])?.appName, "Pushed");
    client.clear();
  });
});
