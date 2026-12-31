// A running Integrations page for a test, with the network faked and nothing else.
//
// `invoke()` in renderer/lib/api.ts is a channel -> HTTP mapping over `fetch`, so
// answering `fetch` (integrationsServer, for fakeNetwork) leaves every layer above it
// — the channel map, react-query, the panel, the dialog, each bespoke panel — running
// for real. That is the point:
// the guards in this feature are about what the real components do when a card
// moves group or a dialog is dismissed, and a mocked component proves none of it.
//
// Import this only from a test, and only after installDom().

import { strict as assert } from "node:assert";
import { after } from "node:test";
import { notifyManager } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import type { ReactElement, ReactNode } from "react";
import type { FakeRequest } from "@main/services/fixtures/fake-network.js";
import { appProviders } from "./app-providers";
import { UnsavedWorkProvider, useUnsavedWork } from "../components/unsaved-work";
import { INTEGRATION_DESCRIPTOR_FIXTURE } from "./integration-descriptors";

/** The dialog's Save and Discard round one panel, for a test of that panel alone. */
export function PanelHost({ children }: { children: ReactNode }): ReactElement {
  const { dirty, saveAll, discardAll, registry } = useUnsavedWork();
  return (
    <>
      <UnsavedWorkProvider registry={registry}>{children}</UnsavedWorkProvider>
      <button disabled={!dirty} onClick={discardAll}>Discard</button>
      <button disabled={!dirty} onClick={() => void saveAll()}>Save</button>
    </>
  );
}

/** A fresh-install state for one integration. */
export function blankState(id: string, over: Partial<IntegrationState> = {}): IntegrationState {
  return {
    id,
    enabled: false,
    connection: "disconnected",
    message: null,
    config: {},
    configured: false,
    ...over,
  } as IntegrationState;
}

/** What `integrationsServer` answers, as routes for `fakeNetwork`. */
export interface IntegrationsServer {
  /** Live integration states, changed by the writes the page makes. */
  states: Map<string, IntegrationState>;
  /** The integrations list, and what enabling, configuring and testing one does to it.
   *  A test spreads these into its own table, then the reads its page makes. */
  routes: Record<string, (req: FakeRequest) => unknown>;
}

/**
 * An in-memory server for the Integrations page, as routes for `fakeNetwork`:
 *
 *   const server = integrationsServer({ obs: { enabled: true } });
 *   const net = fakeNetwork({ ...server.routes, "GET /api/state": () => DEFAULT_STAGE_STATE }, t);
 *
 * A write changes `server.states`, and the list read after it says so. What the page
 * asked is `net.sent(…)`. A test that starts from a fresh state calls this again.
 *
 * @param overrides per-integration state, merged over the fresh-install default.
 */
export function integrationsServer(overrides: Record<string, Partial<IntegrationState>> = {}): IntegrationsServer {
  const states = new Map<string, IntegrationState>(INTEGRATION_DESCRIPTOR_FIXTURE.map((d) => [d.id, blankState(d.id, overrides[d.id] ?? {})]));
  /** `/api/integrations/<id>/…` */
  const idOf = (req: FakeRequest): string => decodeURIComponent(req.path.split("/")[3]!);
  return {
    states,
    routes: {
      "GET /api/integrations": () => ({ descriptors: INTEGRATION_DESCRIPTOR_FIXTURE, states: [...states.values()] }),
      "POST /api/integrations/:id/enabled": (req) => {
        const id = idOf(req);
        const next = { ...states.get(id)!, enabled: (req.body as { enabled: boolean }).enabled };
        states.set(id, next);
        return next;
      },
      "POST /api/integrations/:id/config": (req) => {
        const id = idOf(req);
        const prev = states.get(id)!;
        const next = { ...prev, config: { ...prev.config, ...(req.body as { config: Record<string, unknown> }).config }, configured: true };
        states.set(id, next);
        return next;
      },
      "POST /api/integrations/:id/test": () => ({ ok: true, message: "OK" }),
    },
  };
}

/** jsdom ships no EventSource, and api.ts opens one the moment anything subscribes. This
 *  one never delivers an event: the tests here drive state through the writes, which is
 *  the path the operator's clicks take. Put in once at the top of a file, and put back
 *  when the file is done. */
export function installQuietEventSource(): void {
  const g = globalThis as unknown as Record<string, unknown>;
  const had = Object.getOwnPropertyDescriptor(g, "EventSource");
  g.EventSource = class {
    static readonly CLOSED = 2;
    readyState = 1;
    addEventListener(): void {}
    removeEventListener(): void {}
    close(): void {
      this.readyState = 2;
    }
  };
  after(() => {
    if (had) Object.defineProperty(g, "EventSource", had);
    else delete g.EventSource;
  });
}

