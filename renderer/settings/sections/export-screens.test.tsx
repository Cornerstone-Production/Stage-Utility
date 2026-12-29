// The export picker: what a tick brings with it, what the panel says the file will hold, and
// what it asks the server for.
//
// NOT unit-tested here, and driven in a real browser against a real server instead: that the
// file is saved under the server's name (jsdom does not download), that the two lists stand
// side by side and stack on a phone, and that a locked or half tick looks like one (jsdom
// loads no stylesheet).

import assert from "node:assert/strict";
import { after, describe, test } from "node:test";

import { fakeNetwork, reply } from "@main/services/fixtures/fake-network";
import type { Output } from "@main/types/views";

import { installRenderDom } from "../../test-dom.js";
import { appProviders } from "../../test-fixtures/app-providers.js";
import { layoutView } from "../../test-fixtures/layout-view.js";

const teardown = installRenderDom();
const { render, screen, cleanup, fireEvent, act, waitFor } = await appProviders();
const { ExportScreens } = await import("./export-screens.js");
after(teardown);

const STRIP = layoutView("view-strip", "Lower strip");
const TWO = layoutView("view-two", "Two big",
  { type: "video", feedId: "program" }, { type: "video", feedId: "wide" }, { type: "video", feedId: "wide" },
  { type: "view-embed", viewId: "view-strip" }, { type: "image", src: "/layout-images/a.png" });
const WALL = layoutView("view-wall", "Producer", { type: "screen-embed", outputId: "display-1" }, { type: "slots-grid", boardId: "b-1" });
const CLOCK = layoutView("view-clock", "Rehearsal clock");
const VIEWS = [STRIP, WALL, CLOCK, TWO];
const OUTPUTS: Output[] = [
  { id: "display-1", name: "Stage left", viewId: "view-clock" },
  { id: "display-3", name: "Lobby TV", viewId: "view-two" },
  { id: "display-4", name: "Producer wall", viewId: "view-wall" },
];
const FEEDS = [{ id: "program", name: "Program" }, { id: "wide", name: "Wide" }, { id: "drums", name: "Drums" }];

let answer: () => unknown = () => reply(200, { kind: "stage-utility-screens" });
const net = fakeNetwork({ "GET /api/outputs/export?screens&views": () => answer() });

function open(over: Partial<Parameters<typeof ExportScreens>[0]> = {}) {
  net.requests.length = 0;
  let closed = 0;
  const page = (more: typeof over) => <ExportScreens outputs={OUTPUTS} views={VIEWS} allViews={VIEWS} feeds={FEEDS} onClose={() => { closed += 1; }} {...over} {...more} />;
  const r = render(page({}));
  return { ...r, change: (more: typeof over) => r.rerender(page(more)), closed: () => closed, text: () => r.container.textContent ?? "" };
}
const box = (name: string) => screen.getByRole("checkbox", { name });
const press = (el: HTMLElement) => fireEvent.click(el);
const state = (name: string) => box(name).getAttribute("aria-checked");
const saveButton = () => screen.getByRole("button", { name: /^Export/ }) as HTMLButtonElement;
const described = (el: HTMLElement) => document.getElementById(el.getAttribute("aria-describedby") ?? "")?.textContent;

describe("what a tick brings", () => {
  test("a ticked screen ticks and locks its view, which says what it comes with", () => {
    open();
    assert.equal(state("Two big"), "false");
    press(box("Lobby TV"));
    assert.equal(state("Two big"), "true");
    assert.equal(box("Two big").getAttribute("aria-disabled"), "true");
    assert.equal(described(box("Two big")), "Comes with Lobby TV");
    // Reachable by keyboard and read out, but it does nothing: a disabled one would be skipped.
    assert.equal((box("Two big") as HTMLButtonElement).disabled, false);
    press(box("Two big"));
    assert.equal(state("Two big"), "true");
    press(box("Lobby TV"));
    assert.equal(state("Two big"), "false", "it stayed once nothing brought it");
  });

  test("a view another brings by embedding it is ticked and locked too", () => {
    open();
    press(box("Two big"));
    assert.equal(state("Lower strip"), "true");
    assert.equal(described(box("Lower strip")), "Comes with Two big");
  });

  test("the group tick is empty, partial and full, and ticks or clears its list", () => {
    open();
    assert.equal(state("All screens"), "false");
    press(box("Lobby TV"));
    assert.equal(state("All screens"), "mixed");
    press(box("All screens"));
    assert.equal(state("All screens"), "true");
    for (const o of OUTPUTS) assert.equal(state(o.name), "true");
    press(box("All screens"));
    assert.equal(state("All screens"), "false");
    assert.equal(state("Lobby TV"), "false");
  });

  test("an embedded screen that is not ticked is offered, and the offer ticks it", () => {
    const m = open();
    press(box("Producer wall"));
    assert.ok(m.text().includes("Producer has an Embedded screen widget showing Stage left, which is not ticked."), m.text());
    press(screen.getByRole("button", { name: "Tick Stage left" }));
    assert.equal(state("Stage left"), "true");
    assert.equal(document.activeElement, box("Stage left"), "focus was lost with the offer");
    assert.ok(!m.text().includes("which is not ticked"));
  });
});

