// test-dom.ts — a DOM for component tests.
//
// The usual way to do this is the `global-jsdom` package, which is a thin
// wrapper around what follows. It is not used here because it pins
// `jsdom >=29 <30` as a peer, so adding it would have held jsdom a major
// version back — and the alternative, forcing the install past the conflict, is
// exactly the kind of workaround this project does not take. Twelve lines is a
// cheaper price than a dependency that dictates another dependency's version.
//
//   const teardown = installDom();
//   ...
//   teardown();

import { registerHooks } from "node:module";
import { beforeEach } from "node:test";
import { format } from "node:util";

import { act } from "react";
import { JSDOM } from "jsdom";

import type { WatchingMethod } from "../main/services/fixtures/console-record.js";
import { nameElementsInFailures } from "./test-fixtures/element-asserts.js";

// A failing assert on an element would otherwise print the whole page, which takes gigabytes.
nameElementsInFailures();

// The router's CLIENT build, the one Vite bundles for the browser.
// `@tanstack/router-core/isServer` picks its build by export condition, and
// plain Node matches "node" and gets the server build, where `isServer` is a
// constant `true` that no router option can override. A server router commits
// no navigation at all: `router.navigate()` resolves having changed neither the
// history nor `router.state.location`, so a test that clicks and then reads the
// URL sees nothing, and passes or fails for a reason no browser shares. Here at
// module scope, not in installDom(), so it is in place before any component
// import can load the router; a file must import this module before anything
// that reaches the router.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier !== "@tanstack/router-core/isServer") return nextResolve(specifier, context);
    return nextResolve(specifier, { ...context, conditions: ["browser", ...context.conditions] });
  },
});

// The toast store is module-global, and a Toaster shows what is already in it,
// so a toast an earlier test left would appear in the next test's Toaster. Noted
// here when a file loads it, and emptied before each test (see installDom).
// Never imported from here: most DOM tests render no toast.
let toastModule: string | null = null;
registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    if (/\/renderer\/components\/ui\/toast\.(js|tsx)$/.test(resolved.url)) toastModule = resolved.url;
    return resolved;
  },
});

/** Globals a React render expects to find. */
const EXPOSED = [
  "window",
  // What the router's client build (see the hook above) reads as bare globals,
  // the way browser code may: it registers itself on `self`, and scroll
  // restoration sets `history.scrollRestoration`, listens for "pagehide",
  // snapshots `scrollX`/`scrollY` and calls `scrollTo`. Creating the app's
  // router throws without them.
  "self",
  "history",
  "addEventListener",
  "removeEventListener",
  "scrollX",
  "scrollY",
  "scrollTo",
  "document",
  "navigator",
  "HTMLElement",
  // Testing Library reaches for this when it fires an event, so a component
  // containing a form control — a Switch, an Input — cannot be rendered without
  // it. The failure reads "HTMLFormElement is not defined" from inside React,
  // which points nowhere near the missing global.
  "HTMLFormElement",
  "HTMLInputElement",
  "HTMLButtonElement",
  "Element",
  "Node",
  // Radix's focus scope walks the tree with document.createTreeWalker and passes
  // NodeFilter.SHOW_ELEMENT, so ANY component that opens a popover, dialog or
  // dropdown throws "NodeFilter is not defined" from inside Radix on mount —
  // again pointing nowhere near the missing global.
  "NodeFilter",
  // Radix calls the bare EventTarget's dispatchEvent on a page element, and Node's
  // refuses one that is not its own ("Value of this must be of type EventTarget").
  "EventTarget",
  "Event",
  "KeyboardEvent",
  "MouseEvent",
  "InputEvent",
  "CustomEvent",
  // Long-press context menus (context-menu-trigger.ts) are built on raw
  // Pointer Events, so any test that fires one needs jsdom's constructor —
  // Node has none of its own.
  "PointerEvent",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "MutationObserver",
  "ResizeObserver",
  // Web Storage, from jsdom rather than from Node. Node exposes these only
  // behind a flag and only on some versions, so a test that touched
  // sessionStorage passed locally and failed on CI with "sessionStorage is not
  // defined" — the same shape as the platform gaps that have bitten this repo
  // before. Taking them from jsdom makes the harness answer the same way
  // everywhere, and gives each test file a storage that the teardown discards.
  "localStorage",
  "sessionStorage",
] as const;

