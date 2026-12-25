// YouTubeConnectRow's four states, the disabled hint, the poll that must start
// on "pending" and stop on anything else, and now the buttons themselves:
// Connect, Cancel and Disconnect are each PRESSED and the resulting request is
// asserted, and the "Paste a token instead" disclosure is opened and typed
// into. A control that renders is not a control that does anything — this file
// used to only render the four states and never once fire a click.
//
// The network is faked directly rather than through installFakeServer — this
// component talks to exactly three routes and the assertions are about STATE
// TRANSITIONS and REQUESTS a mounted control drives itself into.
//
// NOT TESTED HERE: the monospace code's size, the countdown's tick cadence
// against a wall clock, and the disclosure's open/close animation — CSS and
// timing jsdom cannot see. Driven in a headless browser instead alongside the
// panel's own layout checks.

import { strict as assert } from "node:assert";
import { after, afterEach, describe, test } from "node:test";

import { fakeNetwork } from "@main/services/fixtures/fake-network";
import { eventually, installDom } from "../test-dom.js";
import { appProviders } from "../test-fixtures/app-providers.js";

const teardown = installDom();

const { render, act, fireEvent } = await appProviders();
const { YouTubeConnectRow } = await import("./youtube-connect-row.js");
const React = await import("react");

type Handler = (method: string, body: unknown) => unknown;

/** What the server answers each request with, set by the test. */
let handler: Handler = () => ({ status: "idle" });
const ROUTE = "/api/integrations/youtube/connect";
const net = fakeNetwork({
  [`GET ${ROUTE}`]: () => handler("GET", undefined),
  [`POST ${ROUTE}`]: () => handler("POST", undefined),
  [`DELETE ${ROUTE}`]: (req) => handler("DELETE", req.body),
});
const posts = () => net.sent(`POST ${ROUTE}`);
const deletes = () => net.sent(`DELETE ${ROUTE}`);

function answerWith(h: Handler): void {
  handler = h;
}

after(teardown);
afterEach(() => {
  handler = () => ({ status: "idle" });
  net.requests.length = 0;
});

/** Mount the row, and let its initial GET settle. */
async function mount(props: Partial<React.ComponentProps<typeof YouTubeConnectRow>> = {}) {
  const result = render(
    <YouTubeConnectRow
      disabled={false}
      disabledHint="Save the client ID and secret first"
      rawValue=""
      onRawChange={() => {}}
      pollMs={10}
      {...props}
    />,
  );
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
  });
  return result;
}

describe("the four states", () => {
  test("idle, enabled: Connect YouTube and 'Not connected'", async () => {
    answerWith(() => ({ status: "idle" }));
    const { container } = await mount();
    await eventually(() => {
      assert.match(container.textContent ?? "", /Not connected/);
      const button = container.querySelector("button");
      assert.match(button?.textContent ?? "", /Connect YouTube/);
      assert.equal(button?.disabled, false);
    });
  });

  test("idle, disabled: the hint shows and the button cannot be pressed", async () => {
    answerWith(() => ({ status: "idle" }));
    const { container } = await mount({ disabled: true });
    await eventually(() => {
      assert.match(container.textContent ?? "", /Save the client ID and secret first/);
      const button = [...container.querySelectorAll("button")].find((b) => /Connect YouTube/.test(b.textContent ?? ""));
      assert.equal(button?.disabled, true);
    });
  });

  test("pending: the code, the instruction, and a Cancel control", async () => {
    answerWith(() => ({
      status: "pending",
      userCode: "GQVQ-SHNC",
      verificationUrl: "https://www.google.com/device",
      expiresAt: Date.now() + 30 * 60_000,
    }));
    const { container } = await mount();
    await eventually(() => {
      const text = container.textContent ?? "";
      assert.match(text, /GQVQ-SHNC/);
      assert.ok(text.includes("google.com/device"), "the row must name where to enter the code");
      assert.match(text, /Cancel/);
    });
  });

  test("connected: the channel title and Reconnect / Disconnect", async () => {
    answerWith(() => ({ status: "connected", channelTitle: "Grace Church" }));
    const { container } = await mount();
    await eventually(() => {
      const text = container.textContent ?? "";
      assert.match(text, /Connected/);
      assert.match(text, /Grace Church/);
      assert.match(text, /Reconnect/);
      assert.match(text, /Disconnect/);
    });
  });

  test("connected over a failing integration: the card's error, and still Reconnect / Disconnect", async () => {
    answerWith(() => ({ status: "connected", channelTitle: "Grace Church" }));
    const { container } = await mount({ problem: "Token has been expired or revoked." });
    await eventually(() => {
      const text = container.textContent ?? "";
      assert.match(text, /Token has been expired or revoked\./);
      assert.match(text, /Reconnect/);
      assert.match(text, /Disconnect/);
    });
  });

  test("error: the server's sentence and Try again", async () => {
    answerWith(() => ({ status: "error", message: "You declined the request in Google" }));
    const { container } = await mount();
    await eventually(() => {
      const text = container.textContent ?? "";
      assert.match(text, /You declined the request in Google/);
      assert.match(text, /Try again/);
    });
  });
});