/**
 * React-query tells React about a settled query on a zero-delay timer, not in
 * the same turn the cache changes. `idle()` below asks the cache, so on a busy
 * machine its poll timer and that notification come due in the same tick, the
 * poll wins by having been armed first, `act()` finds nothing to flush, and the
 * page is still its skeleton: every card expected, none found. Beta CI on
 * ef6458e7 lost that race in integrations-visibility after a year of winning it.
 *
 * Notify synchronously instead. The cache going idle and React learning of it
 * are then one step, and `act()` after it is a guarantee. Test-only, module
 * state, and every test file gets its own process.
 */
notifyManager.setScheduler((callback) => callback());

const { act, client, Providers } = await appProviders();

/** `children` inside the shared providers (app-providers.tsx), for a test here that calls
 *  Testing Library's own render. The Toaster and the ConfirmHost are not in it. */
export function withQueryClient(children: ReactNode): ReactElement {
  return <Providers>{children}</Providers>;
}

/**
 * `withQueryClient`, further wrapped in a real TanStack router — the video
 * card's own bespoke panel (integrations-panel.tsx) renders an `<AppLink>`,
 * which THROWS with no `<RouterProvider>` ancestor at all (a bare
 * `useRouter()` elsewhere only warns and returns a non-navigating
 * fallback). NOT the default `withQueryClient` every other test file here
 * uses: the router resolves its first match on a later tick, not
 * synchronously, so a caller that reads the DOM right after `render()` with
 * no `await` in between — most of them — would see nothing at all. Only for
 * a test that actually opens the video dialog (integration-dialog.test.tsx)
 * and already awaits a settle before reading the DOM.
 */
export function withQueryClientAndRouter(children: ReactNode): ReactElement {
  const rootRoute = createRootRoute({ component: () => children as ReactElement });
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  return withQueryClient(<RouterProvider router={router} />);
}

/**
 * Give the event loop a turn.
 *
 * FOR TEARDOWN, and for nothing else. A fixed delay used to synchronise a test
 * with the UI is a bet that some number of milliseconds is enough — true on an
 * idle machine, a coin toss on a loaded one, and precisely how two files here
 * failed inside a full-suite run and passed on every clean run after. To wait
 * for something, use `until()` or `idle()`; use this only to let pending timers
 * drain before the DOM is torn down.
 */
export const settle = (ms = 30): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Wait until `ok()` holds.
 *
 * The cap is a failure mode, not a schedule: on a fast machine this returns on
 * the first poll, and on one slow enough to have produced a flake it simply
 * polls for longer. `say` runs only on the way out, so the message reports where
 * things actually got to rather than just "timed out".
 */
export async function until(ok: () => boolean, say: () => string, capMs = 5000): Promise<void> {
  const deadline = Date.now() + capMs;
  for (;;) {
    if (ok()) return;
    if (Date.now() >= deadline) assert.fail(`${say()} (gave up after ${capMs}ms)`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/**
 * `until`, with each poll turn inside its own act() scope.
 *
 * Use this one whenever the condition reads something REACT owns — the DOM,
 * focus, rendered text. In an act environment a plain `until()` polls with a
 * bare setTimeout, so every state update React lands between polls escapes
 * act and is reported as "not wrapped in act"; that is what this exists to
 * stop.
 *
 * Do NOT reach for the obvious alternative of wrapping one `until()` call in
 * one long act() scope. React holds its commits back until the scope closes,
 * so a DOM-reading condition waits on exactly the paint act() is withholding
 * and the poll spins to its cap every time. Each turn getting its OWN scope is
 * what makes the condition observable between turns.
 *
 * Plain `until()` stays right for a condition about something outside React —
 * the fake server's own state, a recorded list of writes. There is nothing for
 * act to flush there, and the extra scopes only cost time.
 */
export async function actUntil(ok: () => boolean, say: () => string, capMs = 5000): Promise<void> {
  const deadline = Date.now() + capMs;
  for (;;) {
    if (ok()) return;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5));
    });
    if (ok()) return;
    if (Date.now() >= deadline) assert.fail(`${say()} (gave up after ${capMs}ms)`);
  }
}

/**
 * The integration card for `id`, once it is actually on the page.
 *
 * `idle()` below answers a question about REACT-QUERY, not about the DOM. It
 * returns as soon as the last query settles; React commits the render that draws
 * the cards after that. On an unloaded machine the gap is invisible, which is why
 * reading the DOM straight afterwards worked for a year. On a loaded CI runner it
 * is wide enough to lose, and it took a release build down with
 *
 *   Unable to fire a "click" event - please provide a DOM element
 *
 * which is what `querySelector(...)!` reports when the card is simply not there
 * yet. Five test files reached for a card that way.
 *
 * Polling for the card is NOT "waiting for the thing under test" here: every
 * caller asserts about what happens after the click. The one test that does
 * assert the cards render still uses `idle()` and asserts directly — see the note
 * on `idle` about why that distinction matters.
 */