/** The browser APIs jsdom lacks that a test may ask installDom to stub (both opt-in; see installDom), and the page's address. */
export interface PlatformStubs {
  /** A do-nothing IntersectionObserver: nothing ever intersects. */
  intersectionObserver?: boolean;
  /** A matchMedia whose queries never match. */
  matchMedia?: boolean;
  /** The page's address, for a test of what a page opened by a given name does. */
  url?: string;
}

/** What React says when an update lands outside act(), or act() runs without the flag. */
const ACT_WARNING = /not wrapped in act|not configured to support act/;

/**
 * Install a DOM onto globalThis and return the function that removes it again.
 *
 * Tearing down matters: a leaked `document` makes a later test file behave
 * differently depending on what ran before it, which is the worst kind of flake
 * to chase.
 */
export function installDom(
  html = "<!doctype html><html><body></body></html>",
  { intersectionObserver = false, matchMedia = false, url = "http://localhost:8788/" }: PlatformStubs = {},
): () => void {
  const dom = new JSDOM(html, { pretendToBeVisual: true, url });
  beforeEach(async () => {
    if (!toastModule) return;
    const { __resetToastsForTests } = (await import(toastModule)) as typeof import("./components/ui/toast.js");
    act(() => __resetToastsForTests());
  });
  const g = globalThis as unknown as Record<string, unknown>;

  const previous = new Map<string, PropertyDescriptor | undefined>();
  const win = dom.window as unknown as Record<string, unknown>;
  // jsdom has no ResizeObserver, and a component that measures its own box —
  // every readout does — throws on mount without one. A no-op is the honest
  // stub: jsdom does no layout, so every element is 0x0 and there is nothing for
  // a real implementation to report. Tests here assert what a component RENDERS,
  // never what size it computed; a size assertion belongs in readout-size, which
  // is arithmetic and needs no DOM at all.
  if (!("ResizeObserver" in win)) {
    win.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }

  // IntersectionObserver and matchMedia are OPT-IN, unlike ResizeObserver above.
  // Production branches on their absence (`typeof IntersectionObserver ===
  // "undefined"` in lazy-preview.tsx and history-service-header.tsx, `typeof
  // window.matchMedia !== "function"` in use-media-query.ts, apply-favicon.ts and
  // reduced-motion.ts), and those absent-branches are what several tests drive. A
  // default stub would flip every one of them in every DOM test. The no-op shapes
  // are what a component that merely CONSTRUCTS one needs: nothing ever
  // intersects, and the media query never matches. A test that drives either
  // keeps its own, installed after this.
  const exposed: string[] = [...EXPOSED];
  if (intersectionObserver) {
    win.IntersectionObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    exposed.push("IntersectionObserver");
  }
  if (matchMedia) {
    win.matchMedia = (query: string) => ({
      matches: false,
      media: query,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    });
  } else {
    // jsdom 31.3 ships a matchMedia of its own. Shadow it, so the absent-branches
    // above stay what a plain DOM test drives (a prototype method survives delete).
    Object.defineProperty(win, "matchMedia", { value: undefined, configurable: true, writable: true });
  }

  // jsdom's window.scrollTo only reports "not implemented" through the virtual
  // console. The same reasoning as ResizeObserver: there is no layout, so there
  // is nothing to scroll, and the router's scroll restoration calls it on every
  // navigation.
  win.scrollTo = () => {};

  // The same for a media element's play(): jsdom plays nothing, reports "not
  // implemented" and returns no promise, and a Video widget calls it once a
  // source is attached (use-video-session.ts). Resolving is the honest stub:
  // there is no playback to refuse.
  (win.HTMLMediaElement as { prototype: { play: () => Promise<void> } }).prototype.play = () => Promise.resolve();

  for (const key of exposed) {
    // defineProperty rather than assignment: some of these — `navigator` on
    // Node 26 — are getter-only on globalThis, and a plain `g[key] = …` throws
    // "Cannot set property navigator of #<Object> which has only a getter".
    previous.set(key, Object.getOwnPropertyDescriptor(g, key));
    Object.defineProperty(g, key, {
      value: win[key],
      writable: true,
      configurable: true,
      enumerable: true,
    });
  }

  // React runs act() quietly, and warns when an update escapes one, only when
  // told it is in a test environment. Every file that installs a DOM renders
  // React into it; a file that forgot the flag read as clean while its updates
  // landed outside act, and the undrained work then ran after the DOM had gone
  // ("window is not defined"). It is set here so no file can forget it.
  const previousActFlag = Object.getOwnPropertyDescriptor(g, "IS_REACT_ACT_ENVIRONMENT");
  g.IS_REACT_ACT_ENVIRONMENT = true;

  // With the flag on, React reports an update that escaped act() with console.error
  // and nothing else, which scrolls past in a 16,000-test log. Record them, and fail
  // the file when its DOM comes down, so a new one is red instead of quiet.
  // `hears` keeps that true in a test that records the console (recordConsole).
  const realConsoleError: WatchingMethod = console.error;
  const actWarnings: string[] = [];
  const keepActWarning = (...args: unknown[]): void => {
    const message = format(...args);
    if (ACT_WARNING.test(message)) actWarnings.push(message);
  };
  const watching: WatchingMethod = (...args) => {
    keepActWarning(...args);
    realConsoleError.apply(console, args);
  };
  watching.hears = keepActWarning;
  console.error = watching;

  return () => {
    console.error = realConsoleError;
    if (previousActFlag) Object.defineProperty(g, "IS_REACT_ACT_ENVIRONMENT", previousActFlag);
    else delete g.IS_REACT_ACT_ENVIRONMENT;
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(g, key, descriptor);
      else delete g[key];
    }
    dom.window.close();
    if (actWarnings.length > 0) {
      throw new Error(`${actWarnings.length} React act warning(s) while this DOM was installed; the first: ${actWarnings[0].split("\n")[0]}`);
    }
  };
}

