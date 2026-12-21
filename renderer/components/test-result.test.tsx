// useConnectionTest, the state behind every Test button: an answer, a Test that
// throws as a failed answer, and an answer about settings that have since changed
// being dropped instead of drawn.
//
// The drop is the rule the integration dialog had alone: its Test was the only one
// that did it, and OSC and wireless drew a late answer about an address that was no
// longer on screen.

import { strict as assert } from "node:assert";
import { after, describe, test } from "node:test";

import { installDom, settle, unmountAndTeardown } from "../test-dom.js";

const teardown = installDom();
const { render, cleanup, fireEvent, screen } = await import("@testing-library/react");
const React = (await import("react")).default;
const { useConnectionTest } = await import("./test-result.js");

after(() => unmountAndTeardown(cleanup, teardown));

type Outcome = { ok: boolean; message?: string };

/** A panel with one Test whose answer the test releases by hand. */
function Harness({ run, onError }: { run: () => Promise<Outcome>; onError?: (e: unknown) => void }) {
  const t = useConnectionTest(run, onError);
  return React.createElement(
    "div",
    null,
    React.createElement("button", { onClick: () => void t.test() }, "test"),
    React.createElement("button", { onClick: t.invalidate }, "invalidate"),
    React.createElement("button", { onClick: t.clear }, "clear"),
    React.createElement("output", { "aria-label": "state" }, `${t.testing ? "testing" : "idle"}|${t.result ? `${t.result.ok}:${t.result.message ?? ""}` : "none"}`),
  );
}
const state = () => screen.getByLabelText("state").textContent;
const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

describe("useConnectionTest", () => {
  test("an answer is kept, and starting another takes it down first", async () => {
    let release: (o: Outcome) => void = () => {};
    let next: Promise<Outcome> = Promise.resolve({ ok: true, message: "first" });
    render(React.createElement(Harness, { run: () => next }));
    press("test");
    await settle();
    assert.equal(state(), "idle|true:first");
    next = new Promise((r) => (release = r));
    press("test");
    await settle();
    assert.equal(state(), "testing|none");
    release({ ok: false, message: "second" });
    await settle();
    assert.equal(state(), "idle|false:second");
    cleanup();
  });

  test("a Test that throws is a failed answer carrying the reason, and onError hears it", async () => {
    const heard: unknown[] = [];
    render(React.createElement(Harness, { run: () => Promise.reject(new Error("socket closed")), onError: (e) => heard.push(e) }));
    press("test");
    await settle();
    assert.equal(state(), "idle|false:socket closed");
    assert.equal(heard.length, 1);
    cleanup();
  });

  test("an answer that lands after invalidate() is dropped, and one after clear() is kept", async () => {
    let release: (o: Outcome) => void = () => {};
    render(React.createElement(Harness, { run: () => new Promise<Outcome>((r) => (release = r)) }));
    press("test");
    await settle();
    press("invalidate");
    release({ ok: true, message: "about the old settings" });
    await settle();
    assert.equal(state(), "idle|none", "an answer about settings that changed was drawn");
    press("test");
    await settle();
    press("clear");
    release({ ok: true, message: "still wanted" });
    await settle();
    assert.equal(state(), "idle|true:still wanted", "clear() dropped an answer still in flight");
    cleanup();
  });

  test("a second press while a Test is running is ignored", async () => {
    let calls = 0;
    let release: (o: Outcome) => void = () => {};
    render(React.createElement(Harness, { run: () => { calls++; return new Promise<Outcome>((r) => (release = r)); } }));
    press("test");
    press("test");
    await settle();
    assert.equal(calls, 1, "the second press started a second Test");
    release({ ok: true, message: "only one" });
    await settle();
    assert.equal(state(), "idle|true:only one");
    cleanup();
  });

  test("after invalidate() a new Test starts, and the stale one finishing does not end it", async () => {
    const releases: Array<(o: Outcome) => void> = [];
    render(React.createElement(Harness, { run: () => new Promise<Outcome>((r) => releases.push(r)) }));
    press("test");
    await settle();
    press("invalidate");
    press("test");
    await settle();
    assert.equal(releases.length, 2, "a Test about the new settings could not start");
    releases[0]({ ok: true, message: "stale" });
    await settle();
    assert.equal(state(), "testing|none", "the stale run switched testing off under the new one");
    releases[1]({ ok: true, message: "fresh" });
    await settle();
    assert.equal(state(), "idle|true:fresh");
    cleanup();
  });
});
