// The export dialog, rendered.
//
// What is under test is the thing an operator can get wrong without noticing:
// the Download link's query string. The checklist is only as good as the URL it
// builds — a switch that flips and a href that does not is a control that
// renders and does nothing, which is the failure this repo has shipped before.
//
// NOT unit-tested here, and driven in a real browser against a real server
// instead: that the dialog opens from the Plan page's button, that the anchor
// actually downloads (jsdom does not navigate, and has no Content-Disposition),
// and that the segmented control and the switches read as pressed — jsdom loads
// no stylesheet, so the accent fill on the chosen segment is not observable at
// all. See the commit for the requests driven and what came back.

import assert from "node:assert/strict";
import { describe, test, after, beforeEach } from "node:test";
import { fakeNetwork, reply } from "@main/services/fixtures/fake-network";
import { installDom } from "../../test-dom.js";
import { appProviders } from "../../test-fixtures/app-providers.js";

const teardown = installDom();

const { render, fireEvent, act, within } = await appProviders();

after(teardown);

const { ExportPlanDialog, planExportHref } = await import("./export-plan-dialog.js");

const PREVIEW = {
  serviceTypeName: "Sunday AM",
  views: 3,
  boards: 2,
  rows: 14,
  patchVariants: [{ sheetName: "Analog", variantName: "Sunday rig" }],
  presets: 4,
  serviceCueLayouts: 1,
};

/** The dialog reads its counts over HTTP. Answered here rather than mocked at
 *  the api layer, so the real invoke() and the real query hook both run. Every
 *  request is recorded: a preview that never refetches is invisible on screen,
 *  because the stub answers both scopes with the same body. */
let preview: () => unknown = () => PREVIEW;
const net = fakeNetwork({ "GET /api/plans/export/preview?serviceTypeId&slots": () => preview() });
/** Every URL the dialog asked for. */
const asked = (): string[] => net.requests.map((r) => r.url);

/** What the preview answers: `body`, or a 400 with it. */
function serve(body: unknown, ok = true): void {
  preview = ok ? () => body : () => reply(400, body);
}

// api.ts arms AbortSignal.timeout(15000) on every request. No test here
// waits that long, but the TIMER outlives the test, and firing it after
// installDom's teardown threw "parameter 1 is not of type Event" out of a
// finished test. A controller's signal never fires and holds no timer.
const realTimeout = AbortSignal.timeout;
AbortSignal.timeout = () => new AbortController().signal;
after(() => {
  AbortSignal.timeout = realTimeout;
});
beforeEach(() => {
  preview = () => PREVIEW;
  net.requests.length = 0;
});

/** The open dialog: what it shows is looked for inside it, and what it must not show in the whole document. */
const dialog = (): HTMLElement => {
  const el = document.querySelector<HTMLElement>('[role="dialog"]');
  assert.ok(el, "the dialog is not open");
  return el;
};

function open(
  types: { id: string; name: string; itemTypeColors: never[] }[] = [{ id: "st-1", name: "Sunday AM", itemTypeColors: [] }],
  defaultServiceTypeId = "st-1",
) {
  return render(
    <ExportPlanDialog open onOpenChange={() => {}} serviceTypes={types as never} defaultServiceTypeId={defaultServiceTypeId} />,
  );
}

function href(): string {
  return document.querySelector('[role="dialog"]')?.querySelector('[data-testid="plan-export-download"]')?.getAttribute("href") ?? "";
}

/**
 * Poll until the Download link's query satisfies `want`.
 *
 * Polled rather than read once: the counts arrive over HTTP, and a click on a
 * switch is a React state update that has not been committed by the time the
 * click() call returns. Reading the href immediately after either read the
 * loading state or the value from before the click — which is exactly the bug
 * this file exists to catch, so it must not be the way the test passes.
 */
async function download(want: RegExp = /./): Promise<string> {
  for (let i = 0; i < 200; i++) {
    const h = href();
    if (h && want.test(h)) return h;
    await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
  }
  throw new Error(`the Download link never matched ${want}; it was "${href() || "absent"}"`);
}

/** A click that React has committed by the time it resolves. */
async function press(el: Element): Promise<void> {
  await act(async () => { fireEvent.click(el); });
}