/**
 * installDom, plus the two things a REACT render needs on top of it.
 *
 * Three files in renderer/main opened with byte-identical copies of exactly
 * this: the act-environment flag (now installDom's), one clientHeight for every element, and a
 * do-nothing EventSource. StubEventSource alone is at eleven copies across the
 * repo. Each was correct; three copies of a correct thing is still three places
 * a platform gap has to be patched, and installDom already stubs ResizeObserver
 * for the same reason.
 *
 * What is NOT here is the network. Which routes exist and what each answers is
 * the test's own, and it writes them out as a table for fakeNetwork
 * (main/services/fixtures/fake-network.ts).
 *
 * @param clientHeight what every element reports for clientHeight. jsdom does no
 *   layout, so the real answer is 0 and a component that sizes a child by
 *   MEASURING its box gets nothing to work with. One number for every element is
 *   enough: nothing here asserts a computed size — that is readout-size's job,
 *   and it is arithmetic with no DOM at all — only that a measurement was used
 *   instead of a fraction of the canvas.
 * @param intersectionObserver, matchMedia, url the options installDom takes.
 */
export function installRenderDom({
  clientHeight,
  ...platformStubs
}: { clientHeight?: number } & PlatformStubs = {}): () => void {
  const teardown = installDom(undefined, platformStubs);
  const g = globalThis as unknown as Record<string, unknown>;

  if (clientHeight !== undefined) {
    Object.defineProperty((g.HTMLElement as { prototype: object }).prototype, "clientHeight", {
      get: () => clientHeight,
      configurable: true,
    });
  }

  // jsdom ships no EventSource, and a render reaches one: the state hooks open
  // the state stream. Left unstubbed the hook throws on mount; left real it
  // outlives the test and settles after the DOM has gone, which surfaces as the
  // FILE failing while every test in it passes.
  const hadEventSource = Object.getOwnPropertyDescriptor(g, "EventSource");
  g.EventSource = class {
    static readonly CONNECTING = 0;
    readyState = 0;
    onmessage: unknown = null;
    onerror: unknown = null;
    addEventListener(): void {}
    removeEventListener(): void {}
    close(): void {}
  };

  return () => {
    if (hadEventSource) Object.defineProperty(g, "EventSource", hadEventSource);
    else delete g.EventSource;
    teardown();
  };
}

