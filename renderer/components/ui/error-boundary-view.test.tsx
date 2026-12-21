// A route's error screen says what went wrong, whatever was thrown.
//
// TanStack Router hands `errorComponent` whatever the route threw, and a throw
// is not always an Error: a loader can reject with a string, a fetch helper with
// a plain object. Reading `.message` off those rendered "Something went wrong"
// over a blank line, the one place the operator needed the reason.

import { strict as assert } from "node:assert";
import type { ReactElement } from "react";
import { after, afterEach, describe, test } from "node:test";

import { eventually, installDom, settle } from "../../test-dom.js";
import { captureClientLog } from "../../test-log-capture.js";

const teardown = installDom();

const { render, cleanup } = await import("@testing-library/react");
const { ErrorBoundary, ErrorBoundaryView } = await import("./error-boundary-view.js");

afterEach(() => cleanup());
after(() => teardown());

describe("the route error screen", () => {
  test("an Error shows its message", () => {
    const view = render(<ErrorBoundaryView error={new Error("disk full")} reset={() => {}} />);
    assert.ok(view.getByText("disk full"));
  });

  test("a thrown string shows the string", () => {
    const view = render(<ErrorBoundaryView error="plan 77003344 not found" reset={() => {}} />);
    assert.ok(view.getByText("plan 77003344 not found"));
  });
});

function Exploder({ secret }: { secret: string }): ReactElement {
  throw new Error(`could not draw ${secret.length} rows`);
}

describe("a crash reaches /log", () => {
  test("a render crash logs its message and component names, never its props", async () => {
    const log = captureClientLog();
    const realError = console.error;
    console.error = () => {}; // React reports the caught crash itself
    try {
      render(<ErrorBoundary tag="video"><Exploder secret="OPERATOR-DATA-IN-PROPS" /></ErrorBoundary>);
      await eventually(() => assert.equal(log.lines.length, 1, `lines: ${JSON.stringify(log.lines)}`));
    } finally {
      console.error = realError;
      log.restore();
    }
    const [line] = log.lines;
    assert.equal(line.tag, "video");
    assert.match(line.message, /could not draw 22 rows/);
    assert.match(line.message, /Exploder/, "the component stack is missing");
    assert.doesNotMatch(line.message, /OPERATOR-DATA-IN-PROPS/);
    assert.ok(line.message.length <= 300, "the server keeps 300 characters; the stack must be trimmed to fit");
  });

  test("a route's error screen logs what the route threw", async () => {
    const log = captureClientLog();
    try {
      render(<ErrorBoundaryView error="plan 77003344 not found" reset={() => {}} />);
      await eventually(() => assert.equal(log.lines.length, 1));
    } finally {
      log.restore();
    }
    assert.equal(log.lines[0].tag, "ui");
    assert.match(log.lines[0].message, /plan 77003344 not found/);
  });

  test("on the public ServiceCue page a crash stops at the console", async () => {
    // The route error screen is in the public bundle; the page there has no log to write to.
    document.documentElement.setAttribute("data-servicecue-public", "");
    const log = captureClientLog();
    const realWarn = console.warn;
    console.warn = () => {};
    try {
      render(<ErrorBoundaryView error="boom" reset={() => {}} />);
      await settle();
    } finally {
      console.warn = realWarn;
      log.restore();
      document.documentElement.removeAttribute("data-servicecue-public");
    }
    assert.deepEqual(log.lines, [], "a crash on the public page was sent to a host with no log");
  });
});
