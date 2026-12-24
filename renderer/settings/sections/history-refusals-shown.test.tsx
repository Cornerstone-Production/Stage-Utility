// History: an edit the server REFUSES is shown as a refusal, not as a failure.
//
// Every edit route answers 409 `{ error, code }` when the service is recording
// (`live`) or its record is still open with nothing ticking (`recording-open`).
// That is the app working as designed: the operator reads the server's sentence,
// alone, and nothing goes on /log. Any other failure keeps its "… failed: …"
// toast and its /log line.
//
// One table over every handler that sends a History edit: window, recalculate,
// rebuild, merge, delete, an item's times, an item counted. Driven through the
// real renderer/lib/api.ts, the real confirm dialog and the real client-log
// (observed as the POST to /api/log/client it makes), so the assertion is on what
// the operator reads and what reached the server's log.

import { strict as assert } from "node:assert";
import { after, before, beforeEach, describe, test } from "node:test";

import { eventually, installDom, resetClientCaches, settle, unmountAndTeardown } from "../../test-dom.js";
import { FakeEventSource } from "../../test-fixtures/fake-event-source.js";
import { ok, reply, type ClientLogLine } from "../../test-fixtures/fetch-log.js";

const teardown = installDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const DATE = "2026-09-17";
const at = (hhmm: string) => new Date(`${DATE}T${hhmm}:00`).toISOString();

const A = "st1:plan-a:t-a";
const B = "st1:plan-b:t-b";

function service(key: string, title: string, start: string, mid: string, end: string) {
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
    items: [
      { itemId: `${key}:sermon`, title: `${title} sermon`, sequence: 0, plannedLengthSec: 1800, startedAt: at(mid), endedAt: at(end), actualDurationSec: 3600 },
    ],
  };
}

const RECORDS = new Map([
  [A, service(A, "First Service", "09:00", "09:15", "10:15")],
  [B, service(B, "Second Service", "11:00", "11:15", "12:15")],
]);

const LIVE = "That service is recording right now — it cannot be changed until it ends.";
const OPEN = "This service is still being recorded and Planning Center is not answering. It can be edited once Planning Center is back.";

interface Answer {
  status: number;
  body: Record<string, unknown>;
}

/** The fake server: every History write is answered with `refusal`; reads are the records. */
function installFetch(refusal: { current: Answer }, logs: ClientLogLine[], writes: string[]) {
  (globalThis as unknown as { fetch: unknown }).fetch = async (input: unknown, init?: { method?: string; body?: string }) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url === "/api/log/client") {
      logs.push(JSON.parse(init?.body ?? "{}") as ClientLogLine);
      return ok({});
    }
    // Only the History edits are refused; the page's own subscription POSTs are not.
    if (method !== "GET" && !(url.startsWith("/api/history/") || url.startsWith("/api/service-timeline/"))) return ok({});
    if (method !== "GET") {
      writes.push(`${method} ${url}`);
      return reply(refusal.current.status, refusal.current.body);
    }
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

const { render, cleanup, fireEvent } = await import("@testing-library/react");
const React = (await import("react")).default;
const { ConfirmHost, Toaster } = await import("../../components/ui/index.js");
const { TooltipProvider } = await import("../../test-fixtures/tooltip-with-queries.js");

after(() => unmountAndTeardown(cleanup, teardown));

const text = (el: Element) => (el.textContent ?? "").replace(/\s+/g, " ").trim();
const toasts = () => [...document.querySelectorAll("[data-su-toast] .text-footnote")].map(text);
const title = (root: Element) => text(root.querySelector('[data-testid="history-service-header"] .text-title3') ?? root);

const buttonLater = (root: Element, label: string, why: string) =>
  eventually(() => {
    const found = [...root.querySelectorAll("button")].find((b) => text(b) === label || text(b).includes(label));
    assert.ok(found, why);
    return found as HTMLButtonElement;
  });

type View = { container: HTMLElement };

const confirmDialog = (label: string) =>
  buttonLater(document.querySelector('[role="alertdialog"]')!, label, `the ${label} confirm never offered its button`);

