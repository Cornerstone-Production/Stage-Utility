// Resi's Devices to watch, driven through the real panel over the fake network: what
// it opens with on an install that only has the old text field, what a Save stores,
// and what a list that will not read leaves alone.

import { strict as assert } from "node:assert";
import { after, beforeEach, describe, test } from "node:test";

import { fakeNetwork, reply } from "@main/services/fixtures/fake-network";
import { MASK } from "@main/services/mask";
import { installDom, settle } from "../test-dom.js";
import { appProviders } from "../test-fixtures/app-providers.js";
import { FakeEventSource } from "../test-fixtures/fake-event-source.js";

const teardown = installDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { render, fireEvent, screen } = await appProviders();
const { blankState, PanelHost } = await import("../test-fixtures/integrations-harness.js");
const { ResiDevicesPanel } = await import("./resi-devices-panel.js");

const INVENTORY = {
  encoders: [{ id: "slate", name: "Slate Encoder" }, { id: "basalt", name: "" }],
  decoders: [{ id: "juniper", name: "Juniper Room" }],
};
let inventory: () => unknown;
const net = fakeNetwork({
  "GET /api/resi/inventory": () => inventory(),
  "POST /api/integrations/resi/config": (req) => blankState("resi", { configured: true, config: (req.body as { config: Record<string, unknown> }).config }),
});
beforeEach(() => {
  net.requests.length = 0;
  inventory = () => INVENTORY;
});
after(teardown);

let account = 0;
async function mount(config: Record<string, unknown> = {}): Promise<void> {
  render(<PanelHost><ResiDevicesPanel state={blankState("resi", { configured: true, config: { username: `user${++account}@example.invalid`, password: MASK, ...config } })} onStateChange={() => {}} /></PanelHost>);
  await settle();
}
const text = () => (document.body.textContent ?? "").replace(/\s+/g, " ");
const button = (label: string) => screen.getByRole("button", { name: label }) as HTMLButtonElement;
const box = (label: string) => screen.getByRole("checkbox", { name: label }) as HTMLButtonElement;
const boxes = () => screen.getAllByRole("checkbox").map((b: HTMLElement) => [b.closest("label")!.textContent, b.getAttribute("aria-checked"), (b as HTMLButtonElement).disabled]);
const choose = (value: string) => fireEvent.change(screen.getByRole("combobox", { name: "Encoder selection" }), { target: { value } });
const type = (label: string, value: string) => fireEvent.change(screen.getByRole("textbox", { name: label }), { target: { value } });
async function saved(): Promise<unknown> {
  fireEvent.click(button("Save"));
  await settle();
  return net.sent("POST /api/integrations/resi/config").at(-1)?.body;
}
const entry = (kind: string, id: string, name = "", site = "") => ({ kind, id, name, site });

describe("what it opens with", () => {
  test("nothing saved: every encoder, no decoder, and nothing to save", async () => {
    await mount({ encoderIds: "" });
    assert.deepEqual(boxes(), [["Slate Encoder", "true", true], ["Encoder 2", "true", true], ["Juniper Room", "false", false]]);
    assert.equal(button("Save").disabled, true);
  });

  test("ids from the old text field are that selection, and one Resi does not list says so", async () => {
    await mount({ encoderIds: "basalt, gone" });
    assert.deepEqual(boxes(), [["Slate Encoder", "false", false], ["Encoder 2", "true", false], ["goneResi no longer lists this", "true", false], ["Juniper Room", "false", false]]);
    assert.equal(button("Save").disabled, true);
  });

  test("before the sign-in is saved it asks Resi nothing", async () => {
    await mount({ password: "" });
    assert.match(text(), /Save the Resi email and password/);
    assert.equal(net.requests.length, 0);
  });
});

describe("what Save stores", () => {
  test("a decoder and a name, with every encoder still watched", async () => {
    await mount();
    fireEvent.click(box("Juniper Room"));
    type("Slate Encoder friendly name", " Main ");
    type("Juniper Room site label", "North");
    assert.deepEqual(await saved(), { config: { devices: { encoderMode: "all", devices: [entry("decoder", "juniper", "", "North"), entry("encoder", "slate", "Main")] } } });
  });

  test("choosing encoders starts from all of them, and unticking one leaves the rest", async () => {
    await mount();
    choose("selected");
    fireEvent.click(box("Slate Encoder"));
    assert.deepEqual(await saved(), { config: { devices: { encoderMode: "selected", devices: [entry("encoder", "basalt")] } } });
  });

  test("a selection looked at as all of them comes back as it was", async () => {
    await mount({ encoderIds: "basalt" });
    choose("all");
    choose("selected");
    assert.deepEqual(boxes().slice(0, 2), [["Slate Encoder", "false", false], ["Encoder 2", "true", false]]);
  });

  test("Discard puts back what was saved", async () => {
    await mount({ devices: { encoderMode: "selected", devices: [entry("encoder", "slate", "Main")] } });
    type("Slate Encoder friendly name", "Other");
    fireEvent.click(box("Encoder 2"));
    assert.equal(button("Discard").disabled, false);
    fireEvent.click(button("Discard"));
    assert.equal((screen.getByRole("textbox", { name: "Slate Encoder friendly name" }) as HTMLInputElement).value, "Main");
    assert.equal(box("Encoder 2").getAttribute("aria-checked"), "false");
    assert.equal(button("Save").disabled, true);
  });
});

test("a list that will not read says why, keeps the edit, calls nothing missing, and Try again reads it", async () => {
  inventory = () => reply(502, { error: "Resi returned HTTP 500" });
  await mount({ devices: { encoderMode: "selected", devices: [entry("encoder", "slate", "Main")] } });
  assert.match(text(), /Couldn't read the devices from Resi: Resi returned HTTP 500/);
  assert.doesNotMatch(text(), /no longer lists|None on this account/);
  type("Main friendly name", "Stage");
  inventory = () => INVENTORY;
  fireEvent.click(button("Try again"));
  await settle();
  assert.doesNotMatch(text(), /Couldn't read/);
  assert.equal((screen.getByRole("textbox", { name: "Slate Encoder friendly name" }) as HTMLInputElement).value, "Stage");
});
