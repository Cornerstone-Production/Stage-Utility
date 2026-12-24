// The wireless panel saving fields faster than the server answers, driven against
// the REAL wireless routes and manager on a throwaway data directory, so what is
// checked is what the server ends up holding, not what a stub was told.
//
// The connection stays disabled: nothing is dialled. Whether a running driver
// follows a saved change is device-credential-moves.test.ts's job.
//
// NOTHING BELOW PASSES A DOM NODE AS AN ASSERT OPERAND (see test-dom.ts).

import { strict as assert } from "node:assert";
import { after, afterEach, describe, test } from "node:test";
import { tempDataDir } from "../../main/services/fixtures/temp-data-dir.js";

tempDataDir("su-wireless-panel-", { home: true });

const { eventually, installRenderDom, settle, unmountAndTeardown } = await import("../test-dom.js");
const teardown = installRenderDom();

const { integrationRoutes } = await import("../../main/services/routes/integration-routes.js");
const { clientLogRoutes } = await import("../../main/services/routes/client-log-routes.js");
const { callRoute } = await import("../../main/services/routes/route-harness.js");
const { wirelessManager } = await import("../../main/services/wireless-manager.js");
const { METER_RATE_MS } = await import("../../main/services/meter-rate-range.js");
const { wirelessSecretSlot } = await import("../../main/services/wireless-credentials.js");
const { secretsStore } = await import("../../main/services/secrets.js");
const { FORM_MASK } = await import("../../main/services/mask.js");
const { installRealRoutesFetch } = await import("../test-fixtures/real-routes-fetch.js");
const bridge = installRealRoutesFetch(
  [
    { prefix: "/api/wireless/", handler: integrationRoutes },
    { prefix: "/api/log/client", handler: clientLogRoutes },
  ],
  callRoute,
);

const { render, screen, cleanup, fireEvent, act } = await import("@testing-library/react");
const React = (await import("react")).default;
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { TooltipProvider, Toaster } = await import("./ui/index.js");
const { WirelessConnectionsPanel, draftOr, settleDraft } = await import("./wireless-connections-panel.js");

after(async () => {
  await unmountAndTeardown(cleanup, teardown);
});
const clients: InstanceType<typeof QueryClient>[] = [];
afterEach(() => {
  cleanup();
  // A client left holding its cache keeps a timer, and the file never exits. clear() is
  // not enough on its own: a save answering after the unmount still sets a query, and
  // that query would schedule its five-minute garbage collection (see gcTime in mount).
  for (const c of clients.splice(0)) c.clear();
  bridge.holdWritesTo = null;
});

async function mount(): Promise<void> {
  // gcTime Infinity: a query built after the test ends (a late save reply) schedules no collection timer to hold the process open.
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  clients.push(client);
  render(
    React.createElement(
      QueryClientProvider,
      { client },
      React.createElement(TooltipProvider, null, React.createElement(WirelessConnectionsPanel), React.createElement(Toaster)),
    ),
  );
  await settle();
}

/** Type into a field and leave it, which is what saves it. */
function commit(input: HTMLElement, value: string): void {
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value } });
  fireEvent.blur(input);
}

