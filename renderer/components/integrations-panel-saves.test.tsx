// The Integrations dialog's saves and failures, driven over the fake server.
//
// - A failure of the toggle, Save, Test, Refresh, Clear transcript or the list
//   read reaches /log under [integrations], not only a toast.
// - The form is not editable while a save is in flight: its reply re-seeds the
//   form, so anything typed meanwhile was thrown away.
// - A password field asks the browser not to autofill a login into it.
// - A card's flash id is never read off Object.prototype.
//
// NOT UNIT-TESTED: that a disabled <fieldset> is greyed out and keeps the layout
// (`contents`): jsdom loads no stylesheet. Checked in a browser.

import { strict as assert } from "node:assert";
import { after, beforeEach, describe, test } from "node:test";

import { eventually, installDom, unmountAndTeardown } from "../test-dom.js";

const teardown = installDom();

const { render, cleanup, fireEvent, act } = await import("@testing-library/react");
const { installFakeServer, withQueryClientAndRouter, integrationCard, settleFor, actIdle } = await import(
  "../test-fixtures/integrations-harness.js"
);
const { IntegrationsPanel, integrationFlashId } = await import("./integrations-panel.js");
const { ConfirmHost } = await import("./ui/index.js");

let server = installFakeServer();
let restoreFetch: (() => void) | null = null;

beforeEach(() => {
  cleanup();
  restoreFetch?.();
  restoreFetch = null;
  server.restore();
});

after(() =>
  unmountAndTeardown(cleanup, () => {
    restoreFetch?.();
    server.restore();
    teardown();
  }),
);

/** Answer some paths yourself, ahead of the fake server; the rest fall through. */
function intercept(answer: (path: string, method: string) => Response | Promise<Response> | undefined): void {
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) =>
    answer(String(input), init?.method ?? "GET") ?? inner(input as string, init)) as typeof fetch;
  restoreFetch = () => {
    globalThis.fetch = inner;
  };
}

const refuse = (message: string): Response =>
  ({ ok: false, status: 500, statusText: "Internal Server Error", json: async () => ({ error: message }) }) as unknown as Response;

/** What reached /log, as "[tag] message". */
const logged = (): string[] =>
  server.posts
    .filter((p) => p.path.includes("/api/log/client"))
    .map((p) => {
      const b = p.body as { tag: string; message: string };
      return `[${b.tag}] ${b.message}`;
    });

const dialog = (): HTMLElement => document.querySelector<HTMLElement>('[role="dialog"]')!;
const button = (label: string): HTMLButtonElement =>
  [...dialog().querySelectorAll("button")].find((b) => b.textContent?.trim() === label) as HTMLButtonElement;

function fresh(overrides: Parameters<typeof installFakeServer>[0] = {}): void {
  server.restore();
  server = installFakeServer(overrides);
}

async function mountAndOpen(id: string) {
  const c = render(
    withQueryClientAndRouter(
      <>
        <IntegrationsPanel />
        <ConfirmHost />
      </>,
    ),
  );
  await actIdle();
  fireEvent.click(await integrationCard(c.container, id));
  await settleFor(60);
  assert.ok(dialog(), `the ${id} dialog did not open`);
  return c;
}

const COMPANION = { companion: { config: { host: "10.0.0.5", port: 8000 }, configured: true } };

describe("a failure reaches /log under [integrations]", () => {
  test("Save", async () => {
    fresh(COMPANION);
    intercept((p, m) => (m === "POST" && p === "/api/integrations/companion/config" ? refuse("the host is refused") : undefined));
    await mountAndOpen("companion");
    const host = dialog().querySelector('[data-config-field="host"] input') as HTMLInputElement;
    fireEvent.change(host, { target: { value: "10.0.0.9" } });
    await settleFor(20);
    fireEvent.click(button("Save"));
    await eventually(() => assert.deepEqual(logged(), ["[integrations] could not save Bitfocus Companion settings (companion): the host is refused"]));
  });

  test("a toggle", async () => {
    server.restore();
    server = installFakeServer({}, {}, { id: "video", error: "the relay is not running" });
    const c = render(withQueryClientAndRouter(<IntegrationsPanel />));
    await actIdle();
    const card = await integrationCard(c.container, "video");
    act(() => {
      fireEvent.click(card.querySelector<HTMLElement>('[aria-label="Enable Video feeds"]')!);
    });
    await eventually(() => assert.deepEqual(logged(), ["[integrations] could not enable Video feeds (video): the relay is not running"]));
  });

  test("Test", async () => {
    fresh(COMPANION);
    intercept((p, m) => (m === "POST" && p === "/api/integrations/companion/test" ? refuse("no route to host") : undefined));
    await mountAndOpen("companion");
    fireEvent.click(button("Test"));
    await eventually(() => assert.deepEqual(logged(), ["[integrations] could not test Bitfocus Companion (companion): no route to host"]));
  });

  test("Clear transcript", async () => {
    fresh({ prodcom: { enabled: true, configured: true } });
    intercept((p, m) => (m === "POST" && p === "/api/prodcom/transcript/clear" ? refuse("ProdCom is away") : undefined));
    await mountAndOpen("prodcom");
    fireEvent.click(button("Clear transcript"));
    await settleFor(40);
    const confirmButton = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Clear" && b !== button("Clear transcript"));
    assert.ok(confirmButton, "no Clear in the confirm");
    fireEvent.click(confirmButton!);
    await eventually(() => assert.deepEqual(logged(), ["[integrations] could not clear the transcript: ProdCom is away"]));
  });

  test("the list read", async () => {
    fresh();
    intercept((p) => (p === "/api/integrations" ? refuse("the list is unreadable") : undefined));
    render(withQueryClientAndRouter(<IntegrationsPanel />));
    await eventually(() => assert.deepEqual(logged(), ["[integrations] could not load integrations: the list is unreadable"]));
  });
});