describe("pressing the buttons", () => {
  test("Connect POSTs to the start route", async () => {
    answerWith((method) =>
      method === "GET"
        ? { status: "idle" }
        : { status: "pending", userCode: "NEW-CODE", verificationUrl: "https://www.google.com/device", expiresAt: Date.now() + 60_000 },
    );
    const { container } = await mount();
    const button = await eventually(() => container.querySelector("button")!);
    await act(async () => {
      fireEvent.click(button);
      await new Promise((r) => setTimeout(r, 0));
    });
    await eventually(() => assert.ok(posts().length > 0, "Connect sent nothing"));
    assert.equal(posts().length, 1, "Connect must POST exactly once to the start route");
  });

  test("Cancel DELETEs with no disconnect flag", async () => {
    answerWith((method) =>
      method === "DELETE"
        ? { status: "idle" }
        : { status: "pending", userCode: "GQVQ-SHNC", verificationUrl: "https://www.google.com/device", expiresAt: Date.now() + 30 * 60_000 },
    );
    const { container } = await mount();
    const cancelButton = await eventually(() => {
      const found = [...container.querySelectorAll("button")].find((b) => /Cancel/.test(b.textContent ?? ""));
      assert.ok(found, "no Cancel control");
      return found;
    });
    await act(async () => {
      fireEvent.click(cancelButton);
      await new Promise((r) => setTimeout(r, 0));
    });
    await eventually(() => assert.ok(deletes().length > 0, "Cancel sent nothing"));
    assert.equal(deletes().length, 1, "Cancel must DELETE exactly once");
    assert.equal(deletes()[0].body, undefined, "a bare Cancel must not carry a disconnect body");
  });

  test("Disconnect DELETEs with { disconnect: true }", async () => {
    answerWith((method) => (method === "DELETE" ? { status: "idle" } : { status: "connected", channelTitle: "Grace Church" }));
    const { container } = await mount();
    const disconnectButton = await eventually(() => {
      const found = [...container.querySelectorAll("button")].find((b) => b.textContent === "Disconnect");
      assert.ok(found, "no Disconnect control");
      return found;
    });
    await act(async () => {
      fireEvent.click(disconnectButton);
      await new Promise((r) => setTimeout(r, 0));
    });
    await eventually(() => assert.ok(deletes().length > 0, "Disconnect sent nothing"));
    assert.equal(deletes().length, 1, "Disconnect must DELETE exactly once");
    assert.deepEqual(deletes()[0].body, { disconnect: true });
  });
});

