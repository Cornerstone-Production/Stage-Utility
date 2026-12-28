// A save that did not land has to say so.
//
// Four call sites over two surfaces stored a chosen glyph with a bare
// `void invoke("icons:setIcon", …)`. The picker closes on the click, so a
// rejected save changed nothing, said nothing, and left an unhandled rejection
// behind — the operator picks an icon, watches the menu shut, and the icon is
// the one it was. All four now go through saveIcon, which is what this drives.
//
// Rendered against the real Toaster rather than a spy: what is being guarded is
// that the operator SEES something, and a spy on the store would pass on a
// message that never reached the screen.

import assert from "node:assert/strict";
import { after, beforeEach, describe, test } from "node:test";

import { fakeNetwork } from "@main/services/fixtures/fake-network";
import { installDom } from "../test-dom.js";

const teardown = installDom();

let failWith: Error | null = null;
const net = fakeNetwork({
  "POST /api/icon-glyph": () => {
    if (failWith) throw failWith;
    return DEFAULT_STAGE_STATE;
  },
  // A dead network fails the page's log line too, which saveIcon must survive.
  "POST /api/log/client": () => {
    if (failWith) throw failWith;
    return {};
  },
});
/** Every icon write, in order — the migration is an ordering claim about two. */
const glyphWrites = () => net.sent("POST /api/icon-glyph").map((req) => req.body as { key: string; glyph: string });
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

const { appProviders } = await import("../test-fixtures/app-providers.js");
const { render, act } = await appProviders();
const { DEFAULT_STAGE_STATE } = await import("../main/test-render-ctx.js");
const { saveIcon } = await import("./editable-icon.js");
const { until, actUntil } = await import("../test-fixtures/integrations-harness.js");

beforeEach(() => {
  failWith = null;
  net.requests.length = 0;
});
after(teardown);

describe("storing a chosen glyph", () => {
  test("a refused save reaches the operator", async () => {
    // The Toaster is the base's: any render draws it.
    render(null);
    failWith = new Error("the icon store is read-only");

    saveIcon("display-invented-1", "Star");
    // actUntil(), not until(): the condition reads rendered text, so every
    // update React lands between polls has to be inside an act scope or it is
    // reported as escaping one. Wrapping a single until() in one continuous
    // act() is the trap — React would hold back the very toast the poll is
    // waiting to see, and it would spin to its 5000ms cap every time.
    await actUntil(
      () => /Could not change the icon/.test(document.body.textContent ?? ""),
      () => "a refused save never reached the operator as a toast",
    );

    assert.match(
      document.body.textContent ?? "",
      /Could not change the icon/,
      "the save was refused and nothing said so — the menu just closed",
    );
    assert.match(
      document.body.textContent ?? "",
      /read-only/,
      "the operator is told a save failed but not what the server said",
    );
    // The toast is gone in four seconds; /log is what an operator reads the
    // next morning. The line is a POST to the client-log route, not console.
    assert.deepEqual(net.logs, [{ tag: "icons", message: "could not change the icon (display-invented-1): the icon store is read-only" }]);
  });

  test("a save that lands says nothing, so the surface is quiet in normal use", async () => {
    // The Toaster is the base's: any render draws it.
    render(null);

    saveIcon("display-invented-1", "Star");
    // Proving an ABSENCE cannot poll for it directly — "not yet" and "never"
    // look the same. Waiting for the write instead is enough: nothing on the
    // success path can call toast.error(), so once the (fake) server has seen
    // the write, no later toast is coming.
    await act(async () => {
      await until(() => glyphWrites().length >= 1, () => "the icon save never reached the (fake) server");
    });

    assert.equal(
      /Could not change the icon/.test(document.body.textContent ?? ""),
      false,
      "a successful save raised an error toast",
    );
  });
});

describe("a key that moved", () => {
  // A Screens card showing a control surface was re-keyed from the output id to
  // the view id with no fallback and no migration. The operator's glyph stopped
  // being found and the entry they had set was left behind, read by nothing.
  // The read falls back (useEditableIcon); the WRITE is what moves it.
  test("the save lands under the new key FIRST, then clears the old one", async () => {
    saveIcon("view-invented-9", "Star", "display-invented-1");
    await until(
      () => glyphWrites().length >= 2,
      () => `the migration did not write both keys — saw ${JSON.stringify(glyphWrites())}`,
    );

    // Exact, and in order. A floor would pass on a clear that never fired, and
    // the order is the whole safety property: clearing first and then failing to
    // write would delete the operator's choice.
    assert.deepEqual(
      glyphWrites(),
      [
        { key: "view-invented-9", glyph: "Star" },
        { key: "display-invented-1", glyph: "" },
      ],
      "the glyph was not migrated off the key it used to live under",
    );
  });

  test("but a save that fails leaves the old entry exactly where it is", async () => {
    // The Toaster is the base's: any render draws it.
    render(null);
    failWith = new Error("the icon store is read-only");

    saveIcon("view-invented-9", "Star", "display-invented-1");
    // A negative claim (the clear must NEVER fire) again — waiting for the
    // first write is enough: it fails, so the .then() that would clear the
    // legacy key is skipped for good, not merely not-yet-run.
    await act(async () => {
      await until(() => glyphWrites().length >= 1, () => "the icon save never reached the (fake) server");
    });

    assert.deepEqual(
      glyphWrites(),
      [{ key: "view-invented-9", glyph: "Star" }],
      "a failed save still cleared the old entry — the operator's icon is gone from both keys",
    );
  });

  test("and a legacy key equal to the current one is not cleared straight afterwards", async () => {
    // The non-console card, where the key never moved. Clearing here would erase
    // the entry the same call just wrote.
    saveIcon("display-invented-1", "Star", "display-invented-1");
    // Same shape: legacyKey === key means saveIcon's own check returns before a
    // second write is even attempted, so the first write settling is enough.
    await until(() => glyphWrites().length >= 1, () => "the icon save never reached the (fake) server");

    assert.deepEqual(glyphWrites(), [{ key: "display-invented-1", glyph: "Star" }]);
  });
});