describe("a Spectera connection edited in the panel", () => {
  test("keeps the address, port and password typed one after another, before the first save has answered", async () => {
    // Each field saved the whole config as the panel last heard it from the
    // server, with only the field being left changed. A field left while an
    // earlier save was still out sent the earlier field's OLD value back, so the
    // server put it back: the new password ended up stored for the old address,
    // and the driver sent it there, where it was refused (HTTP 401).
    const list = await wirelessManager.addConnection({ name: "Base station", providerId: "sennheiser-spectera" });
    const id = list[list.length - 1]!.id;
    await wirelessManager.updateConnection({ id, patch: { config: { host: "spectera-a.example", port: 443, password: "entered-for-a" } } });

    await mount();
    fireEvent.click(await eventually(() => screen.getByRole("button", { name: "Expand" })));
    const host = await eventually(() => screen.getByPlaceholderText("192.168.1.130"));
    const port = screen.getByRole("textbox", { name: "HTTPS Port" });
    const password = document.querySelector<HTMLInputElement>('input[type="password"]');
    assert.ok(password !== null, "no password field");

    // Every save lands on the server at once; its answer is held until all three are out.
    let release = () => {};
    bridge.holdWritesTo = { prefix: "/api/wireless/connections/", until: new Promise<void>((r) => (release = r)) };
    commit(host, "spectera-b.example");
    await settle();
    commit(port, "8443");
    await settle();
    commit(password, "entered-for-b");
    await settle();
    release();

    // The last save's password lands after a disk write, so wait for what the
    // server holds rather than a count of turns.
    const saves = bridge.writes.filter((w) => w.method === "PATCH");
    await eventually(async () => {
      assert.equal(saves.length, 3, JSON.stringify(saves));
      const config = wirelessManager.listConnections().find((c) => c.id === id)!.config;
      const stored = (await secretsStore.getSecrets(wirelessSecretSlot(id))).password;
      assert.deepEqual(
        { host: config.host, port: config.port, password: stored },
        { host: "spectera-b.example", port: 8443, password: "entered-for-b" },
        `the server was sent: ${saves.map((w) => w.body).join(" then ")}`,
      );
    });
  });

  test("keeps a field being typed in when another save answers", async () => {
    // The card rebuilt every field from the server's copy whenever a save
    // answered, so a value typed but not yet left was put back to the saved one,
    // and leaving the field then saved the old value to the device.
    const list = await wirelessManager.addConnection({ name: "Base station 2", providerId: "sennheiser-spectera" });
    const id = list[list.length - 1]!.id;
    await wirelessManager.updateConnection({ id, patch: { config: { host: "spectera-a.example", port: 443 } } });

    await mount();
    const expand = await eventually(() => screen.getAllByRole("button", { name: "Expand" }));
    fireEvent.click(expand[expand.length - 1]!);
    const host = await eventually(() => screen.getAllByPlaceholderText("192.168.1.130").at(-1)!);
    const port = screen.getAllByRole("textbox", { name: "HTTPS Port" }).at(-1)!;

    let release = () => {};
    bridge.holdWritesTo = { prefix: "/api/wireless/connections/", until: new Promise<void>((r) => (release = r)) };
    commit(host, "spectera-b.example");
    await settle();
    fireEvent.focus(port);
    fireEvent.change(port, { target: { value: "8443" } });
    // The host's save answers while the port is still being typed.
    release();
    await settle({ turns: 3 });
    bridge.holdWritesTo = null;
    fireEvent.blur(port);
    await settle({ turns: 3 });

    // The answer to a save is read on a later turn, on a loaded machine: wait for the wanted state, which a wrong one never reaches.
    const saves = bridge.writes.filter((w) => w.method === "PATCH").slice(-2);
    await eventually(() => {
      const config = wirelessManager.listConnections().find((c) => c.id === id)!.config;
      assert.deepEqual(
        { host: config.host, port: config.port },
        { host: "spectera-b.example", port: 8443 },
        `the server was sent: ${saves.map((w) => w.body).join(" then ")}`,
      );
    });
  });

  test("keeps a value typed again while the field's earlier save is out", async () => {
    const list = await wirelessManager.addConnection({ name: "Base station 3", providerId: "sennheiser-spectera" });
    const id = list[list.length - 1]!.id;
    await wirelessManager.updateConnection({ id, patch: { config: { host: "spectera-a.example", port: 443 } } });

    await mount();
    const expand = await eventually(() => screen.getAllByRole("button", { name: "Expand" }));
    fireEvent.click(expand[expand.length - 1]!);
    const host = (await eventually(() => screen.getAllByPlaceholderText("192.168.1.130"))).at(-1) as HTMLInputElement;
    let release = () => {};
    bridge.holdWritesTo = { prefix: "/api/wireless/connections/", until: new Promise<void>((r) => (release = r)) };
    commit(host, "spectera-b.example");
    await settle();
    // Typed again while the first save is out: its answer must not take this away.
    fireEvent.focus(host);
    fireEvent.change(host, { target: { value: "spectera-c.example" } });
    release();
    await settle({ turns: 3 });
    bridge.holdWritesTo = null;
    assert.equal(host.value, "spectera-c.example", "a save answering put back what was typed after it");

  });

  test("keeps an address left just before a model is picked, before the address's save has answered", async (t) => {
    // A picked option saves at once, through the same whole-config send.
    const list = await wirelessManager.addConnection({ name: "Receiver", providerId: "sennheiser-ewdx" });
    const id = list[list.length - 1]!.id;
    await wirelessManager.updateConnection({ id, patch: { config: { host: "ewdx-a.example", model: "EM4" } } });

    await mount();
    const expand = await eventually(() => screen.getAllByRole("button", { name: "Expand" }));
    fireEvent.click(expand[expand.length - 1]!);
    const host = await eventually(() => screen.getByPlaceholderText("192.168.1.120"));

    let release = () => {};
    bridge.holdWritesTo = { prefix: "/api/wireless/connections/", until: new Promise<void>((r) => (release = r)) };
    t.after(() => release());
    commit(host, "ewdx-b.example");
    await settle();
    // The model field has no label of its own: it is the select offering the models.
    const model = screen.getAllByRole("combobox").find((b) => (b.textContent ?? "").includes("EM2"));
    assert.ok(model, "no model select");
    fireEvent.change(model, { target: { value: "EM2" } });
    await settle();
    release();
    await settle({ turns: 3 });

    const saves = bridge.writes.filter((w) => w.method === "PATCH").slice(-2);
    assert.equal(saves.length, 2, JSON.stringify(saves));
    await eventually(() => {
      const config = wirelessManager.listConnections().find((c) => c.id === id)!.config;
      assert.deepEqual(
        { host: config.host, model: config.model },
        { host: "ewdx-b.example", model: "EM2" },
        `the server was sent: ${saves.map((w) => w.body).join(" then ")}`,
      );
    });
  });
});

