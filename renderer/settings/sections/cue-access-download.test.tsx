// The Access tab's two cards: Calling commands (tokens) and Home Assistant, and the
// Download YAML button on the second.
//
// Copy YAML writes to the clipboard, which is a secure-context browser API and
// fails on the plain-HTTP LAN address every real install answers on (see
// prod-insecure-context notes). Download YAML is a plain anchor instead, so
// what matters here is entirely in two attribute strings: the href it points
// at, and that `download` is set at all — jsdom cannot tell us whether the
// click actually saves a file, but it can tell us the anchor is wired to do
// so, which is the part a component that "renders but does nothing" gets
// wrong.

import assert from "node:assert/strict";
import { after, describe, test } from "node:test";

import { fakeNetwork } from "@main/services/fixtures/fake-network";

import { installRenderDom, settle as sharedSettle } from "../../test-dom.js";
import { appProviders } from "../../test-fixtures/app-providers.js";

const teardown = installRenderDom();

fakeNetwork({
  "GET /api/cues/tokens": { tokens: [] },
});

const { render, within } = await appProviders();
const { CueAccessCard } = await import("./companion-cues.js");

const settle = () => sharedSettle({ turns: 4 });

/** The cards of the latest mount: what they show is looked for inside them, and what must not be drawn anywhere in the whole document. */
let cards: HTMLElement;
async function mount(): Promise<void> {
  cards = render(<CueAccessCard />).container;
  await settle();
}

after(teardown);

describe("the Access cards", () => {
  test("are open, with no disclosure to press: the tab is the disclosure", async () => {
    await mount();
    assert.ok(within(cards).getByRole("heading", { name: "Calling commands" }));
    assert.ok(within(cards).getByRole("heading", { name: "Home Assistant" }));
    assert.ok(within(cards).getByRole("button", { name: /Mint/ }), "the Mint control is not on screen without opening anything");
    assert.equal(document.querySelectorAll("[aria-expanded]").length, 0, "something here still collapses");
  });
});

describe("the Download YAML control", () => {
  test("is a plain anchor to the Home Assistant route, with download set", async () => {
    await mount();
    const anchor = [...cards.querySelectorAll("a")].find(
      (a) => a.getAttribute("href") === "/api/cues/home-assistant.yaml",
    );
    assert.ok(anchor, "no anchor points at /api/cues/home-assistant.yaml");
    assert.equal(anchor!.getAttribute("download"), "", "the anchor is missing the download attribute");
    assert.equal(anchor!.textContent?.includes("Download YAML"), true);
  });
});