export async function integrationCard(
  container: HTMLElement,
  id: string,
  capMs = 5000,
): Promise<HTMLElement> {
  const find = () => container.querySelector<HTMLElement>(`[data-integration-card="${id}"]`);
  await until(
    () => find() != null,
    () => {
      const seen = [...container.querySelectorAll("[data-integration-card]")].map((n) =>
        n.getAttribute("data-integration-card"),
      );
      return seen.length === 0
        ? `no integration cards rendered at all, so none for "${id}"`
        : `no card for "${id}" — the page drew ${seen.length}: ${seen.join(", ")}`;
    },
    capMs,
  );
  return find()!;
}

/**
 * Wait until the page has finished loading — every query resolved, none in
 * flight.
 *
 * THIS IS DELIBERATELY NOT AN ASSERTION IN DISGUISE. IntegrationsPanel draws its
 * cards from the `integrations:list` query, so until that resolves there are
 * ZERO cards on the page — which made "all 16 cards are in the document" a race
 * against one fetch finishing inside 30ms. Waiting for "16 cards" instead would
 * be waiting for the very thing under test and would prove nothing; asking
 * react-query whether it is done is independent of every assertion these files
 * make.
 *
 * Both halves are needed: `fetchStatus` says "not fetching" and `status` says
 * "has an answer", and a query that has never run is idle too. Requiring at
 * least one query in the cache rules out the window before the panel's effects
 * have registered it.
 */
export async function idle(capMs = 5000): Promise<void> {
  const queries = () => client().getQueryCache().getAll();
  const settled = () => {
    const qs = queries();
    return (
      qs.length > 0 &&
      qs.every((q) => q.state.fetchStatus === "idle" && q.state.status !== "pending")
    );
  };
  const say = () => {
    const qs = queries();
    if (qs.length === 0) return "the page registered no queries at all";
    return `the page never finished loading: ${qs
      .map((q) => `${JSON.stringify(q.queryKey)} ${q.state.status}/${q.state.fetchStatus}`)
      .join(", ")}`;
  };

  const deadline = Date.now() + capMs;
  for (;;) {
    await until(settled, say, Math.max(0, deadline - Date.now()));
    // THE DATA LANDING IS NOT THE PAGE BEING DRAWN, and the difference is not
    // theoretical: the first version of this returned as soon as the query cache
    // went idle, and `no card for companion` came back from a batch run four
    // times in eight — React had the answer and had not yet committed it, so the
    // page was still its skeleton. act() flushes React's pending work as a
    // GUARANTEE rather than giving the scheduler a turn and hoping, which is the
    // same fixed-delay bet in smaller clothes.
    await act(async () => {});
    // A render can start a dependent query, which puts the cache back to work.
    // Loop rather than assume one pass is enough.
    if (settled()) return;
    if (Date.now() >= deadline) assert.fail(`${say()} (gave up after ${capMs}ms)`);
  }
}

/**
 * A wait of a REAL duration, with React's work drained inside it.
 *
 * The plain `settle(ms)` above is a bare setTimeout: any state update React
 * lands during it escapes act and is reported as doing so. This is the same
 * wait with the turn inside an act scope, for the places that genuinely need
 * a wall-clock duration — a debounce, an animation — rather than just "let
 * React finish", which is `settle()` in renderer/test-dom.ts.
 *
 * It was seven copies across the integration tests before it was one, under
 * two different names, one of which shadowed the shared `settle`.
 */
export function settleFor(ms = 0): Promise<void> {
  return act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
}

/**
 * `idle()`, with the whole wait inside one act() scope.
 *
 * Mounting the panel puts every card on the page, and their Switch
 * primitives settle their own state while idle()'s plain setTimeout poll
 * runs — outside any act scope, that is where the great majority of this
 * file family's escaped updates came from.
 *
 * One continuous scope is safe here, unlike with a DOM-reading condition
 * (see actUntil): idle() asks react-query's cache whether it has settled,
 * and that is not something React holds back until the scope closes.
 */
export function actIdle(capMs = 5000): Promise<void> {
  return act(async () => {
    await idle(capMs);
  });
}


/** Assert a DOM node is not there, putting a short excerpt of what WAS found in the message. */
export function assertAbsent(node: Element | null | undefined, message: string): void {
  assert.equal(
    node == null,
    true,
    `${message} — found <${node?.tagName?.toLowerCase()}> ${node?.textContent?.slice(0, 60) ?? ""}`,
  );
}
