// History's per-service editing: the window form, the merge panel and the row
// drafts belong to the service they were opened for, and no action runs twice.
//
// Two recordings on one date with DIFFERENT times, so a form carried from one
// to the other is a real change on the second and would be sent: with equal
// times the stale form would read as untouched and the test would pass on the
// bug. Driven through the real renderer/lib/api.ts (the shared network, SSE
// through a fake EventSource, the real confirm dialog), and every assertion is
// on what was sent or what the operator reads.

import { strict as assert } from "node:assert";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";

import { eventually, installDom, resetClientCaches, settle } from "../../test-dom.js";
import { appProviders } from "../../test-fixtures/app-providers.js";
import { FakeEventSource } from "../../test-fixtures/fake-event-source.js";
import { fakeNetwork, reply, type FakeRequest } from "@main/services/fixtures/fake-network";
import { olderItem, timelineRecord } from "@main/services/fixtures/history-records";
import { DEFAULT_STAGE_STATE } from "../../main/test-render-ctx.js";

const teardown = installDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const DATE = "2026-09-17";
/** Local stamps, so the HH:MM the fields show is predictable under any TZ. */
const at = (hhmm: string) => new Date(`${DATE}T${hhmm}:00`).toISOString();

const A = "st1:plan-a:t-a";
const B = "st1:plan-b:t-b";

function service(key: string, title: string, start: string, mid: string, end: string) {
  return timelineRecord({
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
    // As an older install kept them, not marked pre-service or not: the page works that out
    // from the scheduled start.
    items: [
      // Already corrected once, so its row offers Reset.
      olderItem({
        itemId: `${key}:welcome`,
        title: `${title} welcome`,
        sequence: 0,
        plannedLengthSec: 300,
        startedAt: at(start),
        endedAt: at(mid),
        actualDurationSec: 900,
        editedFrom: { startedAt: at(start), endedAt: at(end), actualDurationSec: 4500 },
      }),
      olderItem({ itemId: `${key}:sermon`, title: `${title} sermon`, sequence: 1, plannedLengthSec: 1800, startedAt: at(mid), endedAt: at(end), actualDurationSec: 3600 }),
    ],
  });
}

const RECORDS = new Map([
  [A, service(A, "First Service", "09:00", "09:15", "10:15")],
  [B, service(B, "Second Service", "11:00", "11:15", "12:15")],
]);

interface Sent {
  method: string;
  url: string;
  body: Record<string, unknown>;
}

/** Hooks to hold or refuse what the fake server is sent. */
interface Server {
  /** Answer a write. Undefined falls through to the route's own answer. */
  answer?: (s: Sent) => unknown;
  /** Answer a read first. Undefined falls through to the records. */
  read?: (url: string) => unknown;
}

let current: Server = {};

/** A read answers as the test's `read` hook says, if it does, and otherwise as `answer` says. */
const reads = (answer: (req: FakeRequest) => unknown) => async (req: FakeRequest) => {
  const own = await current.read?.(req.url);
  return own !== undefined ? own : answer(req);
};
/** A write answers as the test's `answer` hook says, if it does, and otherwise as the real route does. */
const writes = (answer: (req: FakeRequest) => unknown) => async (req: FakeRequest) => {
  const own = await current.answer?.({ method: req.method, url: req.url, body: req.body as Record<string, unknown> });
  return own !== undefined && own !== null ? own : answer(req);
};

const net = fakeNetwork({
  "GET /api/service-timeline": reads(() => [...RECORDS.values()]),
  "GET /api/attendance/history?summary": reads(() => []),
  "GET /api/spl/summary": reads(() => []),
  "GET /api/baptism/sessions": reads(() => []),
  "GET /api/state": reads(() => DEFAULT_STAGE_STATE),
  "GET /api/history/trends-prefs": reads(() => ({ rev: 0, soundMetric: null })),
  "GET /api/history/milestones": reads(() => []),
  "GET /api/service-timeline/:key": reads((req) => RECORDS.get(decodeURIComponent(req.path.split("/").pop()!)) ?? null),
  "GET /api/attendance/history/:key": reads(() => null),
  "GET /api/spl/history/:key": reads(() => null),
  // The writes answer what the real routes do, which the History page reads little of.
  "POST /api/history/window": writes(() => ({ ok: true, taperNotResumed: false })),
  "POST /api/history/recalc": writes(() => ({ ok: true })),
  "POST /api/history/rebuild": writes(() => ({
    timeline: { rebuilt: true, items: 2, missing: false },
    spl: { rebuilt: false, items: 0, missing: true },
    attendance: { rebuilt: false, items: 0, missing: true },
    baptism: { rebuilt: false, items: 0, missing: true },
    failed: [],
    itemTimeEditsRemoved: [],
  })),
  "POST /api/history/merge": writes(() => ({ ok: true, merged: [], moved: [], archivesMoved: false, itemTimeEditsDropped: [], ownItemTimeEditsDropped: [], readersNotTold: [] })),
  "POST /api/history/item-times": writes((req) => RECORDS.get((req.body as { serviceKey: string }).serviceKey) ?? null),
  "POST /api/history/item-counted": writes(() => ({ ok: true })),
  "DELETE /api/service-timeline/:key": writes((req) => ({ deleted: true, records: [decodeURIComponent(req.path.split("/").pop()!)] })),
});