/**
 * Let React finish everything the last interaction started.
 *
 * A bare `await new Promise((r) => setTimeout(r, 0))` does not. React commits a
 * render and, when that commit leaves passive effects to run, hands the flush to
 * the `scheduler` package rather than running it inline — and the first thing
 * that deferred callback does is read `window.event`. The scheduler drives it
 * from a `setImmediate`, yielding whenever it exceeds its frame budget, so how
 * many macrotask turns it needs is a function of how busy the machine is. Two
 * turns is a guess that holds on an idle box.
 *
 * When it does not hold, the flush lands after the file's last hook has pulled
 * the DOM down, `window` is gone, and the file fails with
 * `ReferenceError: window is not defined` while every test in it passes — there
 * is no test left to attribute it to. That is a rare failure under `npm test`
 * alone and a repeatable one with several suites running at once.
 *
 * `act` is the fix rather than more turns, and it is a different KIND of answer:
 * inside an act scope React queues its work on act's own queue instead of the
 * scheduler, and awaiting the scope drains it. The wait is on the work being
 * done, not on a number of turns being enough.
 *
 * Call it wherever a test would otherwise wait a turn for a fetch, an SSE push
 * or an effect to land:
 *
 *   FakeEventSource.last.push("attendance:history", record);
 *   await settle();
 *
 * and once more in the hook that tears the DOM down — which is what
 * unmountAndTeardown below is for.
 *
 * `turns` is for a chain where each step starts the next (a fetch whose result
 * triggers another fetch): every turn is its own act scope, so each one is
 * drained, not guessed at. `ms` is for a component that waits on a real timer
 * (a debounce) which a zero-delay turn would never outlast.
 */
export async function settle(options: { turns?: number; ms?: number } = {}): Promise<void> {
  const { turns = 1, ms = 0 } = options;
  for (let turn = 0; turn < turns; turn++) {
    await act(async () => {
      // The real timer: a test that mocks setTimeout (the clock hooks tick on a timeout chain)
      // must not be able to stop a settle from returning.
      await new Promise((resolve) => realSetTimeout(resolve, ms));
    });
  }
}

/**
 * {@link settle} for a chain: six turns, each its own act scope. The count a
 * test file used to write out as its own `const settle = () => sharedSettle({ turns: 6 })`;
 * a test that needs another count or a delay calls `settle({ turns, ms })` itself,
 * so a local wrapper over it is not needed (settle-wrappers.test.ts holds the
 * ones left, by name).
 */
export const settleChain = (): Promise<void> => settle({ turns: 6 });

/**
 * Mount inside an async act, and return what `render` returned.
 *
 * Testing Library's own `render` is wrapped in a SYNCHRONOUS act, which closes
 * before the fetch a component starts on mount has resolved; the update that
 * fetch makes lands on the microtasks right after and React reports it as outside
 * act. An async scope stays open across them.
 *
 * `render` is a parameter because this module is imported before installDom has
 * run, and Testing Library binds to `document` when it loads.
 *
 *   const view = await mountInAct(render, <Card />);
 */
export async function mountInAct<A extends unknown[], R>(render: (...args: A) => R, ...args: A): Promise<R> {
  let result!: R;
  await act(async () => {
    result = render(...args);
  });
  return result;
}

/** How long a test waits for something asynchronous to appear, in ms. */
export const WAIT_TIMEOUT_MS = 5000;

// The real clock and timer, taken when this module loads. A test that mocks
// timers or Date.now afterwards must not be able to stop a wait from polling or
// from giving up, which Testing Library's own waitFor cannot promise: it polls
// with setInterval, and a mocked one never fires.
const realSetTimeout = globalThis.setTimeout;
const realNow = Date.now.bind(Date);

/**
 * Wait until `check` stops throwing, then return what it returned.
 *
 * For asserting that something PRESENT arrived after a fetch, a server answer or
 * a re-render. A fixed number of `settle()` calls is a guess about how many
 * macrotask turns that chain takes; on a laptop the guess holds and on a CI
 * runner it does not, and the assertion then reads a half-built page. This waits
 * for the thing itself:
 *
 *   await eventually(() => assert.ok(screen.getByText("Saved")));
 *   const button = await eventually(() => screen.getByRole("button", { name: "Add" }));
 *
 * It looks at once, then every 10 ms, each look and each gap spent inside act() so
 * React's work is flushed. `check` may be async. The timeout costs nothing when the thing arrives; it only bounds
 * how long a real failure takes to report, and the failure is `check`'s own last
 * error, not a bare timeout.
 *
 * Not for absence. "Nothing was written" or "no dialog opened" cannot be waited
 * into being true: the wait passes at the first instant it is, and proves
 * nothing about a moment later. Those keep a `settle()` and then assert.
 *
 * Nor for "exactly one". It returns at the first look that passes, so a second
 * write behind the first would go unseen; wait for the first, then assert the
 * count plainly.
 *
 * `act` is React's own, imported at the top, not Testing Library's: awaiting an
 * import first would hand the microtask queue back to the test's pending fetches
 * before any act scope was open, and their updates would land outside one.
 */
