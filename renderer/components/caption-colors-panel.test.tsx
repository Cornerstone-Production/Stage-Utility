// The Transcription colors panel: every ProdCom channel, spoken or not, and the
// "Follow ProdCom's channel colors" switch.
//
// Driven with the network and the live stream faked (fakeNetwork + a stub
// EventSource), the same shape as use-stage-state.test.tsx and
// companion-status-line.test.tsx, so the panel, useStageState, useTranscript and
// useProdcomChannels all run for real — only the network is a stand-in.

import { strict as assert } from "node:assert";
import { after, beforeEach, describe, test } from "node:test";

import { fakeNetwork, reply } from "@main/services/fixtures/fake-network";
import { eventually, installDom, resetClientCaches } from "../test-dom.js";
import { idleReads } from "../test-fixtures/idle-reads.js";

const teardown = installDom();

/** Mirrors use-stage-state.test.tsx's stub exactly: api.ts subscribes with
 *  `addEventListener(channel, handler)`, so tracking handlers here is what lets
 *  emit() below deliver a broadcast the way the server would. */
const listeners = new Map<string, Set<(e: { data: string }) => void>>();
class StubEventSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  readyState = 1;
  onopen: unknown = null;
  onerror: unknown = null;
  onmessage: unknown = null;
  addEventListener(channel: string, handler: (e: { data: string }) => void): void {
    let set = listeners.get(channel);
    if (!set) {
      set = new Set();
      listeners.set(channel, set);
    }
    set.add(handler);
  }
  removeEventListener(channel: string, handler: (e: { data: string }) => void): void {
    listeners.get(channel)?.delete(handler);
  }
  close(): void {
    this.readyState = 2;
  }
}
(globalThis as unknown as { EventSource: unknown }).EventSource = StubEventSource;

function emit(channel: string, payload: unknown): void {
  const frame = { data: JSON.stringify(payload) };
  for (const handler of [...(listeners.get(channel) ?? [])]) handler(frame);
}

const CHANNELS: ProdcomChannelDTO[] = [
  { id: "CH-A", name: "Lead TB", color: "#00f900" },
  { id: "CH-B", name: "FOH TB", color: "#ff2600" },
  { id: "CH-C", name: "Cues", color: "#9437ff" },
];

/** How the channel list read answers: the list, an empty one, a 500, or never. */
let channelsRead: "ok" | "empty" | "fail" | "held";
let state: { captionChannelColors: Record<string, string>; followProdcomColors: boolean };
function resetState(): void {
  state = { captionChannelColors: {}, followProdcomColors: false };
}

const net = fakeNetwork({
  ...idleReads("GET /api/prodcom/transcript"),
  "GET /api/state": () => state,
  "GET /api/prodcom/channels": () => {
    if (channelsRead === "held") return new Promise(() => {});
    if (channelsRead === "fail") return reply(500, { error: "ProdCom unreachable" });
    return channelsRead === "empty" ? [] : CHANNELS;
  },
  "POST /api/caption-colors": (req) => {
    const { channel, color } = req.body as { channel: string; color: string | null };
    if (color) state.captionChannelColors = { ...state.captionChannelColors, [channel]: color };
    else {
      const next = { ...state.captionChannelColors };
      delete next[channel];
      state.captionChannelColors = next;
    }
    emit("stage:state-changed", state);
    return state;
  },
  "POST /api/caption-colors/follow-prodcom": (req) => {
    state.followProdcomColors = (req.body as { on: boolean }).on;
    emit("stage:state-changed", state);
    return state;
  },
});

const { appProviders } = await import("../test-fixtures/app-providers.js");
const { render, screen, act } = await appProviders();
const React = (await import("react")).default;
const { CaptionColorsPanel } = await import("./caption-colors-panel.js");

const settle = () => act(async () => new Promise((r) => setTimeout(r, 0)));

/** jsdom's CSSOM re-serialises a hex colour set via a template literal to
 *  `rgb(r, g, b)` the moment it is read back off `style` — a jsdom behaviour,
 *  not this component's. Compare in the form jsdom will actually hand back. */