describe("a stored password in the panel", () => {
  /** A Spectera connection with a stored password, its card expanded; the last password field on the page. */
  async function storedPassword(name: string): Promise<{ id: string; field: HTMLInputElement }> {
    const list = await wirelessManager.addConnection({ name, providerId: "sennheiser-spectera" });
    const id = list[list.length - 1]!.id;
    await wirelessManager.updateConnection({ id, patch: { config: { host: "spectera-a.example", port: 443, password: "working-secret" } } });
    await mount();
    const expand = await eventually(() => screen.getAllByRole("button", { name: "Expand" }));
    fireEvent.click(expand[expand.length - 1]!);
    const field = await eventually(() => {
      const all = document.querySelectorAll<HTMLInputElement>('input[type="password"]');
      assert.ok(all.length > 0, "no password field");
      return all[all.length - 1]!;
    });
    return { id, field };
  }

  const storedNow = async (id: string) => (await secretsStore.getSecrets(wirelessSecretSlot(id))).password;
  const patches = (from: number) => bridge.writes.slice(from).filter((w) => w.method === "PATCH");

  test("starts empty with the mask as its placeholder, and left alone sends nothing", async () => {
    const { id, field } = await storedPassword("Masked untouched");
    assert.equal(field.value, "", "the stored mask is the field's value, so typing appends to it");
    assert.equal(field.placeholder, FORM_MASK);
    const before = bridge.writes.length;
    fireEvent.focus(field);
    fireEvent.blur(field);
    await settle({ turns: 3 });
    assert.deepEqual(patches(before), [], "an untouched password field sent something");
    assert.equal(await storedNow(id), "working-secret");
  });

  test("typed into, replaces the stored password with exactly what was typed", async () => {
    const { id, field } = await storedPassword("Masked typed");
    fireEvent.focus(field);
    fireEvent.change(field, { target: { value: "new-secret" } });
    fireEvent.blur(field);
    await eventually(async () => assert.equal(await storedNow(id), "new-secret"));
  });

  test("Backspace over the mask, then leaving, clears the stored password", async () => {
    const { id, field } = await storedPassword("Masked cleared");
    fireEvent.focus(field);
    fireEvent.keyDown(field, { key: "Backspace" });
    fireEvent.blur(field);
    await eventually(async () => assert.equal(await storedNow(id), undefined, "the stored password could not be cleared"));
  });

  test("a value holding the mask's bullets is refused by the server, and the stored one kept", async () => {
    // Pasted from somewhere that copied the bullets: the server's refusal is what stops it now.
    const { id, field } = await storedPassword("Masked pasted");
    const before = bridge.writes.length;
    fireEvent.focus(field);
    fireEvent.change(field, { target: { value: `${FORM_MASK}typed` } });
    fireEvent.blur(field);
    await settle({ turns: 3 });
    assert.equal(patches(before).length, 1);
    assert.equal(await storedNow(id), "working-secret", "the mask with text replaced the stored password");
    await eventually(() => assert.equal(field.value, "", "the refused draft stayed in the field"));
    assert.equal(field.placeholder, FORM_MASK);
  });
});

