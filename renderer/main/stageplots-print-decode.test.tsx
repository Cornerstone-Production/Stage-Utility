// Print opens on an engine with no Image.decode.
//
// The print waits for the plot's background before opening the dialog, so the
// page is not printed without it. It waited on img.decode(), which an older
// engine does not have: the call threw inside the async print, the dialog never
// opened and the sheet stayed mounted. Where decode is missing it now waits on
// the image's load or error event instead, and prints either way.
//
// What prints is not asserted (jsdom prints nothing); whether the dialog is asked
// for is.

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import { installRenderDom, unmountAndTeardown } from "../test-dom.js";

const teardown = installRenderDom();

const { renderHook, cleanup, act } = await import("@testing-library/react");
const { usePrintSheet } = await import("./stageplots-print.js");

const realImage = globalThis.Image;
const realPrint = window.print;
after(() => unmountAndTeardown(cleanup, teardown));
afterEach(() => {
  cleanup();
  (globalThis as { Image: unknown }).Image = realImage;
  window.print = realPrint;
});

/** An image element as an engine without decode() has it: it loads, or fails, and fires the event. */
function imageWithoutDecode(outcome: "load" | "error") {
  return class {
    private readonly listeners = new Map<string, (() => void)[]>();
    complete = false;
    addEventListener(name: string, fn: () => void): void {
      this.listeners.set(name, [...(this.listeners.get(name) ?? []), fn]);
    }
    removeEventListener(name: string, fn: () => void): void {
      this.listeners.set(name, (this.listeners.get(name) ?? []).filter((f) => f !== fn));
    }
    set src(_v: string) {
      setTimeout(() => {
        this.complete = true;
        for (const fn of this.listeners.get(outcome) ?? []) fn();
      }, 0);
    }
  };
}

async function printWith(Image: unknown): Promise<number> {
  (globalThis as { Image: unknown }).Image = Image;
  let printed = 0;
  window.print = () => { printed++; };
  const { result } = renderHook(() => usePrintSheet("/api/stageplots/bg.png"));
  await act(async () => {
    await Promise.race([result.current.print(), new Promise((r) => setTimeout(r, 1000))]);
  });
  return printed;
}

test("with no Image.decode, Print opens the dialog once the background has loaded", async () => {
  assert.equal(await printWith(imageWithoutDecode("load")), 1, "the print dialog never opened");
});

test("with no Image.decode, a background that fails to load still prints", async () => {
  assert.equal(await printWith(imageWithoutDecode("error")), 1, "the print dialog never opened");
});

test("control: with Image.decode, Print waits on it and opens the dialog", async () => {
  class WithDecode {
    src = "";
    decode(): Promise<void> {
      return Promise.resolve();
    }
  }
  assert.equal(await printWith(WithDecode), 1);
});
