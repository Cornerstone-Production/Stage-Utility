// The cue button has to SAY the state, and press the right half. Rendered,
// because the defect this guards is a lamp that lights for the wrong reason.
//
// NOT unit-tested here, and checked in a browser instead: how the button LOOKS.
// jsdom loads no stylesheet, so every CSS variable resolves to "" and every
// offsetHeight reads 0 — a guard over the green ring or the amber dashed ring
// would assert a string this file wrote to itself. The states are asserted
// through `data-state`, which is the same value the colours are chosen from.

import { strict as assert } from "node:assert";
import { after, describe, mock, test } from "node:test";

import { installDom, settle as sharedSettle, unmountAndTeardown } from "../test-dom.js";
import { FakeEventSource } from "../test-fixtures/fake-event-source.js";

const teardown = installDom();
(globalThis as { EventSource?: unknown }).EventSource = FakeEventSource;

const { render, cleanup, fireEvent, act } = await import("@testing-library/react");
const React = await import("react");
const { ObjectContent } = await import("./layout-renderer.js");
const { makeRenderCtx } = await import("./test-render-ctx.js");
const { cueButtonDeps, CUE_NOTE_MS } = await import("./cue-button.js");
type CuesLive = import("./use-cue-live.js").CuesLive;
type ManifestSwitch = CuesLive["manifest"]["switches"][number];
type LiveState = import("./use-cue-live.js").LiveState;

after(() => unmountAndTeardown(cleanup, teardown));

function live(over: Partial<ManifestSwitch> = {}, state?: LiveState): CuesLive {
  const sw: ManifestSwitch = {
    id: "haze",
    name: "Haze",
    room: "Stage",
    on: "haze_on",
    off: "haze_off",
    toggle: false,
    state: "off",
    available: true,
    stateSource: "companion:haze",
    ...over,
  };
  return {
    manifest: {
      version: 1,
      server: { name: "t", lanUrl: null },
      switches: [sw],
      buttons: [{ id: "confetti", name: "Confetti", room: "", cue: "confetti", available: true }],
    },
    states: new Map<string, LiveState>([["haze", state ?? { state: sw.state }]]),
  };
}

function mount(cues: CuesLive | null, cue: string, interactive = true, choosePress?: (id: string) => void) {
  cleanup();
  const ctx = makeRenderCtx({ cues, interactive, choosePress });
  const obj = {
    id: "o1",
    x: 0,
    y: 0,
    w: 0.1,
    h: 0.5,
    z: 1,
    config: { type: "cue-button", cue, showDevice: true },
    style: {},
  } as never;
  return render(React.createElement(ObjectContent as never, { o: obj, ctx }));
}

/**
 * Let the press settle: the call promise, React's state update, and the render
 * it schedules. One act turn that waits 20 ms rather than a single tick — with
 * a single tick the last setState landed after the test had ended, and node:test
 * reported the render as "asynchronous activity after the test ended" once the
 * dom was torn down.
 */
const settle = () => sharedSettle({ ms: 20 });

const stateOf = (container: HTMLElement) =>
  container.querySelector("[data-state]")?.getAttribute("data-state");

