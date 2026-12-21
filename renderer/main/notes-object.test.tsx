// A note's typing reaches the server: after a pause, when the object goes away
// before the pause is over, and when the tab is closed or reloaded inside it.
//
// The save waits SAVE_DEBOUNCE_MS so it is a sentence, not a keystroke. Switching
// view, or leaving the page in the app, unmounts the object; a timer that is only
// cleared then drops what was typed in the last moment, with no request and no
// toast. Closing or reloading the tab runs no React cleanup at all, so the
// unmount flush cannot catch it: api.ts flushes what is pending on pagehide, as a
// keepalive request, which the browser sends after the page has gone. Driven
// through the real component with fetch stubbed, so what is asserted is the
// request that left.
//
// NOT covered here: that a browser really sends a keepalive request after the
// page is torn down. jsdom has no page lifecycle. That was driven in Chrome against a
// real server: type, reload inside the pause, and the note is there after.

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import { installRenderDom, settle, unmountAndTeardown } from "../test-dom.js";
import { ok, stubFetchWithLog } from "../test-fixtures/fetch-log.js";

const teardown = installRenderDom();

const { render, screen, cleanup, fireEvent, act } = await import("@testing-library/react");
const React = (await import("react")).default;
const { NotesObject } = await import("./notes-objects.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(() => {
  cleanup();
  // The page "came back", so one test's tab close does not make the next test's writes keepalive.
  window.dispatchEvent(new window.Event("pageshow"));
});

/** Longer than the save's debounce. */
const PAST_DEBOUNCE_MS = 750;
const wait = (ms: number) => act(() => new Promise<void>((r) => setTimeout(r, ms)));

function note(objectId = "note-1") {
  return React.createElement(NotesObject, { objectId, config: {}, editable: true, all: {}, ts: {} });
}

/** Every POST /api/notes body, in order, and whether each asked to outlive the page. */
function captureSaves() {
  const saves: { objectId: string; content: { text?: string } }[] = [];
  const keepalive: boolean[] = [];
  const f = stubFetchWithLog((url, init) => {
    if (url.endsWith("/api/notes") && init?.method === "POST") {
      saves.push(JSON.parse(String(init.body)));
      keepalive.push(init.keepalive === true);
    }
    return ok({});
  });
  return { saves, keepalive, logs: f.logs, restore: f.restore };
}

/** What the browser fires on a tab close, a reload or a navigation away. */
const pagehide = () => act(() => { window.dispatchEvent(new window.Event("pagehide")); });

const type = (text: string) => fireEvent.change(screen.getByRole("textbox", { name: "Notes" }), { target: { value: text } });

test("typing saves once, the last text, after a pause", async () => {
  const net = captureSaves();
  try {
    render(note());
    type("Wal");
    type("Walk-in");
    assert.equal(net.saves.length, 0, "saved on a keystroke");
    await wait(PAST_DEBOUNCE_MS);
    assert.deepEqual(net.saves, [{ objectId: "note-1", content: { text: "Walk-in" } }]);
  } finally {
    net.restore();
  }
});

test("leaving before the pause is over still saves what was typed", async () => {
  const net = captureSaves();
  try {
    const view = render(note());
    type("Pastor mic on stand");
    view.unmount();
    await settle();
    assert.deepEqual(net.saves, [{ objectId: "note-1", content: { text: "Pastor mic on stand" } }], "the note typed just before leaving was not sent");
    await wait(PAST_DEBOUNCE_MS);
    assert.equal(net.saves.length, 1, "the timer sent it a second time");
  } finally {
    net.restore();
  }
});

test("the save goes to the object the text was typed into", async () => {
  const net = captureSaves();
  try {
    const view = render(note("note-a"));
    type("For A");
    view.rerender(note("note-b"));
    await wait(PAST_DEBOUNCE_MS);
    assert.deepEqual(net.saves, [{ objectId: "note-a", content: { text: "For A" } }]);
  } finally {
    net.restore();
  }
});

test("closing the tab inside the pause sends the note, as a keepalive request, once", async () => {
  const net = captureSaves();
  try {
    const view = render(note());
    type("Camera 2 is down");
    assert.equal(net.saves.length, 0, "saved before the pause was over");
    await pagehide();
    await settle();
    assert.deepEqual(net.saves, [{ objectId: "note-1", content: { text: "Camera 2 is down" } }], "the note typed just before the tab closed was not sent");
    assert.deepEqual(net.keepalive, [true], "not sent as a keepalive request: an ordinary one is cancelled with the page");
    await wait(PAST_DEBOUNCE_MS);
    view.unmount();
    await settle();
    assert.equal(net.saves.length, 1, "the timer or the unmount sent it a second time");
  } finally {
    net.restore();
  }
});

