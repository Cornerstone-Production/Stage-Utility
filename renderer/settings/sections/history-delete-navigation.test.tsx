// History: where a Delete leaves the operator, in the URL and in Back.
//
// The page used to leave the service BEFORE the request (a `replace` to the
// list) and, on a refusal, go back to it (a push): history became list, list,
// service, so the first Back landed on a duplicate list entry, and a refusal
// pulled the operator off whatever they had opened meanwhile. The selection is
// now left only once the delete has SUCCEEDED, so:
//
//   success  - the list shows (a `replace`), and Back does not return to the
//              deleted service
//   refusal  - nothing navigates; the operator stays wherever they are
//   failure  - the list shows, as it always did, but only if the service that
//              was deleted is still the one selected
//   in flight- the service's controls are disabled, so no second delete or edit
//
// Driven through a real TanStack router over a memory history (as
// history-service-url.test.tsx does), the real confirm dialog and the real
// api.ts. history-refusals-shown.test.tsx mounts no router, so it cannot see
// the URL or Back; that is why this file exists.
//
// NOT asserted here: jsdom loads no stylesheet, so how the disabled Delete
// looks is not covered, only that it is disabled.

import { strict as assert } from "node:assert";
import { after, afterEach, beforeEach, describe, test } from "node:test";

import { eventually, installDom, resetClientCaches, settle, unmountAndTeardown } from "../../test-dom.js";
import { FakeEventSource } from "../../test-fixtures/fake-event-source.js";
import { ok, reply } from "../../test-fixtures/fetch-log.js";

const teardown = installDom(undefined, { intersectionObserver: true });
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const DATE = "2026-09-17";
const at = (hhmm: string) => new Date(`${DATE}T${hhmm}:00`).toISOString();
const A = "st1:plan-a:t-a";
const B = "st1:plan-b:t-b";

function service(key: string, title: string, start: string, end: string) {
  return {
    serviceKey: key,
    serviceTypeId: "st1",
    serviceTypeName: "Weekend",
    planId: key,
    planTitle: title,
    seriesTitle: null,
    serviceDate: DATE,
    serviceTimeId: key,
    serviceTimeStartsAt: at(start),
    startedAt: at(start),
    endedAt: at(end),
    items: [{ itemId: `${key}:x`, title: `${title} sermon`, sequence: 0, plannedLengthSec: 600, startedAt: at(start), endedAt: at(end), actualDurationSec: 600 }],
  };
}

const RECORDS = new Map([
  [A, service(A, "First Service", "09:00", "10:00")],
  [B, service(B, "Second Service", "11:00", "12:00")],
]);

const LIVE = "That service is recording right now — it cannot be changed until it ends.";

type Answer = { status: number; body: Record<string, unknown> };

/** The fake server. The DELETE waits on `gate` and then answers `answer`. */
function installFetch(answer: Answer, gate: Promise<void>, deletes: string[]) {
  (globalThis as unknown as { fetch: unknown }).fetch = async (input: unknown, init?: { method?: string }) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url === "/api/log/client") return ok({});
    if (method === "DELETE" && url.startsWith("/api/service-timeline/")) {
      deletes.push(decodeURIComponent(url.slice("/api/service-timeline/".length)));
      await gate;
      return reply(answer.status, answer.body);
    }
    if (method !== "GET") return ok({});
    if (url === "/api/service-timeline") return ok([...RECORDS.values()]);
    if (url === "/api/attendance/history?summary=1") return ok([]);
    if (url === "/api/spl/summary") return ok([]);
    if (url === "/api/baptism/sessions") return ok([]);
    if (url === "/api/state" || url === "/api/history/trends-prefs") return ok({});
    if (url === "/api/history/milestones") return ok([]);
    const one = /^\/api\/service-timeline\/([^/]+)$/.exec(url);
    if (one) return ok(RECORDS.get(decodeURIComponent(one[1]!)) ?? null);
    if (/^\/api\/attendance\/history\/[^/]+$/.test(url)) return ok(null);
    if (/^\/api\/spl\/history\/[^/]+$/.test(url)) return ok(null);
    throw new Error(`unexpected fetch: ${method} ${url}`);
  };
}

const { render, cleanup, fireEvent, act } = await import("@testing-library/react");
const React = (await import("react")).default;
const { ConfirmHost, Toaster } = await import("../../components/ui/index.js");
const { TooltipProvider } = await import("../../test-fixtures/tooltip-with-queries.js");
const { createRootRoute, createRoute, createRouter, createMemoryHistory, RouterProvider } = await import("@tanstack/react-router");
const { ServiceHistorySection } = await import("./service-history-section.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(cleanup);
beforeEach(async () => {
  cleanup();
  await resetClientCaches();
});

const text = (el: Element | null) => (el?.textContent ?? "").replace(/\s+/g, " ").trim();
const toasts = () => [...document.querySelectorAll("[data-su-toast] .text-footnote")].map(text);

const buttonLater = (root: Element, label: string, why: string) =>
  eventually(() => {
    const found = [...root.querySelectorAll("button, a")].find((b) => text(b) === label || text(b).includes(label));
    assert.ok(found, why);
    return found as HTMLButtonElement;
  });

const openTitle = (root: Element) => text(root.querySelector('[data-testid="history-service-header"] .text-title3'));
const isOpen = (root: Element) => root.querySelector('[data-testid="history-service-header"]') != null;
const searchService = (router: { state: { location: { search: unknown } } }) =>
  (router.state.location.search as Record<string, unknown>).service;

/** Mount History at /history/manage, open First Service from its row. */
async function mount(answer: Answer) {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const deletes: string[] = [];
  installFetch(answer, gate, deletes);
  const rootRoute = createRootRoute({});
  const historyRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/history/manage",
    component: () =>
      React.createElement(
        TooltipProvider,
        null,
        React.createElement(ServiceHistorySection),
        React.createElement(ConfirmHost),
        React.createElement(Toaster),
      ),
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([historyRoute]),
    history: createMemoryHistory({ initialEntries: ["/history/manage"] }),
  });
  const view = render(React.createElement(RouterProvider, { router } as never));
  for (let i = 0; i < 4; i++) await settle();
  fireEvent.click(await buttonLater(view.container, "First Service", "the First Service row never rendered"));
  await eventually(() => assert.equal(openTitle(view.container), "First Service", "the service page never opened"));
  return { view, router, deletes, release: () => act(async () => release()) };
}