describe("the polling interval field offers only what the server keeps", () => {
  // The server holds a rate to METER_RATE_MS and refuses one outside it. The field
  // reads the same constant, so what it can send is what the server keeps.
  // (jsdom loads no stylesheet and no layout, so how the field looks is not checked here.)
  async function field(): Promise<HTMLInputElement> {
    await wirelessManager.setMeterRate(1000);
    await mount();
    return eventually(() => {
      const all = screen.getAllByLabelText("Polling interval in milliseconds") as HTMLInputElement[];
      assert.equal(all.at(-1)!.value, "1000");
      return all.at(-1)!;
    });
  }
  const meterWrites = () => bridge.writes.filter((w) => w.url.includes("/api/wireless/meter-rate"));

  test("a rate under the minimum is raised to it before it is sent, never sent and refused", async () => {
    const input = await field();
    const before = meterWrites().length;
    commit(input, "50");
    await eventually(() => assert.equal(wirelessManager.getMeterRate(), METER_RATE_MS.min));
    const sent = meterWrites().slice(before).map((w) => (JSON.parse(w.body ?? "{}") as { ms: number }).ms);
    assert.deepEqual(sent, [METER_RATE_MS.min], "the field sent a rate the server would not keep");
    assert.equal(input.value, String(METER_RATE_MS.min));
  });

  test("0 is raised the same way: it was never an off switch", async () => {
    const input = await field();
    const before = meterWrites().length;
    commit(input, "0");
    await eventually(() => assert.equal(wirelessManager.getMeterRate(), METER_RATE_MS.min));
    assert.deepEqual(meterWrites().slice(before).map((w) => (JSON.parse(w.body ?? "{}") as { ms: number }).ms), [METER_RATE_MS.min]);
  });

  test("a rate in range is stored as typed", async () => {
    const input = await field();
    commit(input, "250");
    await eventually(() => assert.equal(wirelessManager.getMeterRate(), 250));
    assert.equal(input.value, "250");
  });
});

describe("two polling interval saves out at once", () => {
  test("a save that fails after a later one landed shows the rate that one stored", async () => {
    // Deferred reply, no sleeps: 1500 is out and stalls, 2500 saves and is stored, then 1500 fails.
    await wirelessManager.setMeterRate(1000);
    await mount();
    const input = await eventually(() => {
      const all = screen.getAllByLabelText("Polling interval in milliseconds") as HTMLInputElement[];
      assert.equal(all.at(-1)!.value, "1000");
      return all.at(-1)!;
    });
    let failFirst: (r: unknown) => void = () => {};
    const stalled = new Promise((r) => (failFirst = r));
    const viaBridge = globalThis.fetch;
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      if (String(url).includes("/api/wireless/meter-rate") && init?.method === "POST" && init.body === JSON.stringify({ ms: 1500 })) return stalled;
      return viaBridge(url as string, init);
    }) as typeof fetch;
    try {
      commit(input, "1500");
      await settle({ turns: 3 });
      commit(input, "2500");
      await eventually(() => assert.equal(wirelessManager.getMeterRate(), 2500));
      await settle({ turns: 3 });
      failFirst({ ok: false, status: 500, statusText: "500", json: async () => ({ error: "timed out" }), text: async () => '{"error":"timed out"}' });
      await eventually(() => assert.ok(screen.getByText(/Failed to set polling interval: timed out/)));
      await settle({ turns: 3 });
      assert.equal(input.value, "2500", "the field went back to the rate from before the later save");
    } finally {
      globalThis.fetch = viaBridge;
    }
  });
});

describe("a wireless number field stepped once", () => {
  /** A press and release on the field's Increase stepper. */
  function increase(input: HTMLElement): void {
    const plus = input.parentElement?.querySelector('button[aria-label="Increase"]');
    assert.ok(plus, "no Increase stepper");
    // One act: no render between press and release (see osc-targets-panel.test.tsx).
    act(() => {
      fireEvent.pointerDown(plus, { pointerId: 1, isPrimary: true, button: 0 });
      fireEvent.pointerUp(plus, { pointerId: 1 });
    });
  }

  test("saves the stepped polling interval", async () => {
    await wirelessManager.setMeterRate(1000);
    await mount();
    const field = await eventually(() => {
      const all = screen.getAllByLabelText("Polling interval in milliseconds") as HTMLInputElement[];
      assert.equal(all.at(-1)!.value, "1000");
      return all.at(-1)!;
    });
    increase(field);
    await eventually(() => assert.equal(wirelessManager.getMeterRate(), 1100, "the interval saved was not the stepped one"));
  });

  test("saves the stepped port of a connection", async () => {
    const list = await wirelessManager.addConnection({ name: "Stepped port", providerId: "sennheiser-spectera" });
    const id = list[list.length - 1]!.id;
    await wirelessManager.updateConnection({ id, patch: { config: { host: "spectera-a.example", port: 443 } } });
    await mount();
    const expand = await eventually(() => screen.getAllByRole("button", { name: "Expand" }));
    fireEvent.click(expand[expand.length - 1]!);
    const port = await eventually(() => screen.getAllByRole("textbox", { name: "HTTPS Port" }).at(-1)!);
    increase(port);
    await eventually(() => assert.equal(wirelessManager.listConnections().find((c) => c.id === id)!.config.port, 444, "the port saved was not the stepped one"));
  });
});