/** Every write the page sent, in order. */
const sentWrites = (): Sent[] => net.requests.filter((r) => r.method !== "GET").map((r) => ({ method: r.method, url: r.url, body: r.body as Record<string, unknown> }));

/** A promise the test resolves by hand: a request held in flight. */
function held() {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  return { gate, release };
}

const { render, fireEvent, act } = await appProviders();

after(teardown);

const text = (el: Element) => (el.textContent ?? "").replace(/\s+/g, " ").trim();

const buttonLater = (root: Element, label: string, why: string) =>
  eventually(() => {
    const found = [...root.querySelectorAll("button")].find((b) => text(b) === label || text(b).includes(label));
    assert.ok(found, why);
    return found as HTMLButtonElement;
  });

/** The NEWEST toast: toasts linger across tests in one jsdom document. */
const toasts = () => [...document.querySelectorAll(".text-footnote")].map(text);

const title = (root: Element) => text(root.querySelector('[data-testid="history-service-header"] .text-title3') ?? root);

const posted = (path: string) => sentWrites().filter((s) => s.url === path);

describe("History: an edit belongs to the service it was opened for", () => {
  let ServiceHistorySection: typeof import("./service-history-section.js").ServiceHistorySection;

  before(async () => {
    ({ ServiceHistorySection } = await import("./service-history-section.js"));
  });

  beforeEach(() => resetClientCaches());
  afterEach(() => {
    // The attendance list is read as a summary; the route names its parameter and not its value.
    for (const read of net.sent("GET /api/attendance/history?summary")) assert.equal(read.query.get("summary"), "1");
  });

  async function mount(server: Server) {
    current = server;
    net.requests.length = 0;
    const view = render(<ServiceHistorySection />);
    await settle();
    await settle();
    return view;
  }

  async function open(view: { container: HTMLElement }, name: string) {
    fireEvent.click(await buttonLater(view.container, name, `the row for ${name} never rendered`));
    await settle();
    await eventually(() => assert.equal(title(view.container), name, `${name}'s page never opened`));
  }

  async function back(view: { container: HTMLElement }) {
    fireEvent.click(await buttonLater(view.container, "← All services", "no way back to the list"));
    await settle();
  }

  test("a window form opened on one service is not open, or saved, on the next", async () => {
    const server: Server = {};
    const view = await mount(server);
    await open(view, "First Service");
    fireEvent.click(await buttonLater(view.container, "Edit times", "no Edit times button"));
    await settle();
    assert.ok(view.container.querySelector('input[type="time"]'), "Edit times opened no form on the first service");

    await back(view);
    await open(view, "Second Service");

    // If the form followed the operator here, its Save is the wrong-service
    // write: press it, so the assertion below is about what reached the server.
    const save = [...view.container.querySelectorAll("button")].find((b) => text(b) === "Save");
    if (save) {
      fireEvent.click(save);
      await settle();
    }
    assert.deepEqual(
      posted("/api/history/window").map((s) => s.body),
      [],
      "the first service's times were sent as an edit to the second",
    );
    assert.equal(view.container.querySelectorAll('input[type="time"]').length, 0, "the edit form is still open on the next service");
  });

  test("a merge panel opened on one service is not open on the next", async () => {
    const server: Server = {};
    const view = await mount(server);
    await open(view, "First Service");
    fireEvent.click(await buttonLater(view.container, "Merge…", "no Merge button"));
    await settle();
    const picker = await eventually(() => {
      const found = view.container.querySelector("select");
      assert.ok(found, "the merge panel never opened");
      return found;
    });
    fireEvent.change(picker, { target: { value: B } });
    await settle();

    await back(view);
    await open(view, "Second Service");
    assert.equal(
      [...view.container.querySelectorAll("button")].filter((b) => text(b) === "Merge + delete this").length,
      0,
      "the merge panel opened on the first service is still open on the second",
    );
  });

  test("a merge whose chosen service has gone is refused out loud, not silently dropped", async () => {
    const server: Server = {};
    const view = await mount(server);
    await open(view, "First Service");
    fireEvent.click(await buttonLater(view.container, "Merge…", "no Merge button"));
    await settle();
    const picker = await eventually(() => {
      const found = view.container.querySelector("select");
      assert.ok(found, "the merge panel never opened");
      return found;
    });
    fireEvent.change(picker, { target: { value: B } });
    await settle();

    // The chosen target is deleted elsewhere while the panel is open.
    act(() => FakeEventSource.last!.push("service-timeline:removed", { serviceKey: B }));
    await settle();

    const before = toasts().length;
    fireEvent.click(await buttonLater(view.container, "Merge + delete this", "the merge panel closed"));
    await settle();
    assert.deepEqual(posted("/api/history/merge"), [], "a merge was sent into a service that is gone");
    await eventually(() =>
      assert.match(toasts().slice(before).join(" | "), /merge/i, "pressing Merge did nothing and said nothing"),
    );
  });

  test("a merge confirmed after the page moved off its service is refused, not sent", async () => {
    const server: Server = {};
    const view = await mount(server);
    await open(view, "First Service");
    fireEvent.click(await buttonLater(view.container, "Merge…", "no Merge button"));
    await settle();
    fireEvent.change(view.container.querySelector("select")!, { target: { value: B } });
    await settle();
    fireEvent.click(await buttonLater(view.container, "Merge + delete this", "no Merge + delete this"));
    await settle();
    const go = await buttonLater(document.querySelector('[role="alertdialog"]')!, "Merge + delete this", "the merge was never confirmed");

    // While the confirm is up, the source is removed elsewhere and the page
    // leaves it.
    act(() => FakeEventSource.last!.push("service-timeline:removed", { serviceKey: A }));
    await settle();

    const before = toasts().length;
    fireEvent.click(go);
    await settle();
    assert.deepEqual(posted("/api/history/merge"), [], "the merge was sent for a service the page had already left");
    await eventually(() =>
      assert.match(toasts().slice(before).join(" | "), /not sent/i, "the refused merge said nothing"),
    );
  });

  test("a confirmed trim the server refuses again asks again, with what would go now", async () => {
    let sent = 0;
    const would = (n: string) => reply(409, { error: `That window would delete ${n} recorded outside it. Nothing was changed.`, code: "trims-data" });
    const server: Server = {
      answer: (s) => (s.url !== "/api/history/window" ? undefined : [would("1 timeline item"), would("6 timeline items"), undefined][sent++]),
    };
    const view = await mount(server);
    await open(view, "First Service");
    fireEvent.click(await buttonLater(view.container, "Edit times", "no Edit times button"));
    await settle();
    fireEvent.change(view.container.querySelector<HTMLInputElement>('input[type="time"]')!, { target: { value: "09:05" } });
    fireEvent.click(await buttonLater(view.container, "Save", "no Save button"));
    await eventually(() => assert.match(document.body.textContent ?? "", /would delete 1 timeline item recorded/));
    fireEvent.click(await buttonLater(document.body, "Trim", "the trim was never confirmed"));
    await eventually(() => assert.match(document.body.textContent ?? "", /would delete 6 timeline items recorded/, "not asked again"));
    fireEvent.click(await buttonLater(document.body, "Trim", "the second question had no Trim"));
    await eventually(() => assert.deepEqual(posted("/api/history/window").map((s) => s.body.trim ?? false), [false, true, true]));
  });

  test("a trim confirmed after the page moved off its service is refused, not sent", async () => {
    const server: Server = {
      answer: (s) =>
        s.url === "/api/history/window" && !s.body.trim
          ? reply(409, { error: "That window would delete 1 timeline item recorded outside it. Nothing was changed.", code: "trims-data" })
          : undefined,
    };
    const view = await mount(server);
    await open(view, "First Service");
    fireEvent.click(await buttonLater(view.container, "Edit times", "no Edit times button"));
    await settle();
    const start = view.container.querySelector<HTMLInputElement>('input[type="time"]')!;
    fireEvent.change(start, { target: { value: "09:05" } });
    fireEvent.click(await buttonLater(view.container, "Save", "no Save button"));
    await settle();
    const trim = await buttonLater(document.body, "Trim", "the trim was never confirmed");

    // While the confirm is up, the service is removed elsewhere and the page
    // leaves it.
    act(() => FakeEventSource.last!.push("service-timeline:removed", { serviceKey: A }));
    await settle();

    const before = toasts().length;
    fireEvent.click(trim);
    await settle();
    assert.deepEqual(
      posted("/api/history/window").map((s) => s.body.trim ?? false),
      [false],
      "the trim was sent for a service the page had already left",
    );
    await eventually(() =>
      assert.match(toasts().slice(before).join(" | "), /not (sent|saved)/i, "the refused trim said nothing"),
    );
  });

  /** Hold every write to `path` until released; answer the rest at once. */
  function holding(path: string) {
    const h = held();
    const server: Server = { answer: async (s) => (s.url === path ? (await h.gate, undefined) : undefined) };
    return { server, release: h.release };
  }

  for (const [label, path] of [
    ["Save", "/api/history/window"],
    ["Recalculate", "/api/history/recalc"],
  ] as const) {
    test(`a double-click on ${label} sends one request`, async () => {
      const { server, release } = holding(path);
      const view = await mount(server);
      await open(view, "First Service");
      fireEvent.click(await buttonLater(view.container, "Edit times", "no Edit times button"));
      await settle();
      // A real change, so Save has something to send.
      fireEvent.change(view.container.querySelector<HTMLInputElement>('input[type="time"]')!, { target: { value: "09:05" } });
      // Two clicks before React re-renders, as a real double-click lands.
      const button = await buttonLater(view.container, label, `no ${label} button`);
      fireEvent.click(button);
      fireEvent.click(button);
      await settle();
      assert.equal(posted(path).length, 1, `two ${label} requests were sent for one double-click`);
      // Re-queried: a disabled Button with a tooltip is re-wrapped, so the
      // element clicked above is not the one on the page now.
      assert.ok((await buttonLater(view.container, label, `${label} went away`)).disabled, `${label} stays enabled while its request is out`);
      release();
      await settle();
      // Save closes the form when it lands; Recalculate stays and comes back.
      await eventually(() => {
        const now = [...view.container.querySelectorAll("button")].find((x) => text(x) === label);
        assert.ok(!now?.disabled, `${label} never came back`);
      });
    });
  }

  test("Rebuild from raw cannot be sent again while one is out", async () => {
    const { server, release } = holding("/api/history/rebuild");
    const view = await mount(server);
    await open(view, "First Service");
    fireEvent.click(await buttonLater(view.container, "Rebuild from raw", "no Rebuild button"));
    await settle();
    fireEvent.click(await buttonLater(document.querySelector('[role="alertdialog"]')!, "Rebuild", "the rebuild was never confirmed"));
    await settle();
    fireEvent.click(await buttonLater(view.container, "Rebuild from raw", "Rebuild went away"));
    await settle();
    assert.equal(document.querySelectorAll('[role="alertdialog"]').length, 0, "a second rebuild confirm opened while the first rebuild was out");
    assert.equal(posted("/api/history/rebuild").length, 1);
    release();
    await settle();
  });

  test("Merge cannot be sent again while one is out", async () => {
    const { server, release } = holding("/api/history/merge");
    const view = await mount(server);
    await open(view, "First Service");
    fireEvent.click(await buttonLater(view.container, "Merge…", "no Merge button"));
    await settle();
    fireEvent.change(view.container.querySelector("select")!, { target: { value: B } });
    await settle();
    fireEvent.click(await buttonLater(view.container, "Merge + delete this", "no Merge + delete this"));
    await settle();
    fireEvent.click(await buttonLater(document.querySelector('[role="alertdialog"]')!, "Merge + delete this", "the merge was never confirmed"));
    await settle();
    fireEvent.click(await buttonLater(view.container, "Merge + delete this", "the merge panel closed"));
    await settle();
    assert.equal(document.querySelectorAll('[role="alertdialog"]').length, 0, "a second merge confirm opened while the first merge was out");
    assert.equal(posted("/api/history/merge").length, 1);
    release();
    await settle();
  });

  test("Reset waits for a Save on the same row", async () => {
    const { server, release } = holding("/api/history/item-times");
    const view = await mount(server);
    await open(view, "First Service");
    fireEvent.click(await buttonLater(view.container, "Edit times", "no Edit times button"));
    await settle();
    const row = "First Service welcome";
    fireEvent.change(view.container.querySelector<HTMLInputElement>(`input[aria-label="Started — ${row}"]`)!, {
      target: { value: "09:01:00" },
    });
    await settle();
    fireEvent.click(view.container.querySelector<HTMLButtonElement>(`button[aria-label="Save times — ${row}"]`)!);
    await settle();
    const reset = view.container.querySelector<HTMLButtonElement>(`button[aria-label="Reset times — ${row}"]`);
    assert.ok(reset, "the edited row offers no Reset");
    fireEvent.click(reset);
    await settle();
    assert.equal(posted("/api/history/item-times").length, 1, "Reset sent a second write for a row whose Save was still out");
    assert.ok(reset.disabled, "Reset stays enabled while the row's Save is out");
    release();
    await settle();
  });

  for (const close of ["Save", "Cancel", "Merge…", "Edit times"] as const) {
    test(`${close} asks before it drops a row's unsaved times`, async () => {
      const server: Server = {};
      const view = await mount(server);
      await open(view, "First Service");
      fireEvent.click(await buttonLater(view.container, "Edit times", "no Edit times button"));
      await settle();
      const started = 'input[aria-label="Started — First Service sermon"]';
      fireEvent.change(view.container.querySelector<HTMLInputElement>(started)!, { target: { value: "09:20:00" } });
      await settle();

      // The form's or the header's own button, not a row's (those carry an
      // aria-label).
      fireEvent.click([...view.container.querySelectorAll("button")].find((b) => text(b) === close && !b.getAttribute("aria-label"))!);
      await settle();
      const dialog = document.querySelector('[role="alertdialog"]');
      assert.ok(dialog, `${close} dropped the typed row times without asking`);
      assert.match(text(dialog), /unsaved/i);
      assert.deepEqual(sentWrites().filter((s) => s.url.startsWith("/api/history/")), [], "something was sent before the operator answered");

      // Keep them: the form and the typing stay.
      fireEvent.click(await buttonLater(dialog, "Cancel", "the confirm offers no way back"));
      await settle();
      assert.equal(view.container.querySelector<HTMLInputElement>(started)?.value, "09:20:00", "the typed time was lost anyway");
    });
  }

  test("a refused delete leaves the service listed, even when the list cannot be re-read", async () => {
    let listDown = false;
    const server: Server = {
      answer: (s) => (s.method === "DELETE" ? reply(409, { error: "That service is recording right now." }) : undefined),
      read: (url) => {
        if (listDown && (url === "/api/service-timeline" || url === "/api/attendance/history?summary=1")) {
          throw new TypeError("fetch failed");
        }
        return undefined;
      },
    };
    const view = await mount(server);
    await open(view, "First Service");
    listDown = true;
    fireEvent.click(await buttonLater(view.container, "Delete", "no Delete button"));
    await settle();
    fireEvent.click(await buttonLater(document.querySelector('[role="alertdialog"]')!, "Delete", "the delete was never confirmed"));
    await settle();
    await settle();
    assert.equal(sentWrites().filter((s) => s.method === "DELETE").length, 1, "the delete was never sent");
    await eventually(() => assert.match(toasts().join(" | "), /Couldn't delete/, "the refusal was not shown"));
    assert.ok(
      [...view.container.querySelectorAll("button")].some((b) => text(b).includes("First Service")),
      "the refused service is gone from the page although it is still on disk",
    );
  });

  test("a delete that removed the record before another store refused does not put the row back", async () => {
    const server: Server = {
      answer: (s) => {
        if (s.method !== "DELETE") return undefined;
        // The timing record goes and is announced; the attendance store refuses.
        act(() => FakeEventSource.last!.push("service-timeline:removed", { serviceKey: A }));
        return reply(500, { error: "The attendance record could not be deleted." });
      },
    };
    const view = await mount(server);
    await open(view, "First Service");
    fireEvent.click(await buttonLater(view.container, "Delete", "no Delete button"));
    await settle();
    fireEvent.click(await buttonLater(document.querySelector('[role="alertdialog"]')!, "Delete", "the delete was never confirmed"));
    await settle();
    await settle();
    await eventually(() => assert.match(toasts().join(" | "), /attendance record could not be deleted/, "the refusal was not shown"));
    assert.ok(
      ![...view.container.querySelectorAll("button")].some((b) => text(b).includes("First Service")),
      "a record the server announced deleted was put back on the page",
    );
  });

  test("a quick second click on an item's counted box is not sent while the first is out", async () => {
    const { server, release } = holding("/api/history/item-counted");
    const view = await mount(server);
    await open(view, "First Service");
    fireEvent.click(await buttonLater(view.container, "Edit times", "no Edit times button"));
    await settle();
    const box = () => view.container.querySelectorAll<HTMLButtonElement>('button[role="checkbox"]')[1]!;
    fireEvent.click(box());
    await settle();
    fireEvent.click(box());
    await settle();
    // Both clicks would send the same value: the box reads the record, and the
    // push that flips it has not landed.
    assert.deepEqual(
      posted("/api/history/item-counted").map((s) => s.body.counted),
      [false],
      "a second click sent the same value again while the first was out",
    );
    release();
    await settle();
  });

  test("a row save's late reply for one service is not drawn on the next", async () => {
    const h = held();
    const edited = { ...RECORDS.get(A)!, planTitle: "First Service (as saved)" };
    const server: Server = {
      answer: async (s) => (s.url === "/api/history/item-times" ? (await h.gate, edited) : undefined),
    };
    const view = await mount(server);
    await open(view, "First Service");
    fireEvent.click(await buttonLater(view.container, "Edit times", "no Edit times button"));
    await settle();
    const row = "First Service sermon";
    fireEvent.change(view.container.querySelector<HTMLInputElement>(`input[aria-label="Started — ${row}"]`)!, {
      target: { value: "09:20:00" },
    });
    await settle();
    fireEvent.click(view.container.querySelector<HTMLButtonElement>(`button[aria-label="Save times — ${row}"]`)!);
    await settle();
    assert.equal(posted("/api/history/item-times").length, 1, "the row's save was never sent");

    await back(view);
    await open(view, "Second Service");
    h.release();
    await settle();
    await settle();
    assert.equal(title(view.container), "Second Service", "the first service's reply was drawn on the second's page");
    assert.ok(!text(view.container).includes("First Service sermon"), "the first service's rundown is on the second's page");
  });

  test("a row save answered with something that is not a record leaves the service drawn as it was", async () => {
    const view = await mount({ answer: (s) => (s.url === "/api/history/item-times" ? { ok: true } : undefined) });
    await open(view, "First Service");
    fireEvent.click(await buttonLater(view.container, "Edit times", "no Edit times button"));
    await settle();
    fireEvent.change(view.container.querySelector<HTMLInputElement>('input[aria-label="Started — First Service welcome"]')!, { target: { value: "09:01:00" } });
    await settle();
    fireEvent.click(view.container.querySelector<HTMLButtonElement>('button[aria-label="Save times — First Service welcome"]')!);
    await eventually(() => assert.equal(posted("/api/history/item-times").length, 1));
    await settle();
    await settle();
    assert.equal(title(view.container), "First Service", "the answer was drawn as the service");
    assert.ok(view.container.querySelector('input[aria-label="Started — First Service sermon"]'), "the service's rows went");
  });

  test("leaving the service for the list asks before it drops a row's unsaved times", async () => {
    const server: Server = {};
    const view = await mount(server);
    await open(view, "First Service");
    fireEvent.click(await buttonLater(view.container, "Edit times", "no Edit times button"));
    await settle();
    const started = 'input[aria-label="Started — First Service sermon"]';
    fireEvent.change(view.container.querySelector<HTMLInputElement>(started)!, { target: { value: "09:20:00" } });
    await settle();

    await back(view);
    const dialog = document.querySelector('[role="alertdialog"]');
    assert.ok(dialog, "leaving the service dropped the typed row times without asking");
    fireEvent.click(await buttonLater(dialog, "Cancel", "the confirm offers no way back"));
    await settle();
    assert.equal(title(view.container), "First Service", "keeping the typing left the service anyway");
    assert.equal(view.container.querySelector<HTMLInputElement>(started)?.value, "09:20:00", "the typed time was lost anyway");

    await back(view);
    fireEvent.click(await buttonLater(document.querySelector('[role="alertdialog"]')!, "Discard", "no Discard"));
    await settle();
    await eventually(() => assert.ok(!view.container.querySelector('[data-testid="history-service-header"]'), "Discard did not leave the service"));
  });
});