describe("cue button", () => {
  test("unbound says so and fires nothing", async () => {
    let calls = 0;
    cueButtonDeps.call = async () => {
      calls++;
      return { status: 200, ok: true, detail: "" };
    };
    const { container } = mount(live(), "");
    assert.match(container.textContent ?? "", /Unbound/);
    fireEvent.click(container.querySelector("button")!);
    await settle();
    assert.equal(calls, 0);
  });

  test("each state is named on the button", () => {
    // "idle", not "off": a momentary button at rest and a switch that is off
    // draw the same, which is what the state name says. (The plan's draft of
    // this case asserted "off", a name CueButtonState does not have.)
    assert.equal(stateOf(mount(live({}, { state: "off" }), "haze").container), "idle");
    assert.equal(stateOf(mount(live({}, { state: "on" }), "haze").container), "on");
    assert.equal(
      stateOf(mount(live({}, { state: "off", settling: true, commanded: "on" }), "haze").container),
      "settling",
    );
    const stale = mount(
      live({}, { state: "unknown", reason: "Companion: Connection Failure" }),
      "haze",
    );
    assert.equal(stateOf(stale.container), "stale");
    assert.match(stale.container.textContent ?? "", /Connection Failure/);
    assert.equal(stateOf(mount(live({ available: false }), "haze").container), "unavailable");
  });

  test("a switch that is off presses ON, one that is on presses OFF", async () => {
    const names: string[] = [];
    cueButtonDeps.call = async (n) => {
      names.push(n);
      return { status: 200, ok: true, detail: "dispatched" };
    };
    fireEvent.click(mount(live({}, { state: "off" }), "haze").container.querySelector("button")!);
    fireEvent.click(mount(live({}, { state: "on" }), "haze").container.querySelector("button")!);
    fireEvent.click(mount(live(), "confetti").container.querySelector("button")!);
    await settle();
    assert.deepEqual(names, ["haze_on", "haze_off", "confetti"]);
  });

  test("a reading nobody can trust presses ON, not the opposite of a guess", async () => {
    const names: string[] = [];
    cueButtonDeps.call = async (n) => {
      names.push(n);
      return { status: 200, ok: true, detail: "dispatched" };
    };
    fireEvent.click(
      mount(live({}, { state: "unknown", reason: "Connection Failure" }), "haze").container.querySelector(
        "button",
      )!,
    );
    await settle();
    assert.deepEqual(names, ["haze_on"]);
  });

  test("unavailable does not fire; a wall display does not fire", async () => {
    let calls = 0;
    cueButtonDeps.call = async () => {
      calls++;
      return { status: 200, ok: true, detail: "" };
    };
    fireEvent.click(mount(live({ available: false }), "haze").container.querySelector("button")!);
    fireEvent.click(mount(live(), "haze", false).container.querySelector("button")!);
    await settle();
    assert.equal(calls, 0);
  });

  test("a press that dispatched and failed says why", async () => {
    // The route answers 200 once the command ran, with ok: false when the device
    // call inside it failed. Silence there read as a press that worked.
    cueButtonDeps.call = async () => ({ status: 200, ok: false, detail: "Companion did not answer" });
    const { container } = mount(live(), "confetti");
    fireEvent.click(container.querySelector("button")!);
    await settle();
    assert.match(container.textContent ?? "", /Companion did not answer/);
  });

  test("a press answered as simulated says nothing was sent", async () => {
    // Automation's Simulate mode accepts the call and sends nothing, and a press
    // that did nothing must not look like one that did.
    cueButtonDeps.call = async () => ({ status: 200, ok: true, detail: "stage reset fired", simulated: true });
    const { container } = mount(live(), "confetti");
    fireEvent.click(container.querySelector("button")!);
    await settle();
    assert.match(container.textContent ?? "", /Simulated: nothing was sent/);
  });

  test("a failure note goes away by itself, and the device line comes back", async () => {
    // Said on the press and never cleared, it sat over the device sub-line (and over
    // "Turning on…") for the rest of the service after a one-off blip.
    cueButtonDeps.call = async () => {
      throw new Error("Failed to fetch");
    };
    const { container } = mount(live(), "haze");
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      fireEvent.click(container.querySelector("button")!);
      await settle();
      assert.match(container.textContent ?? "", /Could not reach the server/);
      await act(async () => mock.timers.tick(CUE_NOTE_MS - 1));
      assert.match(container.textContent ?? "", /Could not reach the server/, "cleared before its time was up");
      await act(async () => mock.timers.tick(1));
      assert.doesNotMatch(container.textContent ?? "", /Could not reach the server/, "the failure note never cleared");
      assert.match(container.textContent ?? "", /Haze/);
    } finally {
      mock.timers.reset();
    }
  });

  test("a refusal is shown, not swallowed", async () => {
    cueButtonDeps.call = async () => ({
      status: 409,
      error: "Not allowed during a service",
      reason: "service-live",
    });
    const { container } = mount(live(), "haze");
    fireEvent.click(container.querySelector("button")!);
    await settle();
    assert.match(container.textContent ?? "", /Not allowed during a service/);
  });

  test("a call that never answers is shown too", async () => {
    // The one case a caught error is the only evidence: the fetch itself threw,
    // so there is no body to read a reason out of.
    cueButtonDeps.call = async () => {
      throw new Error("Failed to fetch");
    };
    const { container } = mount(live(), "haze");
    fireEvent.click(container.querySelector("button")!);
    await settle();
    assert.match(container.textContent ?? "", /Could not reach the server/);
  });

  test("a confirmation the panel cannot give says where to go", async () => {
    cueButtonDeps.call = async () => ({ status: 202, detail: "awaiting confirmation" });
    const { container } = mount(live(), "haze");
    fireEvent.click(container.querySelector("button")!);
    await settle();
    assert.match(container.textContent ?? "", /confirmation/i);
  });
});