/** Each History edit: how the operator makes it, and the toast prefix a real failure wears. */
const HANDLERS: { name: string; path: string; failedPrefix: string; press: (view: View) => Promise<void> }[] = [
  {
    name: "window (Save times)",
    path: "POST /api/history/window",
    failedPrefix: "Couldn't update times",
    async press(view) {
      fireEvent.click(await buttonLater(view.container, "Edit times", "no Edit times button"));
      await settle();
      fireEvent.change(view.container.querySelector<HTMLInputElement>('input[type="time"]')!, { target: { value: "09:05" } });
      fireEvent.click(await buttonLater(view.container, "Save", "no Save button"));
    },
  },
  {
    name: "recalculate",
    path: "POST /api/history/recalc",
    failedPrefix: "Recalculate failed",
    async press(view) {
      fireEvent.click(await buttonLater(view.container, "Edit times", "no Edit times button"));
      await settle();
      fireEvent.click(await buttonLater(view.container, "Recalculate", "no Recalculate button"));
    },
  },
  {
    name: "rebuild from raw",
    path: "POST /api/history/rebuild",
    failedPrefix: "Rebuild failed",
    async press(view) {
      fireEvent.click(await buttonLater(view.container, "Rebuild from raw", "no Rebuild from raw button"));
      await settle();
      fireEvent.click(await confirmDialog("Rebuild"));
    },
  },
  {
    name: "merge",
    path: "POST /api/history/merge",
    failedPrefix: "Merge failed",
    async press(view) {
      fireEvent.click(await buttonLater(view.container, "Merge…", "no Merge button"));
      await settle();
      fireEvent.change(await eventually(() => {
        const found = view.container.querySelector("select");
        assert.ok(found, "the merge panel never opened");
        return found;
      }), { target: { value: B } });
      await settle();
      fireEvent.click(await buttonLater(view.container, "Merge + delete this", "no Merge + delete this"));
      await settle();
      fireEvent.click(await confirmDialog("Merge + delete this"));
    },
  },
  {
    name: "delete",
    path: `DELETE /api/service-timeline/${encodeURIComponent(A)}`,
    failedPrefix: "Couldn't delete that recording",
    async press(view) {
      fireEvent.click(await buttonLater(view.container, "Delete", "no Delete button"));
      await settle();
      fireEvent.click(await confirmDialog("Delete"));
    },
  },
  {
    name: "an item's times",
    path: "POST /api/history/item-times",
    failedPrefix: "Couldn't update this item",
    async press(view) {
      fireEvent.click(await buttonLater(view.container, "Edit times", "no Edit times button"));
      await settle();
      const row = "First Service sermon";
      fireEvent.change(view.container.querySelector<HTMLInputElement>(`input[aria-label="Started — ${row}"]`)!, { target: { value: "09:20:00" } });
      await settle();
      fireEvent.click(view.container.querySelector<HTMLButtonElement>(`button[aria-label="Save times — ${row}"]`)!);
    },
  },
  {
    name: "an item counted",
    path: "POST /api/history/item-counted",
    failedPrefix: "Couldn't update",
    async press(view) {
      fireEvent.click(await buttonLater(view.container, "Edit times", "no Edit times button"));
      await settle();
      const box = await eventually(() => {
        const found = view.container.querySelector('[aria-label$="the service timers"]');
        assert.ok(found, "Edit times never showed the counted checkbox");
        return found;
      });
      fireEvent.click(box);
    },
  },
];

describe("History: a refused edit is a refusal, not a failure", () => {
  let ServiceHistorySection: typeof import("./service-history-section.js").ServiceHistorySection;

  before(async () => {
    ({ ServiceHistorySection } = await import("./service-history-section.js"));
  });

  beforeEach(async () => {
    cleanup();
    await resetClientCaches();
  });

  /** Mount, open First Service, press the control, and return what the operator saw and what was logged. */
  async function run(h: (typeof HANDLERS)[number], answer: Answer) {
    const logs: ClientLogLine[] = [];
    const writes: string[] = [];
    installFetch({ current: answer }, logs, writes);
    const view = render(
      React.createElement(
        TooltipProvider,
        null,
        React.createElement(ServiceHistorySection),
        React.createElement(ConfirmHost),
        React.createElement(Toaster),
      ),
    );
    await settle();
    await settle();
    fireEvent.click(await buttonLater(view.container, "First Service", "the row never rendered"));
    await settle();
    await eventually(() => assert.equal(title(view.container), "First Service", "the service page never opened"));
    const before = toasts().length;
    await h.press(view);
    await settle();
    await settle();
    await eventually(() => assert.ok(writes.includes(h.path), `${h.path} was never sent; sent: ${writes.join(", ") || "nothing"}`));
    await eventually(() => assert.ok(toasts().length > before, "no toast followed the press"));
    return { view, logs, shown: toasts().slice(before) };
  }

  for (const h of HANDLERS) {
    for (const [code, sentence] of [["live", LIVE], ["recording-open", OPEN]] as const) {
      test(`${h.name}: a 409 ${code} shows the sentence alone and logs nothing`, async (t) => {
        const { logs, shown } = await run(h, { status: 409, body: { error: sentence, code } });
        t.after(() => cleanup());
        assert.deepEqual(shown, [sentence], `the refusal was not shown as the sentence alone: ${JSON.stringify(shown)}`);
        assert.ok(!/failed|couldn't/i.test(shown.join(" ")), `the refusal wears a failure prefix: ${shown.join(" | ")}`);
        assert.deepEqual(logs, [], `a refusal was logged as a client failure: ${JSON.stringify(logs)}`);
      });
    }

    for (const [name, answer] of [
      ["a 500", { status: 500, body: { error: "The disk is full." } }],
      ["a 409 with another code", { status: 409, body: { error: "The disk is full.", code: "unsaved" } }],
      ["a 409 with no code", { status: 409, body: { error: "The disk is full." } }],
      ["a 400", { status: 400, body: { error: "The disk is full.", code: "live" } }],
    ] as [string, Answer][]) {
      test(`${h.name}: ${name} still says "${h.failedPrefix}: …" and logs`, async (t) => {
        const { logs, shown } = await run(h, answer);
        t.after(() => cleanup());
        assert.deepEqual(shown, [`${h.failedPrefix}: The disk is full.`]);
        assert.equal(logs.filter((l) => l.tag === "history" && l.message.includes("The disk is full.")).length, 1, `the failure was not logged once: ${JSON.stringify(logs)}`);
      });
    }
  }

  test("a refused delete keeps the operator on the service they were looking at", async (t) => {
    const del = HANDLERS.find((h) => h.name === "delete")!;
    const { view } = await run(del, { status: 409, body: { error: LIVE, code: "live" } });
    t.after(() => cleanup());
    await eventually(() => assert.equal(title(view.container), "First Service", "the refusal dropped the operator back to the list"));
    assert.ok(
      [...view.container.querySelectorAll("button")].some((b) => text(b).includes("Delete")),
      "the service page is not showing its Delete button after the refusal",
    );
  });
});