test("an ordinary save is not a keepalive request", async () => {
  const net = captureSaves();
  try {
    render(note());
    type("Walk-in");
    await wait(PAST_DEBOUNCE_MS);
    assert.deepEqual(net.keepalive, [false]);
    await pagehide();
    await settle();
    assert.equal(net.saves.length, 1, "a page hide with nothing pending sent a write");
  } finally {
    net.restore();
  }
});

test("a note too big for a keepalive request is still sent, and says so on /log", async () => {
  const net = captureSaves();
  try {
    render(note());
    const big = "x".repeat(70_000);
    type(big);
    await pagehide();
    await settle();
    assert.equal(net.saves.length, 1, "a note over the keepalive limit was dropped");
    assert.equal(net.saves[0].content.text, big);
    assert.deepEqual(net.keepalive, [false], "a body over the keepalive limit was sent with keepalive, which the browser refuses outright");
    assert.ok(
      net.logs.some((l) => l.tag === "api" && /keepalive/.test(l.message) && /\/api\/notes/.test(l.message)),
      `nothing on /log said the write may be lost: ${JSON.stringify(net.logs)}`,
    );
  } finally {
    net.restore();
  }
});

test("a page that stays (a bfcache restore) goes back to ordinary requests", async () => {
  const net = captureSaves();
  try {
    render(note());
    type("First");
    await pagehide();
    await settle();
    await act(async () => { window.dispatchEvent(new window.Event("pageshow")); });
    type("Second");
    await wait(PAST_DEBOUNCE_MS);
    assert.deepEqual(net.saves.map((x) => x.content.text), ["First", "Second"]);
    assert.deepEqual(net.keepalive, [true, false], "the page came back and kept sending keepalive requests");
  } finally {
    net.restore();
  }
});

/** Every POST /api/notes held until the test answers it, in the order they were sent. */
function holdSaves() {
  const answers: (() => void)[] = [];
  const net = stubFetchWithLog((url, init) => {
    if (!(url.endsWith("/api/notes") && init?.method === "POST")) return ok({});
    return new Promise((resolve) => answers.push(() => resolve(ok({}))));
  });
  return { answers, restore: net.restore };
}

const box = () => screen.getByRole("textbox", { name: "Notes" }) as HTMLTextAreaElement;
/** The note as the server's broadcast hands it back. */
const echo = (text: string) => React.createElement(NotesObject, { objectId: "note-1", config: {}, editable: true, all: { "note-1": { text } }, ts: {} });

// A save settling used to mark the note as no longer being typed, whatever was
// typed after it, so the broadcast of that earlier save replaced the newer text.
test("the echo of an earlier save does not paint over typing still waiting to be saved", async () => {
  const net = holdSaves();
  try {
    const view = render(note());
    type("Walk");
    await wait(PAST_DEBOUNCE_MS);
    assert.equal(net.answers.length, 1, "the first save did not go");
    type("Walk-in"); // its own save is still in the pause
    await act(async () => net.answers[0]!());
    view.rerender(echo("Walk"));
    await settle();
    assert.equal(box().value, "Walk-in", "the first save's echo replaced typing still waiting to be saved");
  } finally {
    net.restore();
  }
});

test("the echo of an earlier save does not paint over a later save still in flight, and the server is followed once all have settled", async () => {
  const net = holdSaves();
  try {
    const view = render(note());
    type("Walk");
    await wait(PAST_DEBOUNCE_MS);
    type("Walk-in");
    await wait(PAST_DEBOUNCE_MS);
    assert.equal(net.answers.length, 2, "both saves did not go");
    await act(async () => net.answers[0]!());
    view.rerender(echo("Walk"));
    await settle();
    assert.equal(box().value, "Walk-in", "the first save's echo replaced the second, still in flight");

    await act(async () => net.answers[1]!());
    view.rerender(echo("Changed elsewhere"));
    await settle();
    assert.equal(box().value, "Changed elsewhere", "the note stopped following the server once every save had settled");
  } finally {
    net.restore();
  }
});

test("stored content the page cannot draw shows an empty note rather than blanking the screen", async () => {
  // Text that was not text, stored before POST /api/notes checked it, made React
  // throw "Objects are not valid as a React child" and took the screen down.
  render(React.createElement(NotesObject, { objectId: "note-9", config: {}, editable: false, all: { "note-9": { text: { a: 1 } } } as never, ts: {} }));
  await settle();
  assert.equal(document.body.textContent?.includes("[object Object]"), false);
});
