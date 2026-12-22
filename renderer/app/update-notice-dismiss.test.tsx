// Dismissing the after-update dialog when the server will not take it.
//
// A failed dismiss was only written to /log: the dialog stayed up with nothing
// said, a button that did nothing. And Escape or a click outside the dialog
// dismiss too, so one landing while the Dismiss request was out posted a second.
//
// Every version string is invented.

import { strict as assert } from "node:assert";
import { after, afterEach, describe, test } from "node:test";

import { eventually, installDom, settle, unmountAndTeardown } from "../test-dom.js";
import { ok, reply, stubFetchWithLog } from "../test-fixtures/fetch-log.js";

const teardown = installDom();

class StubEventSource {
  readyState = 0;
  addEventListener(): void {}
  removeEventListener(): void {}
  close(): void {}
}
(globalThis as unknown as { EventSource: unknown }).EventSource = StubEventSource;

const { render, screen, cleanup, fireEvent } = await import("@testing-library/react");
const React = (await import("react")).default;
const { UpdateNotices } = await import("./update-notices.js");

after(() => unmountAndTeardown(cleanup, teardown));

const NOTICE = { version: "v9.9.0", fromVersion: "9.8.1", notes: [], lines: ["a change"], at: "2020-01-01T00:00:00.000Z" };
let restore = () => {};
afterEach(async () => {
  cleanup();
  restore();
  await settle();
});

/** Mount the dialog with `dismiss` answering each POST to the dismiss route. */
async function mount(dismiss: () => Promise<unknown>) {
  const posts: string[] = [];
  const f = stubFetchWithLog(async (url, init) => {
    if (url.includes("/api/update/notices/dismiss") && init?.method === "POST") {
      posts.push(url);
      return dismiss();
    }
    if (url.includes("/api/update/notices")) return ok({ justUpdated: NOTICE });
    return ok({});
  });
  restore = f.restore;
  render(React.createElement(UpdateNotices));
  await eventually(() => assert.ok(screen.queryByText(/Updated to v9\.9\.0/), "the dialog never drew"));
  return { posts, logs: f.logs };
}

describe("a dismiss the server refuses", () => {
  test("says so in the dialog and on /log, and the dialog stays", async () => {
    const { posts, logs } = await mount(async () => reply(500, { error: "disk full" }));
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await eventually(() => assert.ok(screen.queryByRole("alert"), "the dialog said nothing about the failure"));
    assert.match(screen.getByRole("alert").textContent ?? "", /disk full/);
    assert.equal(posts.length, 1);
    assert.ok(logs.some((l) => l.tag === "updater" && l.message.includes("disk full")), `nothing on /log: ${JSON.stringify(logs)}`);
    assert.ok(screen.queryByText(/Updated to v9\.9\.0/), "the dialog closed on a dismiss that failed");
    assert.equal((screen.getByRole("button", { name: "Dismiss" }) as HTMLButtonElement).disabled, false, "Dismiss cannot be tried again");
  });
});

describe("a dismiss already in flight", () => {
  test("is not posted a second time by Escape", async () => {
    // Answered with a refusal once released, which keeps the dialog up: a dialog
    // that closed stalled this file for a minute under jsdom, and the number of
    // posts is all that is asserted here.
    let release = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const { posts } = await mount(async () => { await gate; return reply(500, { error: "disk full" }); });
    try {
      fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
      await settle();
      fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
      await settle();
      assert.equal(posts.length, 1, `Escape posted a second dismiss: ${posts.length} in all`);
    } finally {
      release();
    }
    await eventually(() => assert.ok(screen.queryByRole("alert"), "the refusal never showed"));
    assert.equal(posts.length, 1, `dismissed ${posts.length} times`);
  });
});
