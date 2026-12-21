// baptism-operator-sessions-order.test.tsx — the Baptisms page's own session list
// must show the LAST reload asked for, not the last reply to land, and a refused
// delete must not put back a list older than what is on screen.
//
// Reloads overlap in real use: the mount read, a `baptism:rebuilt` push and a
// Finish all call the same reload. Two guards are held here, each driven through
// the real page with replies the test lets go in the order it chooses:
//   - an older reply landing after a newer one is dropped;
//   - a delete the server refuses reloads the list, instead of restoring the
//     snapshot taken when the button was pressed (which wiped a session a reload
//     had added in between).

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import { eventually, installRenderDom, settle, unmountAndTeardown } from "../test-dom.js";
import { baptismState } from "../test-fixtures/baptism-state.js";
import { FakeEventSource } from "../test-fixtures/fake-event-source.js";
import { ok, reply } from "../test-fixtures/fetch-log.js";

const teardown = installRenderDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { render, cleanup, fireEvent, act } = await import("@testing-library/react");
const React = await import("react");
const { TooltipProvider, ConfirmHost } = await import("../components/ui/index.js");
const { RouterContextProvider } = await import("@tanstack/react-router");
const { routerAt } = await import("../test-fixtures/router.js");
const { BaptismOperator } = await import("./baptism-operator.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(() => cleanup());

const session = (id: string, title: string) => ({
  id,
  startedAt: "2026-09-13T15:00:00.000Z",
  finishedAt: "2026-09-13T15:05:00.000Z",
  people: [{ testimonyMs: 60_000, baptizeMs: 30_000 }],
  title,
  serviceTypeId: "st1",
  planId: "plan-1",
});

interface Held<T> {
  resolve: (v: T) => void;
}
const held = <T,>(): { promise: Promise<T> } & Held<T> => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

function mountPage() {
  const router = routerAt("/baptism", "/history/manage");
  return render(
    React.createElement(
      TooltipProvider,
      null,
      React.createElement(RouterContextProvider, { router, children: React.createElement(BaptismOperator) }),
      React.createElement(ConfirmHost),
    ),
  );
}
const text = (v: { container: HTMLElement }) => v.container.textContent ?? "";

test("an older sessions reply landing after a newer one is dropped", async () => {
  const replies: Array<ReturnType<typeof held<unknown>>> = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string) => {
    const url = String(input);
    if (url.endsWith("/api/baptism")) return ok(baptismState({ serviceKey: null }));
    if (url.endsWith("/api/baptism/sessions")) {
      const h = held<unknown>();
      replies.push(h);
      return h.promise;
    }
    return ok({});
  }) as unknown as typeof fetch;
  try {
    const view = mountPage();
    await eventually(() => assert.equal(replies.length, 1, "the mount did not read the sessions"));
    act(() => { FakeEventSource.last!.push("baptism:rebuilt", { serviceKey: "k", ids: ["a"] }); });
    await eventually(() => assert.equal(replies.length, 2, "the push did not reload"));

    // The newer read answers first, then the older one lands.
    await act(async () => replies[1].resolve(ok([session("b", "Newer Sunday")])));
    await settle();
    await act(async () => replies[0].resolve(ok([session("a", "Older Sunday")])));
    await settle();
    assert.doesNotMatch(text(view), /Older Sunday/, "a reply older than the one on screen overwrote it");
    assert.match(text(view), /Newer Sunday/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a refused delete shows the list as it stands, not the snapshot from the click", async () => {
  const A = session("a", "Alpha Sunday");
  const B = session("b", "Bravo Sunday");
  const C = session("c", "Charlie Sunday");
  let reads = 0;
  const del = held<unknown>();
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/api/baptism")) return ok(baptismState({ serviceKey: null }));
    if (init?.method === "DELETE") return del.promise;
    if (url.endsWith("/api/baptism/sessions")) {
      reads += 1;
      // The first read is what the page opened with; every later one finds C too.
      return ok(reads === 1 ? [A, B] : [A, B, C]);
    }
    return ok({});
  }) as unknown as typeof fetch;
  try {
    const view = mountPage();
    await eventually(() => assert.match(text(view), /Alpha Sunday/));

    fireEvent.click(view.container.querySelector('button[aria-label="Delete session"]')!);
    await settle();
    const confirmBtn = [...document.body.querySelectorAll("button")].find((b) => b.textContent === "Delete");
    assert.ok(confirmBtn, "expected the confirm dialog's Delete button");
    fireEvent.click(confirmBtn);
    await settle();

    // While the delete is out, a reload lands with a session recorded meanwhile.
    act(() => { FakeEventSource.last!.push("baptism:rebuilt", { serviceKey: "k", ids: ["c"] }); });
    await eventually(() => assert.match(text(view), /Charlie Sunday/));

    await act(async () => del.resolve(reply(500, { error: "refused" })));
    await settle();
    await eventually(() => {
      assert.match(text(view), /Alpha Sunday/, "the refused delete did not put its row back");
      assert.match(text(view), /Charlie Sunday/, "the rollback wiped a session a reload had added");
    });
  } finally {
    globalThis.fetch = realFetch;
  }
});
