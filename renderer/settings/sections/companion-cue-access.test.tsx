// A copy says whether it copied.
//
// The minted access token is shown once: "it is not stored and cannot be shown
// again". On plain HTTP the clipboard falls to execCommand, and execCommand can
// fail (focus moved, or the browser refused). The card toasted "Copied" without
// reading the result, so the operator pressed Done and lost a token that was
// never on their clipboard. Driven against the real card, the real Toaster and a
// copy that fails.
//
// NOT unit-tested here: the token stays selectable in full by hand (the <code>
// truncates by CSS, and jsdom loads no stylesheet), checked in a browser.

import assert from "node:assert/strict";
import { after, beforeEach, describe, test } from "node:test";

import { fakeNetwork } from "@main/services/fixtures/fake-network";

import { installDom } from "../../test-dom.js";
import { appProviders } from "../../test-fixtures/app-providers.js";

const teardown = installDom();

const net = fakeNetwork({
  "GET /api/cues/tokens": { tokens: [] },
  "POST /api/cues/tokens": { secret: "tokentoken", id: "t1" },
});
class FakeEventSource {
  static readonly CLOSED = 2;
  readyState = 1;
  addEventListener(): void {}
  removeEventListener(): void {}
  close(): void {
    this.readyState = 2;
  }
}
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { render, fireEvent, act } = await appProviders();
const { CueAccessCard } = await import("./companion-cues.js");
const { actUntil } = await import("../../test-fixtures/integrations-harness.js");

/** The card of the latest mount: what it shows is looked for inside it, and a toast, which is drawn into the body, in the whole document. */
let card: HTMLElement;
const cardText = () => card.textContent ?? "";
const text = () => document.body.textContent ?? "";

beforeEach(() => {
  net.requests.length = 0;
  Object.defineProperty(window, "isSecureContext", { value: false, configurable: true });
  delete (navigator as { clipboard?: unknown }).clipboard;
});
after(teardown);

async function mintAndCopy(copySucceeds: boolean): Promise<void> {
  document.execCommand = () => copySucceeds;
  card = render(<CueAccessCard />).container;
  const input = card.querySelector("input") as HTMLInputElement;
  fireEvent.change(input, { target: { value: "Home Assistant" } });
  await act(async () => {
    fireEvent.click([...card.querySelectorAll("button")].find((b) => b.textContent?.includes("Mint")) as HTMLElement);
  });
  await actUntil(() => cardText().includes("tokentoken"), () => "the minted token never appeared");
  const copy = [...card.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Copy") as HTMLElement;
  await act(async () => {
    fireEvent.click(copy);
  });
}

describe("copying the minted token", () => {
  test("a copy that did not copy says so, and the token stays on screen", async () => {
    await mintAndCopy(false);
    await actUntil(() => /could not copy/i.test(text()), () => "a failed copy never told the operator");

    assert.equal(/Copied/.test(text()), false, "said Copied for a copy that did not happen");
    assert.ok(cardText().includes("tokentoken"), "the one-time token left the screen after a failed copy");
    assert.ok(
      net.logs.some((l) => l.tag === "companion" && /could not copy/.test(l.message)),
      "the failed copy never reached /log",
    );
    assert.equal(
      net.logs.some((l) => l.message.includes("tokentoken")),
      false,
      "the minted token was written to the log",
    );
  });

  test("a copy that worked says Copied and logs nothing", async () => {
    await mintAndCopy(true);
    await actUntil(() => /Copied/.test(text()), () => "a good copy never said so");
    assert.deepEqual(net.logs, []);
  });
});