describe("a save in flight", () => {
  test("holds the form: what is typed meanwhile is not thrown away when the reply re-seeds it", async () => {
    fresh(COMPANION);
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    const inner = globalThis.fetch;
    intercept((p, m) => {
      if (m !== "POST" || p !== "/api/integrations/companion/config") return undefined;
      return held.then(() => inner(p, { method: m, body: JSON.stringify({ config: { host: "10.0.0.9", port: 8000 } }) }));
    });
    await mountAndOpen("companion");
    const field = (key: string) => dialog().querySelector(`[data-config-field="${key}"] input`) as HTMLInputElement;
    fireEvent.change(field("host"), { target: { value: "10.0.0.9" } });
    await settleFor(20);
    assert.equal(field("port").matches(":disabled"), false, "the port is locked before any save");
    fireEvent.click(button("Save"));
    await eventually(() => assert.equal(field("port").matches(":disabled"), true, "the port is still editable while the save is in flight"));
    assert.equal(field("host").matches(":disabled"), true);
    release();
    await eventually(() => assert.equal(field("port").matches(":disabled"), false, "the form stayed locked after the save"));
  });
});

describe("a password field", () => {
  test("is not autofilled with the operator's own login; a text field asks the same", async () => {
    fresh();
    await mountAndOpen("smaart");
    const password = dialog().querySelector('input[type="password"]') as HTMLInputElement;
    assert.ok(password, "smaart has no password field");
    assert.equal(password.getAttribute("autocomplete"), "new-password");
    const text = dialog().querySelector('[data-config-field] input[type="text"]') as HTMLInputElement;
    assert.ok(text, "smaart has no text field");
    assert.equal(text.getAttribute("autocomplete"), "off");
  });
});

describe("a stored password", () => {
  // The server sends a stored secret as the mask. The field once held it as its value, so typing
  // after the bullets saved "••••••••abc" as the credential.
  const STORED_SMAART = { smaart: { config: { host: "smaart.example", password: "••••" }, configured: true } };
  const saved = () => server.posts.filter((p) => p.path === "/api/integrations/smaart/config").map((p) => (p.body as { config: Record<string, unknown> }).config);
  async function open() {
    fresh(STORED_SMAART);
    await mountAndOpen("smaart");
    return dialog().querySelector('input[type="password"]') as HTMLInputElement;
  }
  async function save() {
    await settleFor(20);
    fireEvent.click(button("Save"));
    await eventually(() => assert.equal(saved().length, 1, "Save sent nothing"));
  }

  test("starts empty with the mask as its placeholder, and a save that leaves it alone sends no password", async () => {
    const password = await open();
    assert.equal(password.value, "", "the stored mask is the field's value, so typing appends to it");
    assert.equal(password.placeholder, "••••••••");
    const host = dialog().querySelector('[data-config-field="host"] input') as HTMLInputElement;
    fireEvent.change(host, { target: { value: "smaart-b.example" } });
    await save();
    assert.equal(Object.hasOwn(saved()[0]!, "password"), false, `an untouched password was sent: ${JSON.stringify(saved()[0])}`);
  });

  test("typed into, sends exactly what was typed", async () => {
    const password = await open();
    fireEvent.change(password, { target: { value: "new-secret" } });
    await save();
    assert.equal(saved()[0]!.password, "new-secret");
  });

  test("Backspace over the mask, then Save, sends the clear", async () => {
    const password = await open();
    fireEvent.keyDown(password, { key: "Backspace" });
    assert.notEqual(password.placeholder, "••••••••", "the field still shows a password stored after it was cleared");
    await save();
    assert.equal(saved()[0]!.password, "");
  });
});

describe("integrationFlashId", () => {
  test("Planning Center is its credentials, every other id is its card, and a prototype key is a card", () => {
    assert.equal(integrationFlashId("planning-center"), "pco-credentials");
    assert.equal(integrationFlashId("video"), "integration-video");
    for (const key of ["constructor", "toString", "__proto__"]) {
      assert.equal(integrationFlashId(key), `integration-${key}`);
    }
  });
});