describe("a wireless connection's number fields while unset", () => {
  async function openUlxd(name: string) {
    const list = await wirelessManager.addConnection({ name, providerId: "shure-ulxd" });
    const id = list[list.length - 1]!.id;
    await mount();
    const row = (await eventually(() => screen.getByDisplayValue(name))) as HTMLInputElement;
    const expand = row.parentElement?.querySelector<HTMLButtonElement>('button[aria-label="Expand"]');
    if (expand) fireEvent.click(expand);
    const port = (await eventually(() => screen.getByRole("textbox", { name: "TCP Port" }))) as HTMLInputElement;
    const channels = screen.getByRole("textbox", { name: "Number of Channels" }) as HTMLInputElement;
    return { id, port, channels };
  }

  test("are empty and show the placeholder, not 0; touching them without typing saves nothing; clearing a set one saves it unset, not 0", async () => {
    const { id, port, channels } = await openUlxd("Unset numbers");
    assert.deepEqual([port.value, channels.value], ["", ""], "an unset number showed a value");
    assert.deepEqual([port.placeholder, channels.placeholder], ["2202", "4"]);

    const before = bridge.writes.length;
    for (const input of [port, channels]) {
      fireEvent.focus(input);
      fireEvent.blur(input);
    }
    // Typed into and emptied again without leaving: still unset, so still nothing to save.
    fireEvent.focus(port);
    fireEvent.change(port, { target: { value: "5" } });
    fireEvent.change(port, { target: { value: "" } });
    fireEvent.blur(port);
    await settle();
    assert.equal(bridge.writes.slice(before).filter((w) => w.method === "PATCH").length, 0, "an unset field left unset was saved");
    const config = () => wirelessManager.listConnections().find((c) => c.id === id)!.config;
    assert.ok(config().port == null || config().port === "", `port stored as ${String(config().port)}`);

    commit(port, "2300");
    await eventually(() => assert.equal(config().port, 2300));
    commit(port, "");
    await eventually(() => assert.ok(config().port == null || config().port === "", `clearing stored ${String(config().port)}`));
    assert.notEqual(config().port, 0);
    assert.equal(port.value, "", "the cleared field did not stay empty");
  });
});

// maxLength is the browser's to enforce, which jsdom does not do for typed text;
// what is checked is that each field carries the bound the server refuses past.
describe("a wireless connection's text fields", () => {
  test("stop at the length the server takes, and a provider's own field is not held to the host's", async () => {
    const list = await wirelessManager.addConnection({ name: "Bounded", providerId: "sennheiser-spectera" });
    const id = list[list.length - 1]!.id;
    await mount();
    const row = (await eventually(() => screen.getByDisplayValue("Bounded"))) as HTMLInputElement;
    assert.equal(row.maxLength, 80, "the connection name has no bound");
    // A connection with no address yet opens expanded; one that does not is opened.
    const expand = row.parentElement?.querySelector<HTMLButtonElement>('button[aria-label="Expand"]');
    if (expand) fireEvent.click(expand);
    const host = (await eventually(() => screen.getByPlaceholderText("192.168.1.130"))) as HTMLInputElement;
    const password = document.querySelector<HTMLInputElement>('input[type="password"]');
    assert.equal(host.maxLength, 253, "the host has no bound");
    assert.equal(password?.maxLength, -1, "the password was held to the host's bound");
    await wirelessManager.removeConnection({ id });
  });
});

describe("a field's draft is looked up by its own key", () => {
  test("a key that is on every object's prototype has no draft", () => {
    for (const key of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      assert.equal(draftOr({}, key, "saved"), "saved", `"${key}" was read as a draft of the field`);
      const drafts = {};
      assert.equal(settleDraft(drafts, key, "x"), drafts, `"${key}" was settled though nothing was typed`);
    }
    assert.equal(draftOr({ host: "typed" }, "host", "saved"), "typed");
    assert.deepEqual(settleDraft({ host: "typed", port: 1 }, "host", "typed"), { port: 1 });
    const typedAgain = { host: "typed again" };
    assert.equal(settleDraft(typedAgain, "host", "typed"), typedAgain, "a draft typed since the save was dropped");
  });
});
