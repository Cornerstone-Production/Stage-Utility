// The access card's two token controls. Revoking cuts off whatever uses the token
// (Home Assistant, a script) and the secret cannot be shown again, so it asks
// first. Minting once per click: a double click made two tokens and the first
// secret was overwritten before it was ever shown. The label stops at the 80
// characters the server accepts.
//
// NOT unit-tested here: how the dialog looks (verified in a browser).

import assert from "node:assert/strict";
import { after, afterEach, beforeEach, describe, test } from "node:test";

import { installDom, settle, unmountAndTeardown } from "../../test-dom.js";

const teardown = installDom();

let calls: string[] = [];
let releaseMint: (() => void) | null = null;
let mintGate: Promise<void> | null = null;
(globalThis as unknown as { fetch: unknown }).fetch = async (url: string, init?: RequestInit) => {
  const json = (v: unknown) => ({ ok: true, status: 200, json: async () => v, text: async () => JSON.stringify(v) });
  const method = init?.method ?? "GET";
  if (url === "/api/log/client") return json({ ok: true });
  if (url === "/api/cues/tokens" && method === "POST") {
    calls.push("mint");
    const n = calls.length;
    if (mintGate) await mintGate;
    return json({ secret: `secret-${n}`, id: "t1" });
  }
  if (url === "/api/cues/tokens") return json({ tokens: [{ id: "t1", label: "Home Assistant", lastUsedAt: null }] });
  if (url === "/api/cues/tokens/t1" && method === "DELETE") {
    calls.push("revoke");
    return json({ ok: true });
  }
  throw new Error(`unexpected request ${method} ${url}`);
};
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
  calls = [];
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
    assert.deepEqual(calls, [], "revoked before anyone said yes");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
    });
    await actUntil(() => calls.includes("revoke"), () => "confirming never revoked");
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
    assert.deepEqual(calls, []);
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
    releaseMint?.();
    await actUntil(() => /secret-\d/.test(text()), () => "the minted secret never appeared");
    assert.deepEqual(calls, ["mint"], "a double click minted two tokens");
  });

  test("the label box stops at the 80 characters the server accepts", () => {
    mount();
    assert.equal((document.querySelector("input") as HTMLInputElement).maxLength, 80);
  });
});
