// stageplots-backgrounds-card.test.tsx — what the Backgrounds card does with an open PDF
// and with a PDF kept on the server when the upload does not finish.
//
// The card holds a PDF document (a worker) and, in the page picker, one object URL per
// thumbnail. Both are released when the picker closes; they were not when the operator
// left the page with it open. And a PDF is kept on the
// server before its page is rendered and converted, so a failure after that leaves it
// there with no background using it: the server's tidy removes it within the hour (there
// is no route that deletes a PDF alone), and the card says so and logs it.
//
// What is NOT here: pdf.js itself (jsdom has no canvas; the fake PDF below stands in) and
// how the picker looks, which is driven in a browser.

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import { errorMessage } from "@main/services/errors";
import type { StagePlotsView } from "@main/types/stageplots";

import { eventually, installRenderDom, settle, unmountAndTeardown, mountInAct } from "../../test-dom.js";
import { alerts, ok, reply, stubFetchWithLog } from "../../test-fixtures/fetch-log.js";

const teardown = installRenderDom();

const { render, screen, cleanup, fireEvent, act } = await import("@testing-library/react");
const React = await import("react");
const { BackgroundsCard } = await import("./stageplots-backgrounds-card.js");
const { ConfirmHost, TooltipProvider } = await import("../../components/ui/index.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(cleanup);

const DOC = { backgrounds: [], venues: [], plots: [] } as unknown as StagePlotsView;

/** Run a save the way the page does: its value, or the sentence to show. */
const save = async <T,>(run: () => Promise<T>) => {
  try {
    return { ok: true as const, value: await run() };
  } catch (err) {
    return { ok: false as const, error: errorMessage(err) };
  }
};

function fakePdf(pages: number, { renderFails = false } = {}) {
  const state = { destroyed: 0 };
  return {
    state,
    pdf: {
      pages,
      renderPage: async (page: number) => {
        if (renderFails) throw new Error("the page would not draw");
        return new Blob([`page ${page}`], { type: "image/png" });
      },
      destroy: () => {
        state.destroyed++;
      },
    },
  };
}

/** Object URLs handed out and given back. */
function stubObjectUrls() {
  const made: string[] = [];
  const revoked: string[] = [];
  const realCreate = URL.createObjectURL;
  const realRevoke = URL.revokeObjectURL;
  URL.createObjectURL = () => {
    const u = `blob:thumb-${made.length}`;
    made.push(u);
    return u;
  };
  URL.revokeObjectURL = (u: string) => {
    revoked.push(u);
  };
  return {
    made,
    revoked,
    restore: () => {
      URL.createObjectURL = realCreate;
      URL.revokeObjectURL = realRevoke;
    },
  };
}

/** A server that keeps the PDF and answers the page's conversion as told. */
const server = (convert: { status: number }) =>
  stubFetchWithLog((url, init) => {
    if (init?.method === "POST" && url.includes("/api/stageplots/backgrounds/pdf")) return reply(201, { originalHash: "aaaaaaaaaaaaaaaa", bytes: 9 });
    if (init?.method === "POST" && url.includes("/api/stageplots/backgrounds")) {
      return convert.status === 200 ? ok({ id: "b1" }) : reply(convert.status, { error: "the converter is down" });
    }
    return ok({});
  });

async function mount(open: ReturnType<typeof fakePdf>, onSelect: (id: string) => void = () => {}) {
  const view = await mountInAct(
    render,
    React.createElement(
      TooltipProvider,
      null,
      React.createElement(BackgroundsCard, { doc: DOC, selectedId: null, onSelect, save, openPdf: async () => open.pdf }),
      React.createElement(ConfirmHost),
    ),
  );
  await settle();
  return view;
}

const choose = async () => {
  const file = new File(["%PDF-1.7 fake"], "Plan set.pdf", { type: "application/pdf" });
  fireEvent.change(screen.getByTestId("background-file"), { target: { files: [file] } });
  await settle({ turns: 4 });
};

test("leaving the page with the page picker open releases the PDF and every thumbnail", async () => {
  const f = server({ status: 200 });
  const urls = stubObjectUrls();
  const open = fakePdf(3);
  try {
    const view = await mount(open);
    await choose();
    await eventually(() => assert.equal(urls.made.length, 3, "the picker drew no thumbnails"));
    assert.equal(open.state.destroyed, 0, "the PDF was released while the picker was open");
    await act(async () => view.unmount());
    assert.equal(open.state.destroyed, 1, "the PDF was left open after the page went away");
    assert.deepEqual([...urls.revoked].sort(), [...urls.made].sort(), "thumbnail URLs were left behind");
  } finally {
    urls.restore();
    f.restore();
  }
});

test("a page that will not render says the PDF stays on the server, and logs it", async () => {
  const f = server({ status: 200 });
  const open = fakePdf(1, { renderFails: true });
  try {
    await mount(open);
    await choose();
    await eventually(() => assert.match(alerts(), /Couldn't render page 1 of Plan set\.pdf: the page would not draw/));
    assert.match(alerts(), /PDF stays on the server until the hourly tidy removes it/);
    assert.equal(open.state.destroyed, 1, "a failed one-page upload left the PDF open");
    assert.ok(
      f.logs.some((l) => l.tag === "stageplots" && /Plan set\.pdf.*stays on the server/.test(l.message)),
      `no [stageplots] line: ${JSON.stringify(f.logs)}`,
    );
  } finally {
    f.restore();
  }
});

test("a conversion the server refuses says the PDF stays on the server, and logs it", async () => {
  const f = server({ status: 500 });
  const open = fakePdf(1);
  try {
    await mount(open);
    await choose();
    await eventually(() => assert.match(alerts(), /the converter is down/));
    assert.match(alerts(), /PDF stays on the server until the hourly tidy removes it/);
    assert.ok(f.logs.some((l) => l.tag === "stageplots" && /stays on the server/.test(l.message)), `no [stageplots] line: ${JSON.stringify(f.logs)}`);
    assert.equal(open.state.destroyed, 1);
  } finally {
    f.restore();
  }
});