describe("the paste-a-token disclosure", () => {
  test("opens a password input wired to onRawChange, closed by default", async () => {
    answerWith(() => ({ status: "idle" }));
    let changedTo: string | null = null;
    const { container } = await mount({ onRawChange: (v: string) => (changedTo = v) });

    assert.equal(container.querySelector('input[type="password"]'), null, "the disclosure must start closed");

    const toggle = await eventually(() => {
      const found = [...container.querySelectorAll("button")].find((b) => /Paste a token instead/.test(b.textContent ?? ""));
      assert.ok(found, "no disclosure toggle");
      return found;
    });
    fireEvent.click(toggle);
    await act(async () => {});

    const input = container.querySelector('input[type="password"]') as HTMLInputElement | null;
    assert.ok(input, "opening the disclosure must reveal a password input");
    assert.equal(input!.type, "password", "a refresh token must never render as plain text");

    fireEvent.change(input!, { target: { value: "pasted-refresh-token" } });
    assert.equal(changedTo, "pasted-refresh-token", "typing into the disclosure must reach the config setter");
  });
});

describe("the paste-a-token field over a stored token", () => {
  // Controlled, as the integrations panel holds it: the form state is the parent's, and a save
  // re-seeds it with the mask.
  async function controlled() {
    answerWith(() => ({ status: "idle" }));
    const sent: string[] = [];
    let set: (v: string) => void = () => {};
    function Parent() {
      const [raw, setRaw] = React.useState<string>("••••••••");
      set = setRaw;
      return <YouTubeConnectRow disabled={false} disabledHint="" rawValue={raw} onRawChange={(v) => { sent.push(v); setRaw(v); }} pollMs={10} />;
    }
    const { container } = render(<Parent />);
    const toggle = await eventually(() => {
      const found = [...container.querySelectorAll("button")].find((b) => /Paste a token instead/.test(b.textContent ?? ""));
      assert.ok(found, "no disclosure toggle");
      return found;
    });
    fireEvent.click(toggle);
    await act(async () => {});
    const input = container.querySelector('input[type="password"]') as HTMLInputElement;
    return { input, sent, reseed: (v: string) => act(async () => set(v)) };
  }

  test("starts empty with the mask as its placeholder, and sends only what was typed", async () => {
    const { input, sent, reseed } = await controlled();
    assert.equal(input.value, "", "the stored mask is the field's value, so typing appends to it");
    assert.equal(input.placeholder, "••••••••");
    assert.deepEqual(sent, [], "an untouched field sent something");

    fireEvent.change(input, { target: { value: "new-token" } });
    assert.deepEqual(sent, ["new-token"]);
    assert.equal(input.value, "new-token");

    // A save re-seeds the form with the mask: the field is empty again, not the token typed before it.
    await reseed("••••••••");
    assert.equal(input.value, "", "the token typed before the save is still in the field");
    assert.equal(input.placeholder, "••••••••");
  });

  test("Backspace in the field over a stored token clears it", async () => {
    const { input, sent } = await controlled();
    fireEvent.keyDown(input, { key: "Backspace" });
    assert.deepEqual(sent, [""], "the stored token cannot be cleared from the field");
    assert.equal(input.value, "");
    assert.equal(input.placeholder, "Refresh Token");
  });
});

describe("polling", () => {
  test("starts once pending and keeps asking the status route", async () => {
    answerWith(() => ({
      status: "pending",
      userCode: "GQVQ-SHNC",
      verificationUrl: "https://www.google.com/device",
      expiresAt: Date.now() + 30 * 60_000,
    }));
    await mount({ pollMs: 10 });
    const afterMount = net.requests.length;
    await eventually(() => assert.ok(net.requests.length > afterMount, "no further GET was made while pending"));
  });

  test("stops once connected, even if a stray timer is already queued", async () => {
    let n = 0;
    answerWith(() => {
      n++;
      // pending on the first read, connected from the second read onward — the
      // shape of an attempt finishing between two polls.
      return n === 1
        ? { status: "pending", userCode: "GQVQ-SHNC", verificationUrl: "https://www.google.com/device", expiresAt: Date.now() + 30 * 60_000 }
        : { status: "connected", channelTitle: "Grace Church" };
    });
    await mount({ pollMs: 10 });
    // Let it poll past the point where it should have flipped to connected.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 80));
    });
    const countWhenConnected = net.requests.length;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 80));
    });
    assert.equal(net.requests.length, countWhenConnected, "polling continued after the row reported connected");
  });
});