describe("what it says the file will hold", () => {
  test("counts everything once, and names the feeds whose addresses go in it", () => {
    const m = open();
    assert.ok(m.text().includes("Nothing ticked yet."));
    press(box("Lobby TV"));
    assert.ok(m.text().includes("The file will hold 1 screen, 2 views (including Lower strip, which Two big embeds), 1 image, 2 video feeds."), m.text());
    assert.ok(m.text().includes("The file will hold the network addresses and user names of these video feeds: Program, Wide. Passwords are never in it."), m.text());
    assert.equal(saveButton().textContent, "Export 1 screen and 2 views");
  });

  test("Export is off with nothing ticked", () => {
    open();
    assert.equal(saveButton().disabled, true);
    press(box("Rehearsal clock"));
    assert.equal(saveButton().disabled, false);
    press(box("Rehearsal clock"));
    assert.equal(saveButton().disabled, true);
  });
});

describe("Export", () => {
  test("asks for the screens and the views ticked themselves, and closes", async () => {
    const m = open();
    press(box("Lobby TV"));
    press(box("Rehearsal clock"));
    const { createObjectURL, revokeObjectURL } = URL;
    URL.createObjectURL = () => "blob:x";
    URL.revokeObjectURL = () => {};
    try {
      await act(async () => press(saveButton()));
      await waitFor(() => assert.equal(m.closed(), 1));
    } finally {
      Object.assign(URL, { createObjectURL, revokeObjectURL });
    }
    assert.deepEqual(net.requests.map((r) => r.url), ["/api/outputs/export?screens=display-3&views=view-clock"]);
  });

  test("a refusal keeps the panel open and says the server's reason", async () => {
    const why = "export — which video feeds have a password cannot be read. The key file is missing.";
    answer = () => reply(503, { error: why });
    const m = open();
    press(box("Lobby TV"));
    await act(async () => press(saveButton()));
    await waitFor(() => assert.equal(screen.getByRole("alert").textContent, why));
    assert.equal(m.closed(), 0);
    assert.equal(saveButton().disabled, false, "it cannot be tried again");
  });

  /** Press Export and hold the server's answer until the returned function is called. */
  async function pressHeld() {
    let release = () => {};
    answer = () => new Promise((done) => { release = () => done(reply(200, {})); });
    await act(async () => press(saveButton()));
    return () => act(async () => release());
  }

  test("a second press while it is being built asks for nothing more", async () => {
    open();
    press(box("Lobby TV"));
    const release = await pressHeld();
    assert.equal(saveButton().getAttribute("aria-disabled"), "true");
    await act(async () => press(saveButton()));
    assert.equal(net.requests.length, 1);
    cleanup();
    await release();
  });

  test("closed while the file is being built, it is given up: no file, no second close", async () => {
    const saved: unknown[] = [];
    const { createObjectURL, revokeObjectURL } = URL;
    URL.createObjectURL = (b) => { saved.push(b); return "blob:x"; };
    URL.revokeObjectURL = () => {};
    try {
      const m = open();
      press(box("Lobby TV"));
      const release = await pressHeld();
      m.unmount();
      assert.equal(net.requests[0]!.signal?.aborted, true, "the request was left running");
      await release();
      assert.equal(m.closed(), 0);
      assert.deepEqual(saved, []);
    } finally {
      Object.assign(URL, { createObjectURL, revokeObjectURL });
    }
  });

  test("a screen or view removed since it was ticked is not asked for", async () => {
    answer = () => reply(503, { error: "no" });
    const m = open();
    for (const name of ["Lobby TV", "Stage left", "Rehearsal clock"]) press(box(name));
    m.change({ outputs: OUTPUTS.slice(1), views: VIEWS.filter((v) => v !== CLOCK), allViews: VIEWS.filter((v) => v !== CLOCK) });
    await act(async () => press(saveButton()));
    assert.deepEqual(net.requests.map((r) => r.url), ["/api/outputs/export?screens=display-3&views="]);
  });
});
