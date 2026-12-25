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

import { FakeEventSource } from "../test-fixtures/fake-event-source.js";
import { INTEGRATION_DESCRIPTOR_FIXTURE } from "../test-fixtures/integration-descriptors.js";
import { eventually, installDom, unmountAndTeardown } from "../test-dom.js";

import { fakeNetwork, reply, type FakeNetwork, type FakeRequest } from "@main/services/fixtures/fake-network";

const teardown = installDom();

const { render, cleanup, fireEvent, act } = await import("@testing-library/react");
const { blankState, withQueryClientAndRouter, integrationCard, settleFor, actIdle } = await import(
  "../test-fixtures/integrations-harness.js"
);
const { IntegrationsPanel, integrationFlashId } = await import("./integrations-panel.js");
const { ConfirmHost } = await import("./ui/index.js");

(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

let overrides: Record<string, Partial<IntegrationState>>;
const panelRoutes = {
  "GET /api/state": { serviceTypeId: null, planTitle: null, lastRefreshedAt: null, slots: [], items: [] },
  "GET /api/integrations": () => ({
    descriptors: INTEGRATION_DESCRIPTOR_FIXTURE,
    states: INTEGRATION_DESCRIPTOR_FIXTURE.map(({ id }) => blankState(id, overrides[id])),
  }),
};
const dialogRoutes = { ...panelRoutes, "GET /api/update/status": { branch: null } };

beforeEach(() => {
  cleanup();
  overrides = {};
});

after(() => unmountAndTeardown(cleanup, teardown));

/** What reached /log, as "[tag] message". */
const logged = (net: FakeNetwork) => net.logs.map(({ tag, message }) => `[${tag}] ${message}`);

const dialog = (): HTMLElement => document.querySelector<HTMLElement>('[role="dialog"]')!;
const button = (label: string): HTMLButtonElement =>
  [...dialog().querySelectorAll("button")].find((b) => b.textContent?.trim() === label) as HTMLButtonElement;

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
  test("Save", async (t) => {
    overrides = COMPANION;
    const net = fakeNetwork({
      ...dialogRoutes,
      "POST /api/integrations/companion/config": () => ({ ...reply(500, { error: "the host is refused" }), statusText: "Internal Server Error" }),
    }, t);
    await mountAndOpen("companion");
    const host = dialog().querySelector('[data-config-field="host"] input') as HTMLInputElement;
    fireEvent.change(host, { target: { value: "10.0.0.9" } });
    await settleFor(20);
    fireEvent.click(button("Save"));
    await eventually(() => assert.deepEqual(logged(net), ["[integrations] could not save Bitfocus Companion settings (companion): the host is refused"]));
  });

  test("a toggle", async (t) => {
    const net = fakeNetwork({
      ...panelRoutes,
      "POST /api/integrations/video/enabled": () => ({ ...reply(500, { error: "the relay is not running" }), statusText: "Internal Server Error" }),
    }, t);
    const c = render(withQueryClientAndRouter(<IntegrationsPanel />));
    await actIdle();
    const card = await integrationCard(c.container, "video");
    act(() => {
      fireEvent.click(card.querySelector<HTMLElement>('[aria-label="Enable Video feeds"]')!);
    });
    await eventually(() => assert.deepEqual(logged(net), ["[integrations] could not enable Video feeds (video): the relay is not running"]));
  });

  test("Test", async (t) => {
    overrides = COMPANION;
    const net = fakeNetwork({
      ...dialogRoutes,
      "POST /api/integrations/companion/test": () => ({ ...reply(500, { error: "no route to host" }), statusText: "Internal Server Error" }),
    }, t);
    await mountAndOpen("companion");
    fireEvent.click(button("Test"));
    await eventually(() => assert.deepEqual(logged(net), ["[integrations] could not test Bitfocus Companion (companion): no route to host"]));
  });

  test("Clear transcript", async (t) => {
    overrides = { prodcom: { enabled: true, configured: true } };
    const net = fakeNetwork({
      ...dialogRoutes,
      "GET /api/prodcom/transcript": [],
      "GET /api/prodcom/channels": [],
      "POST /api/prodcom/transcript/clear": () => ({ ...reply(500, { error: "ProdCom is away" }), statusText: "Internal Server Error" }),
    }, t);
    await mountAndOpen("prodcom");
    fireEvent.click(button("Clear transcript"));
    await settleFor(40);
    const confirmButton = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Clear" && b !== button("Clear transcript"));
    assert.ok(confirmButton, "no Clear in the confirm");
    fireEvent.click(confirmButton!);
    await eventually(() => assert.deepEqual(logged(net), ["[integrations] could not clear the transcript: ProdCom is away"]));
  });

  test("the list read", async (t) => {
    const net = fakeNetwork({
      ...panelRoutes,
      "GET /api/integrations": () => ({ ...reply(500, { error: "the list is unreadable" }), statusText: "Internal Server Error" }),
    }, t);
    render(withQueryClientAndRouter(<IntegrationsPanel />));
    await eventually(() => assert.deepEqual(logged(net), ["[integrations] could not load integrations: the list is unreadable"]));
  });
});