function toRgb(hex: string): string {
  const n = parseInt(hex.replace("#", ""), 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
}

beforeEach(async () => {
  await resetClientCaches();
  listeners.clear();
  resetState();
  channelsRead = "ok";
});
after(async () => {
  await settle();
  teardown();
});

/** Render, open the disclosure, and settle. */
async function openPanel() {
  render(React.createElement(CaptionColorsPanel));
  await settle();
  act(() => {
    screen.getByText("Transcription colors").click();
  });
  await settle();
  // The channels come from a read behind the disclosure's own render.
  await eventually(() => assert.ok(screen.queryByText(CHANNELS[0].name!), "the panel never listed its channels"));
}

describe("every ProdCom channel is listed", () => {
  test("all of them, even with zero transcript lines", async () => {
    await openPanel();
    for (const c of CHANNELS) {
      assert.ok(screen.queryByText(c.name!), `"${c.name}" is not on the panel`);
    }
  });
});

describe("a channel list that is not there", () => {
  /** Render and open, without waiting for rows. The panel's text, not the element. */
  async function openUnread(read: typeof channelsRead) {
    channelsRead = read;
    render(React.createElement(CaptionColorsPanel));
    await settle();
    act(() => {
      screen.getByText("Transcription colors").click();
    });
    await settle();
  }
  const text = () => document.body.textContent ?? "";

  test("before the answer it says neither none nor failed", async () => {
    await openUnread("held");
    assert.doesNotMatch(text(), /No channels yet|Couldn.t load/);
  });

  test("an empty answer says none", async () => {
    await openUnread("empty");
    await eventually(() => assert.match(text(), /No channels yet/));
    assert.doesNotMatch(text(), /Couldn.t load/);
  });

  test("a failed read says so with the reason, and Retry asks again and lists the channels", async () => {
    const reads = () => net.sent("GET /api/prodcom/channels").length;
    const before = reads();
    await openUnread("fail");
    await eventually(() => assert.match(text(), /Couldn.t load ProdCom's channels\./));
    assert.match(text(), /ProdCom unreachable/);
    assert.doesNotMatch(text(), /No channels yet/, "a failed read was called empty");
    assert.equal(reads(), before + 1);
    channelsRead = "ok";
    act(() => {
      screen.getByRole("button", { name: "Retry" }).click();
    });
    await eventually(() => assert.ok(screen.queryByText(CHANNELS[0].name!), "Retry did not bring the channels"));
    assert.equal(reads(), before + 2, "Retry did not read again");
    assert.deepEqual(net.logs.map((l) => l.message).filter((m) => m.includes("prodcom:channels")), ["could not read the prodcom:channels channel: ProdCom unreachable"], "one failure, one line");
  });

  test("a failed read leaves the channels known from a saved color", async () => {
    state.captionChannelColors = { "Old TB": "#123456" };
    const lines = net.logs.length;
    await openUnread("fail");
    await eventually(() => assert.ok(net.logs.length > lines, "the failure never landed"));
    await settle();
    assert.match(text(), /Old TB/);
    assert.doesNotMatch(text(), /Couldn.t load|No channels yet/);
  });
});

describe("the follow-ProdCom switch", () => {
  function swatchStyle(label: string): string {
    const btn = screen.getByLabelText(`Color for ${label}`);
    return btn.getAttribute("style") ?? "";
  }

  test("off by default: a non-custom channel shows its distinct auto color, not ProdCom's", async () => {
    await openPanel();
    // Lead TB's ProdCom color is #00f900; the panel must not be showing it while
    // the switch is off.
    assert.ok(!swatchStyle("Lead TB").includes(toRgb("#00f900")));
  });

  test("turning it on changes a non-custom channel's color — on the panel", async () => {
    await openPanel();
    const toggle = screen.getByRole("switch");
    await act(async () => {
      toggle.click();
    });
    await settle();
    await eventually(() =>
      assert.ok(
        swatchStyle("Lead TB").includes(toRgb("#00f900")),
        `the panel did not pick up ProdCom's color: ${swatchStyle("Lead TB")}`,
      ),
    );
  });

  test("turning it on changes the same channel's color on a caption display", async () => {
    // The shared function (channel-color.test.ts) proves the RULE; this proves
    // the actual display component reacts to the same state the panel does.
    const { TranscriptFeed } = await import("../main/transcript-feed.js");
    const line = { id: "1", channel: "CH-A", channelName: "Lead TB", color: "#00f900", text: "hi", isFinal: true, at: "" };

    const before = render(
      React.createElement(TranscriptFeed, { lines: [line], colorOverrides: {}, followProdcom: false }),
    );
    const colorOff = (before.container.querySelector("p") as HTMLElement).style.color;
    before.unmount();

    const after1 = render(
      React.createElement(TranscriptFeed, { lines: [line], colorOverrides: {}, followProdcom: true }),
    );
    const colorOn = (after1.container.querySelector("p") as HTMLElement).style.color;
    after1.unmount();

    assert.notEqual(colorOn, colorOff, "the display's rendered color did not change with followProdcom");
  });

  test("a custom pick is unaffected by the switch, in either position", async () => {
    state.captionChannelColors = { "Lead TB": "#123456" };
    await openPanel();
    await eventually(() => assert.ok(swatchStyle("Lead TB").includes(toRgb("#123456"))));

    const toggle = screen.getByRole("switch");
    await act(async () => {
      toggle.click();
    });
    await settle();
    // The switch having taken effect is what makes "the pick survived it" worth
    // reading: before the answer lands, nothing has had a chance to override it.
    await eventually(() => assert.equal(screen.getByRole("switch").getAttribute("aria-checked"), "true"));
    assert.ok(
      swatchStyle("Lead TB").includes(toRgb("#123456")),
      "a custom pick was overridden by the switch",
    );
  });

  test("reset returns a channel to whichever default is active", async () => {
    state.captionChannelColors = { "Lead TB": "#123456" };
    state.followProdcomColors = true;
    await openPanel();
    await eventually(() => assert.ok(swatchStyle("Lead TB").includes(toRgb("#123456"))));

    const reset = screen.getByLabelText("Reset Lead TB to automatic color");
    await act(async () => {
      reset.click();
    });
    await settle();
    // followProdcomColors is still true, so the active default is ProdCom's own.
    await eventually(() =>
      assert.ok(
        swatchStyle("Lead TB").includes(toRgb("#00f900")),
        `reset did not fall through to ProdCom's color: ${swatchStyle("Lead TB")}`,
      ),
    );
  });
});

describe("a channel named after an Object.prototype member", () => {
  test("has no saved pick: no Reset button, an automatic swatch", async () => {
    // ProdCom's channel names are text off the LAN. `saved["constructor"]` read
    // Object's constructor, so the row showed Reset and a non-string colour.
    CHANNELS.push({ id: "CH-X", name: "constructor", color: "#00f900" });
    try {
      await openPanel();
      await eventually(() => assert.ok(screen.queryByText("constructor"), "the channel was not listed"));
      assert.equal(screen.queryByLabelText("Reset constructor to automatic color"), null, "a prototype member counted as a saved pick");
      assert.match(screen.getByLabelText("Color for constructor").getAttribute("style") ?? "", /color|background/);
    } finally {
      CHANNELS.pop();
    }
  });
});