describe("the download link reflects the checklist", () => {
  test("the defaults: this type's boards, the patch variant, no presets", async () => {
    serve(PREVIEW);
    open();
    const href = await download();
    assert.equal(href, "/api/plans/export?serviceTypeId=st-1&slots=type&patch=1&presets=0");
  });

  test("turning presets on puts them in the query", async () => {
    serve(PREVIEW);
    open();
    await download();
    await press(within(dialog()).getByLabelText("Include the slot presets"));
    assert.match(await download(/presets=/), /presets=1/);
  });

  test("turning the patch variant off takes it out", async () => {
    serve(PREVIEW);
    open();
    await download();
    await press(within(dialog()).getByLabelText("Include the patch sheet variant"));
    assert.match(await download(/patch=0/), /patch=0/);
  });

  test("the other slots scope changes the query, not just the button", async () => {
    serve(PREVIEW);
    open();
    await download();
    await press(within(dialog()).getByRole("button", { name: "Every type on those views" }));
    assert.match(await download(/slots=all/), /slots=all/);
  });

  test("a type with no patch variant cannot turn one on", async () => {
    // The switch is disabled AND the query says 0: a checklist row that reads as
    // on with nothing behind it would promise a section the file does not have.
    serve({ ...PREVIEW, patchVariants: [] });
    open();
    const href = await download();
    assert.match(href, /patch=0/);
    const sw = within(dialog()).getByLabelText("Include the patch sheet variant") as HTMLButtonElement;
    assert.equal(sw.disabled, true, "the switch is offered with nothing to include");
  });
});

describe("the preview follows the slots scope", () => {
  test("flipping the segment asks the server again, for the other scope", async () => {
    // The counts differ between the two scopes. Keyed on the service type
    // alone, the query never refetched: the boards and rows line sat still
    // while the file the Download link points at grew.
    serve(PREVIEW);
    open();
    await download();
    const before = asked().filter((u) => u.includes("/api/plans/export/preview")).length;
    await press(within(dialog()).getByRole("button", { name: "Every type on those views" }));
    for (let i = 0; i < 200; i++) {
      if (asked().some((u) => u.includes("/api/plans/export/preview") && u.includes("slots=all"))) break;
      await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
    }
    const previews = asked().filter((u) => u.includes("/api/plans/export/preview"));
    assert.equal(previews.length, before + 1, `the preview was asked ${previews.length} times: ${previews.join(", ")}`);
    assert.match(previews.at(-1)!, /slots=all/);
  });

  test("the first ask carries the default scope rather than leaving it off", async () => {
    serve(PREVIEW);
    open();
    await download();
    assert.match(asked().find((u) => u.includes("/api/plans/export/preview"))!, /serviceTypeId=st-1&slots=type/);
  });
});

describe("the counts", () => {
  test("come from the preview, so the dialog cannot disagree with the file", async () => {
    serve(PREVIEW);
    open();
    await download();
    assert.ok(!!within(dialog()).queryByText("2 boards, 14 rows"), "the board and row counts are not on screen");
    assert.ok(!!within(dialog()).queryByText("Analog: Sunday rig"), "the patch variant is not named");
    assert.ok(!!within(dialog()).queryByText(/4 saved arrangements/), "the preset count is not on screen");
  });

  test("a preview that fails says so and offers no Download", async () => {
    // Downloading anyway would navigate to the same 400 the preview just got.
    serve({ error: "nothing to export for Youth" }, false);
    open();
    for (let i = 0; i < 200 && !within(dialog()).queryByRole("alert"); i++) {
      await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
    }
    assert.equal(within(dialog()).queryByRole("alert")?.textContent, "nothing to export for Youth");
    assert.equal(document.querySelectorAll('[role="alert"]').length, 1, "something else alerts too");
    assert.ok(
      !document.querySelector('[data-testid="plan-export-download"]'),
      "a Download link that navigates to a 400 is worse than none",
    );
    // Let the failed query finish settling before the test returns. Without it
    // node:test reports "asynchronous activity after the test ended" from inside
    // react-query's error path and fails the whole FILE.
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
  });
});

describe("the query string itself", () => {
  test("is built from the choices and nothing else", () => {
    assert.equal(
      planExportHref("st-2", { slots: "all", patch: false, presets: true }),
      "/api/plans/export?serviceTypeId=st-2&slots=all&patch=0&presets=1",
    );
  });

  test("escapes a service type id rather than pasting it in", () => {
    assert.match(planExportHref("a&b=c", { slots: "type", patch: true, presets: false }), /serviceTypeId=a%26b%3Dc/);
  });
});

describe("what the dialog opens on", () => {
  test("a default the picker does not offer gives way to the first type it does", async () => {
    // The allowlist can hide the type the machine is on. Seeding from it exported
    // a type whose row the picker did not have, so it showed blank.
    serve(PREVIEW);
    open([{ id: "st-2", name: "Youth", itemTypeColors: [] }], "st-hidden");
    assert.match(await download(), /serviceTypeId=st-2&/);
    assert.ok(asked().every((u) => !u.includes("st-hidden")), `it asked about the hidden type: ${asked().join(" ")}`);
  });

  test("with no types it says so rather than spinning forever", async () => {
    serve(PREVIEW);
    open([], "st-1");
    assert.match(dialog().textContent ?? "", /No service types to export\./);
    assert.equal(
      /Working out what is in it/.test(document.body.textContent ?? ""),
      false,
      "the spinner runs for a query that is disabled and never answers",
    );
  });
});