describe("the live tone", () => {
  // The INLINE colours ARE asserted. jsdom resolves no custom property, but it
  // keeps an inline `box-shadow: … var(--red-9)` verbatim, so "which token did
  // this button choose" is a real question it can answer — and it is the whole
  // decision the tone exists to make. What jsdom still cannot answer is what
  // those tokens LOOK like and whether the ring is visible against the button's
  // own fill; that was checked in a browser.
  const toneOf = (container: HTMLElement) =>
    container.querySelector("[data-state]")?.getAttribute("data-tone");
  const ringOf = (container: HTMLElement) =>
    (container.querySelector("[data-state]") as HTMLElement).style.boxShadow;
  /** The lamp: the first span, which the button renders aria-hidden. */
  const dotOf = (container: HTMLElement) =>
    (container.querySelector("[data-state] span[aria-hidden]") as HTMLElement).style.background;

  test("a live switch says so, in every state", () => {
    for (const state of [{ state: "on" as const }, { state: "off" as const }]) {
      assert.equal(toneOf(mount(live({ tone: "live" }, state), "haze").container), "live");
    }
    assert.equal(
      toneOf(mount(live({ tone: "live" }, { state: "unknown", reason: "gone" }), "haze").container),
      "live",
    );
  });

  test("a switch without one is unchanged", () => {
    assert.equal(toneOf(mount(live({}, { state: "on" }), "haze").container), null);
    assert.equal(stateOf(mount(live({}, { state: "on" }), "haze").container), "on");
  });

  test("a button never carries one", () => {
    // Momentary: there is nothing to read back, so there is no on state to
    // colour, and a tone on it would be a lamp that never lights.
    assert.equal(toneOf(mount(live(), "confetti").container), null);
  });

  test("on is red, ring and dot", () => {
    // RED, not green. A recording in progress and a projector that is on are
    // not the same fact, and the whole point of the tone is that a lit console
    // button reads as "we are live" rather than "this is working".
    const { container } = mount(live({ tone: "live" }, { state: "on" }), "haze");
    assert.match(ringOf(container), /var\(--red-9\)/);
    assert.equal(dotOf(container), "var(--red-9)");
  });

  test("off is the green standby ring", () => {
    // The device answered, and said it is not recording: connected and standing
    // by. The dot stays the faint one — the ring is what says standby, and a
    // green dot here would be indistinguishable from an ordinary switch that is
    // ON.
    const { container } = mount(live({ tone: "live" }, { state: "off" }), "haze");
    assert.match(ringOf(container), /var\(--green-9\)/);
    assert.equal(dotOf(container), "var(--su-fg-faint)");
  });

  test("an unreadable live switch is the amber ring, not a green one", () => {
    // `stale` is "nobody can say", and a green standby ring over a recorder
    // nobody can reach is the exact claim this must never make.
    const { container } = mount(
      live({ tone: "live" }, { state: "unknown", reason: "gone" }),
      "haze",
    );
    assert.match(ringOf(container), /var\(--amber-9\)/);
  });

  test("a switch without a tone is green on and unringed off", () => {
    const on = mount(live({}, { state: "on" }), "haze");
    assert.match(ringOf(on.container), /var\(--green-9\)/);
    assert.equal(dotOf(on.container), "var(--green-9)");
    const off = mount(live({}, { state: "off" }), "haze");
    assert.equal(ringOf(off.container), "", "an ordinary switch grew a ring when off");
    assert.equal(dotOf(off.container), "var(--su-fg-faint)");
  });

  test("its on and off states are still the ordinary ones", () => {
    // The tone changes the COLOUR and nothing else: the press, the states and
    // the halves are exactly a default switch's.
    assert.equal(stateOf(mount(live({ tone: "live" }, { state: "on" }), "haze").container), "on");
    assert.equal(stateOf(mount(live({ tone: "live" }, { state: "off" }), "haze").container), "idle");
    assert.equal(
      stateOf(
        mount(live({ tone: "live" }, { state: "unknown", reason: "gone" }), "haze").container,
      ),
      "stale",
    );
  });
});

describe("a Button with nothing chosen, on Home", () => {
  test("reads Choose what it presses, and a tap opens the sheet for that Button instead of firing", async () => {
    let calls = 0;
    cueButtonDeps.call = async () => {
      calls++;
      return { status: 200, ok: true, detail: "" };
    };
    const opened: string[] = [];
    const { container } = mount(live(), "", true, (id) => opened.push(id));
    assert.match(container.textContent ?? "", /Choose what it presses/);
    assert.doesNotMatch(container.textContent ?? "", /Unbound/);
    assert.equal(container.querySelector("button")!.getAttribute("data-state"), "unset");
    fireEvent.click(container.querySelector("button")!);
    await settle();
    assert.deepEqual(opened, ["o1"], "the sheet is opened for this Button's own object id");
    assert.equal(calls, 0);
  });

  test("a Button that has a command is not offered the sheet by a tap: it fires", async () => {
    const opened: string[] = [];
    const names: string[] = [];
    cueButtonDeps.call = async (n) => {
      names.push(n);
      return { status: 200, ok: true, detail: "" };
    };
    const { container } = mount(live(), "confetti", true, (id) => opened.push(id));
    fireEvent.click(container.querySelector("button")!);
    await settle();
    assert.deepEqual([opened, names], [[], ["confetti"]]);
  });

  test("where Home is not giving a way to choose, an unset Button stays Unbound and inert", async () => {
    const opened: string[] = [];
    const { container } = mount(live(), "", true);
    assert.match(container.textContent ?? "", /Unbound/);
    fireEvent.click(container.querySelector("button")!);
    await settle();
    assert.deepEqual(opened, []);
  });
});
