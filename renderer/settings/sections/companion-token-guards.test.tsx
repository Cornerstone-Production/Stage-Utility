// The access card's two token controls. Revoking cuts off whatever uses the token
// (Home Assistant, a script) and the secret cannot be shown again, so it asks
// first. Minting once per click: a double click made two tokens and the first
// secret was overwritten before it was ever shown. The label stops at the 80
// characters the server accepts.
//
// NOT unit-tested here: how the dialog looks (verified in a browser).

import assert from "node:assert/strict";
import { after, afterEach, beforeEach, describe, test } from "node:test";

import { fakeNetwork } from "@main/services/fixtures/fake-network";

import { installDom, settle, unmountAndTeardown } from "../../test-dom.js";

const teardown = installDom();

let releaseMint: (() => void) | null = null;
let mintGate: Promise<void> | null = null;
const net = fakeNetwork({
  "DELETE /api/cues/tokens/t1": { ok: true },
  "GET /api/cues/tokens": { tokens: [{ id: "t1", label: "Home Assistant", lastUsedAt: null }] },
  "POST /api/cues/tokens": async () => {
    const n = tokenCalls().length;
    if (mintGate) await mintGate;
    return { secret: `secret-${n}`, id: "t1" };
  },
});
const tokenCalls = () => net.requests
  .filter((r) => r.route === "POST /api/cues/tokens" || r.route === "DELETE /api/cues/tokens/t1")
  .map((r) => r.method === "POST" ? "mint" : "revoke");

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

const { render, cleanup, fireEvent, act, screen } = await import("@testing-library/react");
const React = (await import("react")).default;
const { ConfirmHost } = await import("../../components/ui/index.js");
const { CueAccessCard } = await import("./companion-cues.js");
const { withQueryClient, actUntil } = await import("../../test-fixtures/integrations-harness.js");

const text = () => document.body.textContent ?? "";

beforeEach(() => {
  net.requests.length = 0;
  mintGate = null;
  releaseMint = null;
});
afterEach(async () => {
  cleanup();
  await settle();
});
after(() => unmountAndTeardown(cleanup, teardown));

function mount() {
  render(withQueryClient(React.createElement(React.Fragment, null, React.createElement(ConfirmHost), React.createElement(CueAccessCard))));
}
const mintButton = () => [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Mint")) as HTMLElement;

describe("revoking a token", () => {
  test("asks first, names the token and what stops working, and revokes only on yes", async () => {
    mount();
    await actUntil(() => !!screen.queryByLabelText("Revoke Home Assistant"), () => "the token never listed");
    await act(async () => {
      fireEvent.click(screen.getByLabelText("Revoke Home Assistant"));
    });
    await settle();
    assert.match(text(), /Revoke Home Assistant\?/);
    assert.match(text(), /stops working/i);
    assert.deepEqual(tokenCalls(), [], "revoked before anyone said yes");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
    });
    await actUntil(() => tokenCalls().includes("revoke"), () => "confirming never revoked");
  });

  test("cancelling revokes nothing", async () => {
    mount();
    await actUntil(() => !!screen.queryByLabelText("Revoke Home Assistant"), () => "the token never listed");
    await act(async () => {
      fireEvent.click(screen.getByLabelText("Revoke Home Assistant"));
    });
    await settle();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    });
    await settle();
    assert.deepEqual(tokenCalls(), []);
  });
});

describe("minting a token", () => {
  test("two clicks before the first answer make one token", async () => {
    mintGate = new Promise<void>((r) => (releaseMint = r));
    mount();
    fireEvent.change(document.querySelector("input") as HTMLInputElement, { target: { value: "Script" } });
    await act(async () => {
      fireEvent.click(mintButton());
      fireEvent.click(mintButton());
    });
    await act(async () => releaseMint?.());
    await actUntil(() => /secret-\d/.test(text()), () => "the minted secret never appeared");
    assert.deepEqual(tokenCalls(), ["mint"], "a double click minted two tokens");
  });

  test("the label box stops at the 80 characters the server accepts", async () => {
    mount();
    await settle();
    assert.equal((document.querySelector("input") as HTMLInputElement).maxLength, 80);
  });
});