export async function eventually<T>(
  check: () => T,
  timeout: number = WAIT_TIMEOUT_MS,
  // The clock the deadline is read from. Only this helper's own test passes one, to put the
  // deadline exactly where it wants it instead of racing a real 5 ms budget against a loaded machine.
  now: () => number = realNow,
): Promise<Awaited<T>> {
  const deadline = now() + timeout;
  for (;;) {
    let found!: Awaited<T>;
    let failure: unknown;
    let looked = false;
    let expired = false;
    // The look runs inside act, so a fetch a click or a mount started cannot land
    // on the microtasks between two scopes, where React reports it as unwrapped.
    // A failed look is caught inside the scope rather than left to reject it, so
    // the scope always ends normally and flushes what it queued; the gap after a
    // failed look shares the scope, so there is no seam between the two. When the
    // gap runs past the deadline the loop looks once more before it gives up: the
    // last look follows the last flush.
    await act(async () => {
      try {
        // `check` may be async (it may open a tooltip, say, to read it): a
        // rejection is a failed look like a throw is.
        found = await check();
        looked = true;
        return;
      } catch (err) {
        failure = err;
      }
      if (now() >= deadline) {
        expired = true;
        return;
      }
      await new Promise((resolve) => realSetTimeout(resolve, 10));
    });
    if (looked) return found;
    if (expired) throw failure;
  }
}

/** `logToServer`'s POST. Nothing reads its answer, so a ledger that counted it would wait for
 *  a body nobody takes, and every wait after it would time out. The serverClock sends one the
 *  first time it is fed a stamp, once two arrive a second apart, which only a slow run reaches. */
const isLogPost = (url: string): boolean => new URL(url, "http://stub.invalid").pathname === "/api/log/client";

/** A fetch stub's own tally of the reads it was asked for and the answers a caller took. */
export interface ReadLedger {
  /** A read has started. Pass its URL: the page's own log line (`/api/log/client`) is
   *  fire and forget, its reply is never read, so it is never counted as a read. */
  begin: (url: string) => void;
  /** The answer to a read. It counts as taken the first time its body is read. */
  answer: <R extends { json: () => Promise<unknown>; text: () => Promise<string> }>(res: R) => R;
  /** A read that failed before it could be answered; nobody is going to take it. */
  failed: () => void;
  /** Reads begun whose answer has not been taken. */
  pending: () => number;
  /** For eventually(): throws unless every read begun has been taken. */
  landed: () => void;
  /** Start again, for a test that installs a fresh stub. */
  reset: () => void;
}

/**
 * Count what a fetch stub has been asked, and what its callers have taken.
 *
 * A test that flips what the stub answers, or ends, while a read is still on its
 * way is wrong in a way that depends on the machine: the late answer lands in the
 * next step (a good answer after a failure ends its streak, so the failure logs
 * twice), or in the next test (a clock reading it never asked for), or after the
 * DOM has gone ("window is not defined", failing the file with every test green).
 * The cure is to wait for the reads that were begun, not for a number of turns:
 *
 *   const reads = readLedger();
 *   fakeNetwork({
 *     "GET /api/x": (req) => {
 *       reads.begin(req.url);
 *       return reads.answer(ok(body));
 *     },
 *   });
 *   ...
 *   await eventually(reads.landed);
 *
 * "Taken" is when a caller reads the body, which is after any delay between the
 * stub and the caller, so the tally cannot say a read has landed before the page
 * has it. Leave the live-update subscription out (isPlumbing): nobody waits on it.
 */
export function readLedger(): ReadLedger {
  let begun = 0;
  let taken = 0;
  return {
    begin: (url) => void (isLogPost(url) || (begun += 1)),
    answer(res) {
      let counted = false;
      const take = () => {
        if (!counted) taken += 1;
        counted = true;
      };
      const { json, text } = res;
      // Shadowed in place, not spread: a real Response keeps ok, status and headers on its
      // prototype, and a spread copies none of them (`ok` read undefined).
      return Object.defineProperties(res, {
        json: { value: async () => (take(), json.call(res)), configurable: true, writable: true },
        text: { value: async () => (take(), text.call(res)), configurable: true, writable: true },
      });
    },
    failed: () => void (taken += 1),
    pending: () => begun - taken,
    landed() {
      // Equal, not merely "no more begun than taken": a take with no begin is a stub
      // that answers a read it never counted, and would hide a real one still in flight.
      if (begun > taken) throw new Error(`${begun - taken} read(s) still on their way`);
      if (taken > begun) throw new Error(`${taken - begun} answer(s) taken for reads that were never begun`);
    },
    reset() {
      begun = 0;
      taken = 0;
    },
  };
}