describe("a save in flight", () => {
  test("holds the form: what is typed meanwhile is not thrown away when the reply re-seeds it", async (t) => {
    overrides = COMPANION;
    let release!: () => void;
    const heldSave = new Promise<void>((r) => {
      release = r;
    });
    fakeNetwork({
      ...dialogRoutes,
      "POST /api/integrations/companion/config": async ({ body }) => {
        await heldSave;
        return blankState("companion", {
          ...COMPANION.companion,
          config: { ...COMPANION.companion.config, ...(body as { config: Record<string, unknown> }).config },
        });
      },
    }, t);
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
  test("is not autofilled with the operator's own login; a text field asks the same", async (t) => {
    fakeNetwork(dialogRoutes, t);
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
  const storedRoutes = {
    ...dialogRoutes,
    "POST /api/integrations/smaart/config": ({ body }: FakeRequest) => blankState("smaart", {
      ...STORED_SMAART.smaart,
      config: { ...STORED_SMAART.smaart.config, ...(body as { config: Record<string, unknown> }).config },
    }),
  };
  const saved = (net: FakeNetwork) => net.sent("POST /api/integrations/smaart/config").map((p) => (p.body as { config: Record<string, unknown> }).config);
  async function open() {
    overrides = STORED_SMAART;
    await mountAndOpen("smaart");
    return dialog().querySelector('input[type="password"]') as HTMLInputElement;
  }
  async function save(net: FakeNetwork) {
    await settleFor(20);
    fireEvent.click(button("Save"));
    await eventually(() => assert.equal(saved(net).length, 1, "Save sent nothing"));
  }

  test("starts empty with the mask as its placeholder, and a save that leaves it alone sends no password", async (t) => {
    const net = fakeNetwork(storedRoutes, t);
    const password = await open();
    assert.equal(password.value, "", "the stored mask is the field's value, so typing appends to it");
    assert.equal(password.placeholder, "••••••••");
    const host = dialog().querySelector('[data-config-field="host"] input') as HTMLInputElement;
    fireEvent.change(host, { target: { value: "smaart-b.example" } });
    await save(net);
    assert.equal(Object.hasOwn(saved(net)[0]!, "password"), false, `an untouched password was sent: ${JSON.stringify(saved(net)[0])}`);
  });

  test("typed into, sends exactly what was typed", async (t) => {
    const net = fakeNetwork(storedRoutes, t);
    const password = await open();
    fireEvent.change(password, { target: { value: "new-secret" } });
    await save(net);
    assert.equal(saved(net)[0]!.password, "new-secret");
  });

  test("Backspace over the mask, then Save, sends the clear", async (t) => {
    const net = fakeNetwork(storedRoutes, t);
    const password = await open();
    fireEvent.keyDown(password, { key: "Backspace" });
    assert.notEqual(password.placeholder, "••••••••", "the field still shows a password stored after it was cleared");
    await save(net);
    assert.equal(saved(net)[0]!.password, "");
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