/** Press Delete and confirm it; returns once the DELETE has been sent. */
async function pressDelete(m: Awaited<ReturnType<typeof mount>>) {
  fireEvent.click(await buttonLater(m.view.container, "Delete", "no Delete button"));
  await settle();
  const dialog = await eventually(() => {
    const d = document.querySelector('[role="alertdialog"]');
    assert.ok(d, "the confirm dialog never opened");
    return d;
  });
  fireEvent.click(await buttonLater(dialog, "Delete", "the confirm offered no Delete"));
  await eventually(() => assert.deepEqual(m.deletes, [A], "the DELETE was never sent"));
}

describe("History: where a Delete leaves the operator", () => {
  test("a refused delete leaves the URL on the service and adds no history entry", async () => {
    const m = await mount({ status: 409, body: { error: LIVE, code: "live" } });
    const length = m.router.history.length;
    assert.equal(searchService(m.router), A, "sanity: the URL names the opened service");

    await pressDelete(m);
    assert.equal(searchService(m.router), A, "the URL left the service while the delete was in flight");
    await m.release();
    for (let i = 0; i < 6; i++) await settle();

    assert.deepEqual(toasts(), [LIVE]);
    assert.equal(searchService(m.router), A, "the refusal left the URL off the service");
    assert.equal(openTitle(m.view.container), "First Service", "the refusal dropped the operator off the service page");
    assert.equal(m.router.history.length, length, "the refused delete added a history entry");
  });

  test("a refused delete does not pull the operator back from another service opened meanwhile", async () => {
    const m = await mount({ status: 409, body: { error: LIVE, code: "live" } });
    await pressDelete(m);

    fireEvent.click(await buttonLater(m.view.container, "All services", "no way back to the list mid-request"));
    for (let i = 0; i < 6; i++) await settle();
    fireEvent.click(await buttonLater(m.view.container, "Second Service", "the list never came back mid-request"));
    await eventually(() => assert.equal(openTitle(m.view.container), "Second Service", "the second service never opened"));

    await m.release();
    for (let i = 0; i < 6; i++) await settle();

    assert.deepEqual(toasts(), [LIVE]);
    assert.equal(searchService(m.router), B, "the refusal moved the URL off the service the operator opened");
    assert.equal(openTitle(m.view.container), "Second Service", "the refusal pulled the operator back to the first service");
  });

  test("while the delete is out the service's Delete is disabled, so it cannot be sent twice", async () => {
    const m = await mount({ status: 409, body: { error: LIVE, code: "live" } });
    await pressDelete(m);

    assert.ok(isOpen(m.view.container), "the page left the service before the delete answered");
    const del = await buttonLater(m.view.container, "Delete", "no Delete button mid-request");
    assert.equal(del.disabled, true, "Delete is pressable while its request is out");
    await m.release();
    for (let i = 0; i < 6; i++) await settle();
    const again = await buttonLater(m.view.container, "Delete", "no Delete button after the refusal");
    assert.equal(again.disabled, false, "Delete stays disabled after the refusal");
  });

  test("a delete that succeeds shows the list, and Back does not return to the deleted service", async () => {
    const m = await mount({ status: 200, body: { ok: true } });
    await pressDelete(m);
    await m.release();
    for (let i = 0; i < 6; i++) await settle();

    assert.equal(searchService(m.router), undefined, "a successful delete left the URL on the service");
    assert.equal(isOpen(m.view.container), false, "the list did not show after a successful delete");

    await act(async () => {
      m.router.history.back();
    });
    for (let i = 0; i < 6; i++) await settle();
    assert.equal(searchService(m.router), undefined, "Back returned to the deleted service");
    assert.equal(isOpen(m.view.container), false, "Back opened the deleted service's page");
  });

  test("a delete that fails leaves the operator on the list, as it always has", async () => {
    const m = await mount({ status: 500, body: { error: "The disk is full." } });
    await pressDelete(m);
    await m.release();
    for (let i = 0; i < 6; i++) await settle();

    assert.deepEqual(toasts(), ["Couldn't delete that recording: The disk is full."]);
    assert.equal(searchService(m.router), undefined, "a failed delete left the URL on the service");
    assert.equal(isOpen(m.view.container), false, "a failed delete did not show the list");
    assert.ok(text(m.view.container).includes("First Service"), "the service's row did not come back to the list");
  });

  test("a delete that fails does not move an operator who has opened another service", async () => {
    const m = await mount({ status: 500, body: { error: "The disk is full." } });
    await pressDelete(m);

    fireEvent.click(await buttonLater(m.view.container, "All services", "no way back to the list mid-request"));
    for (let i = 0; i < 6; i++) await settle();
    fireEvent.click(await buttonLater(m.view.container, "Second Service", "the list never came back mid-request"));
    await eventually(() => assert.equal(openTitle(m.view.container), "Second Service"));

    await m.release();
    for (let i = 0; i < 6; i++) await settle();

    assert.equal(searchService(m.router), B, "the failure moved the operator off the service they opened");
    assert.equal(openTitle(m.view.container), "Second Service");
  });
});