/**
 * Whether a request is the live-update stream's own traffic rather than
 * something the component under test did.
 *
 * api.ts reports a client's channel set with `POST /api/events/subscribe`, on a
 * 200 ms debounce that fires after every subscribe AND unsubscribe, so one lands
 * whenever a component mounts, unmounts or a previous test's cleanup runs. On a
 * laptop that is usually between tests; on a slow runner it lands mid-test. A
 * fetch stub that records "every request that is not a GET" as the component's
 * writes then counts it, and one that hands out scripted replies in write order
 * gives it a reply meant for the real write.
 *
 * Answer these apart (200 `{}`), never record them as writes, never let them take
 * a scripted reply:
 *
 *   if (isPlumbing(url)) return ok({});
 */
export const isPlumbing = (url: string): boolean => url.startsWith("/api/events");

/**
 * The whole body of a component test file's final `after()` hook.
 *
 * Unmount, let React finish, THEN take the DOM away. That order is the point:
 * an unmount leaves its own passive effects on React's queue, and the flush
 * reads `window`. Tear the DOM down in the same tick and the flush lands on a
 * `window` that no longer exists — the file fails with
 * `ReferenceError: window is not defined` and every test in it passes, because
 * by then there is no test left to blame.
 *
 *   after(() => unmountAndTeardown(cleanup, teardown));
 *
 * `cleanup` is Testing Library's, `teardown` the one installDom returned. They
 * are arguments rather than something this module holds because `cleanup` comes
 * from an `await import("@testing-library/react")` that has not run yet when
 * installDom is called.
 *
 * This is four lines and it was four copies before it was one — the same count,
 * and the same reasoning, as the installRenderDom note above. One copy had
 * already drifted to naming its own test count in prose.
 */
export async function unmountAndTeardown(
  cleanup: () => void,
  teardown: () => void,
): Promise<void> {
  cleanup();
  await settle();
  teardown();
}

/**
 * Forget everything the renderer's two module-level caches learned in the last case.
 *
 * Both outlive a test case, because a test file shares one module registry across
 * every case in it. The stage state (`use-stage-state.ts`) keeps its snapshot and its
 * subscribers; the SSE client (`lib/api.ts`) keeps the last frame of every hydrated
 * channel and replays it into the next subscriber, and any read still in flight.
 * Clearing one without the other is the half-reset a file fails on only when its
 * cases run in the wrong order: the next case starts with a stage state that is
 * already loaded, or a frame it never sent. Call it in `afterEach`:
 *
 *   afterEach(async () => {
 *     cleanup();
 *     await resetClientCaches();
 *   });
 *
 * Both modules are imported here, when called, not at the top: they bind to the
 * DOM global when they load, and this module is imported before installDom has run.
 */
export async function resetClientCaches(): Promise<void> {
  const { __resetForTests } = await import("./main/use-stage-state.js");
  const { __resetReplayCacheForTests } = await import("./lib/api.js");
  __resetForTests();
  __resetReplayCacheForTests();
}

/**
 * Set the page's clock (`serverClock`) to `ms`, as a server reading would, from
 * which it runs on in real time.
 *
 * For a file whose fixtures are dated: a live History chart runs its x axis to
 * the clock, so a record dated months back, read against the host's clock, draws
 * an axis that grows a tick and a formatted label every half hour since the
 * fixture's date. Every render then gets slower with each day the suite is run,
 * and past a point an act() scope stops draining: history-arriving's (b2) timed
 * out at 120 s in CI while it still passed on a fast laptop. Call it in
 * `beforeEach`, at an instant on the fixture's own day.
 *
 * Imported when called, like resetClientCaches: the clock logs through the
 * client log, which binds to the DOM global when it loads.
 */
export async function pinPageClock(ms: number): Promise<void> {
  const { serverClock } = await import("./lib/server-clock.js");
  serverClock.reset();
  // A zero round trip: a paired reading is believed at once, not slewed toward.
  serverClock.observe(ms, 0);
}
