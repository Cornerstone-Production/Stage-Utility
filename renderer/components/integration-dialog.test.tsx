// Every one of this build's dialogs, opened.
//
// The page's whole shape now depends on the dialog: a card holds no form, so an
// integration whose dialog throws or comes up empty has no settings at all. This
// opens every one against the real components and checks the things that
// differ between them — the wide variant, the footer actions, and the inbound
// case that gets neither a switch nor a Save.

import { strict as assert } from "node:assert";
import { after, beforeEach, describe, test, type TestContext } from "node:test";

import { fakeNetwork, type FakeNetwork, type Route } from "@main/services/fixtures/fake-network";
import type { IntegrationDescriptor } from "@main/types/integrations";
import type { PropInstancesDTO } from "@main/types/live";
import { DEFAULT_STAGE_STATE } from "../main/test-render-ctx.js";
import { installDom, unmountAndTeardown } from "../test-dom.js";
import { idleReads } from "../test-fixtures/idle-reads.js";

const teardown = installDom();

const { render, cleanup, fireEvent } = await import("@testing-library/react");
const { installQuietEventSource, integrationsServer, withQueryClientAndRouter, integrationCard, settleFor, actIdle } = await import(
  "../test-fixtures/integrations-harness.js"
);
const { INTEGRATION_DESCRIPTOR_FIXTURE } = await import(
  "../test-fixtures/integration-descriptors.js"
);
const { WIDE_DIALOG_IDS, WIDE_PANEL_ATTR } = await import("./integration-dialog-size.js");
const { IntegrationsPanel } = await import("./integrations-panel.js");

installQuietEventSource();

beforeEach(() => cleanup());

after(() => unmountAndTeardown(cleanup, teardown));

const dialog = (): HTMLElement | null => document.querySelector<HTMLElement>('[role="dialog"]');

/** What each dialog reads as it opens, beside the page's own. An integration not named here reads nothing more. */
const READS: Record<string, Record<string, Route>> = {
  osc: { "GET /api/osc/targets": [], "GET /api/osc/feedback-port": { port: 9000 } },
  prodcom: { ...idleReads("GET /api/prodcom/transcript"), "GET /api/prodcom/channels": [] },
  propresenter: {
    "GET /api/propresenter/instances": { list: [{ id: "default", name: "Main" }], status: {}, conn: {} } satisfies PropInstancesDTO,
  },
  "ross-tsl": idleReads("GET /api/people/count"),
  rosstalk: { "GET /api/rosstalk/targets": { targets: [], simulate: true } },
  scores: { "GET /api/scores/favourites": { favourites: [] } },
  wireless: {
    "GET /api/wireless/providers": [{ id: "none", kind: "wireless", label: "None", docs: "wireless", configSchema: [] }] satisfies IntegrationDescriptor[],
    "GET /api/wireless/connections": [],
    "GET /api/wireless/meter-rate": { ms: 1000 },
  },
};

/** The network for the test `t`, answering the page and the dialogs of `ids`, which a test opens one after another.
 *  `reads` are the ones a test makes beyond those. */
let net: FakeNetwork;
function serve(t: TestContext, ids: string[], overrides: Record<string, Partial<IntegrationState>> = {}, reads: Record<string, Route> = {}): void {
  const server = integrationsServer(overrides);
  net = fakeNetwork(
    {
      ...server.routes,
      "GET /api/state": DEFAULT_STAGE_STATE,
      ...idleReads("GET /api/update/status"),
      ...Object.assign({}, ...ids.map((id) => READS[id])),
      ...reads,
    },
    t,
  );
}

/** Open `id`'s dialog on a page drawn over whatever network is in place. */
async function show(id: string) {
  const c = render(withQueryClientAndRouter(<IntegrationsPanel />));
  await actIdle();
  fireEvent.click(await integrationCard(c.container, id));
  await settleFor(60);
  const d = dialog();
  assert.ok(d, `the ${id} dialog did not open`);
  return d;
}

async function open(t: TestContext, id: string) {
  serve(t, [id]);
  return show(id);
}

const labels = (root: HTMLElement) =>
  [...root.querySelectorAll("button")].map((b) => b.textContent?.trim()).filter(Boolean);

describe("every dialog", () => {
  for (const d of INTEGRATION_DESCRIPTOR_FIXTURE) {
    test(`${d.id} opens with its name and its settings`, async (t) => {
      const content = await open(t, d.id);
      assert.match(content.textContent ?? "", new RegExp(d.label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

      // Whichever way this integration is configured, the body is not empty:
      // either the schema form rendered its fields, or a bespoke panel is there.
      const hasFields = content.querySelectorAll("[data-config-field]").length;
      const hasPanel = content.querySelector(`[${WIDE_PANEL_ATTR}]`) !== null;
      const bodyText = (content.querySelector(".overflow-y-auto")?.textContent ?? "").trim();
      assert.ok(
        hasFields > 0 || hasPanel || bodyText.length > 0,
        `${d.id}'s dialog body is empty — it has no settings at all`,
      );
      if (d.configSchema.length > 0) {
        // Fields can be hidden by showIf (YouTube declares six, shows three), so
        // this is a floor on purpose — the exact count belongs to the descriptor.
        assert.ok(hasFields > 0, `${d.id} declares ${d.configSchema.length} fields and rendered none`);
      }
    });
  }

  test("only the five repeater integrations render a panel that cannot wrap", async (t) => {
    // The direction integration-dialog-size.test.tsx cannot check on its own: it
    // renders the five panels, this renders every BODY. Between them,
    // neither a missing marker nor a stray one can pass.
    const marked: string[] = [];
    serve(t, INTEGRATION_DESCRIPTOR_FIXTURE.map((d) => d.id));
    for (const d of INTEGRATION_DESCRIPTOR_FIXTURE) {
      const content = await show(d.id);
      if (content.querySelector(`[${WIDE_PANEL_ATTR}]`)) marked.push(d.id);
      cleanup();
    }
    assert.deepEqual(marked.sort(), [...WIDE_DIALOG_IDS].sort());
  });
});

describe("the dialog header", () => {
  // jsdom loads no stylesheet and measures nothing, so this holds the classes that make the
  // phone layout, not the layout: a long connection message squeezed the description to a word a
  // line at 390px when the badge and switch shared its row. Driven in a browser at 390 and 1280 wide.
  const cls = (el: Element | null | undefined) => (el?.getAttribute("class") ?? "").split(/\s+/);

  test("below sm it is title, then badge and switch, then the description; from sm up one row", async (t) => {
    const content = await open(t, "obs");
    const title = content.querySelector("h2")!;
    const description = document.getElementById(content.getAttribute("aria-describedby") ?? "");
    const wrapper = title.parentElement;
    const header = wrapper?.parentElement;
    const badgeRow = content.querySelector('[aria-label="Enable OBS Studio"]')?.parentElement;
    assert.ok(header && wrapper && description && badgeRow, "the header's parts were not found");
    assert.deepEqual([cls(header).includes("flex-col"), cls(header).includes("sm:flex-row")], [true, true], "a column on a phone, a row from sm");
    assert.equal(cls(wrapper).includes("max-sm:contents"), true, "title and description are the header's own children on a phone, so the badge row can sit between them");
    assert.equal(cls(title).includes("max-sm:pr-6"), true, "the title keeps clear of the corner X");
    assert.equal(cls(badgeRow).includes("max-sm:order-1"), true, "the badge row comes after the title");
    assert.equal(cls(description).includes("max-sm:order-2"), true, "the description comes last");
    assert.deepEqual([cls(badgeRow).includes("sm:ml-auto"), cls(badgeRow).includes("sm:mr-6")], [true, true], "from sm the badge row is at the right, clear of the X");
    assert.equal(cls(badgeRow).includes("mr-6"), false, "no right margin below sm: the row is under the X, not beside it");
  });
});

describe("the dialog footer", () => {
  // The video card's bespoke panel replaces the form with "Open Video
  // feeds". An <a href> IS the navigation mechanism, so asserting the real,
  // resolved href (not a stub prop, not a button with an onClick) proves a
  // click actually goes to /video-feeds, the same way it would in a browser.
  test("the video card's panel links to /video-feeds, a real anchor href — not a button, not a dead link", async (t) => {
    const content = await open(t, "video");
    const link = [...content.querySelectorAll<HTMLAnchorElement>("a")].find(
      (a) => a.textContent?.trim() === "Open Video feeds",
    );
    assert.ok(link, "no \"Open Video feeds\" anchor in the video card's panel");
    assert.equal(link!.getAttribute("href"), "/video-feeds");
  });

  test("a dialog has a switch exactly when the switch would gate something", async (t) => {
    // The card's rule, held in the dialog header too (integration-tile.test.tsx
    // says why each of these has none).
    const switchless: string[] = [];
    serve(t, INTEGRATION_DESCRIPTOR_FIXTURE.map((d) => d.id));
    for (const d of INTEGRATION_DESCRIPTOR_FIXTURE) {
      const content = await show(d.id);
      if (!content.querySelector(`[aria-label="Enable ${d.label}"]`)) switchless.push(d.id);
      cleanup();
    }
    assert.deepEqual(switchless.sort(), [
      "companion",
      "osc",
      "rosstalk",
      "wireless",
    ]);
  });

  test("Companion is two cards: its address to copy, and the outbound fields with Test, Browse buttons and Save", async (t) => {
    // Two halves in one dialog. The first card is the inbound half (what to type
    // into Companion); the second is the outbound half (where this server dials
    // Companion to press buttons). As a bespoke panel the info REPLACED the form,
    // so the host and port the server declared were never on screen, and the
    // fixture's empty schema let the "declares N fields and rendered none" guard
    // above pass over it.
    const content = await open(t, "companion");
    const cards = [...content.querySelectorAll("[data-companion-card]")].map((c) => c.getAttribute("data-companion-card"));
    assert.deepEqual(cards, ["inbound", "outbound"], "Companion is not two cards, inbound then outbound");
    const headings = [...content.querySelectorAll("[data-companion-card] h3")].map((h) => h.textContent);
    assert.deepEqual(headings, ["Companion controls Stage Utility", "Stage Utility presses Companion buttons"]);
    // The fake server never delivers a LAN address, so what the card says in its place is the address's state.
    assert.match(content.querySelector('[data-companion-card="inbound"]')?.textContent ?? "", /Host|LAN address unavailable/, "the address is gone from the first card");
    const fields = [...content.querySelectorAll("[data-config-field]")].map((f) => f.getAttribute("data-config-field"));
    assert.deepEqual(fields, ["host", "port"], "the outbound host and port fields are not rendered");
    for (const f of content.querySelectorAll("[data-config-field]")) {
      assert.ok(f.closest('[data-companion-card="outbound"]'), "a field is outside the outbound card");
    }
    const l = labels(content);
    assert.ok(l.includes("Test"), "no Test for the outbound half");
    assert.ok(l.includes("Browse buttons"), "no Browse buttons");
    assert.ok(l.includes("Save"), "no Save for the outbound half");
    assert.ok(l.includes("Discard"), "no Discard for the outbound half");
    assert.equal(l.includes("Test connection"), false, "Test is in the footer as well as the card");
  });

  test("Companion's Test runs from its card and its answer is read in that card", async (t) => {
    const content = await open(t, "companion");
    const test = [...content.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Test")!;
    fireEvent.click(test);
    await settleFor(60);
    const shown = content.querySelector('[data-companion-card="outbound"] [data-test-result]');
    assert.ok(shown, "the Test's answer is not in the outbound card");
    assert.equal(shown!.getAttribute("data-test-result"), "ok");
    assert.equal(content.querySelectorAll("[data-test-result]").length, 1, "the answer is drawn in the footer as well as the card");
  });

  test("Companion opens with its saved host, an edit is saved with Save, and the write carries both fields", async (t) => {
    // The guard the Companion card lacked: that the fields are the saved config, that typing
    // in them is an edit, and that Save sends exactly what is on screen.
    serve(t, ["companion"], { companion: { config: { host: "10.0.0.5", port: 8000 }, configured: true } });
    const c = render(withQueryClientAndRouter(<IntegrationsPanel />));
    await actIdle();
    fireEvent.click(await integrationCard(c.container, "companion"));
    await settleFor(60);
    const content = dialog()!;
    const host = content.querySelector('[data-config-field="host"] input') as HTMLInputElement;
    assert.equal(host.value, "10.0.0.5", "the saved host is not on screen");
    assert.equal((content.querySelector('[data-config-field="port"] input') as HTMLInputElement).value, "8000");
    const save = () => [...content.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Save") as HTMLButtonElement;
    assert.equal(save().disabled, true, "Save is live with nothing edited");
    fireEvent.change(host, { target: { value: "10.0.0.9" } });
    await settleFor(20);
    assert.equal(save().disabled, false, "an edit did not make the card dirty");
    fireEvent.click(save());
    await settleFor(60);
    const wrote = net.sent("POST /api/integrations/:id/config").filter((p) => p.path === "/api/integrations/companion/config");
    assert.equal(wrote.length, 1);
    assert.deepEqual(wrote[0]!.body, { config: { host: "10.0.0.9", port: 8000 } });
  });

  test("a Test's answer goes when a field changes and when Save lands: it never outlives the settings it ran against", async (t) => {
    serve(t, ["companion"], { companion: { config: { host: "10.0.0.5", port: 8000 }, configured: true } });
    const c = render(withQueryClientAndRouter(<IntegrationsPanel />));
    await actIdle();
    fireEvent.click(await integrationCard(c.container, "companion"));
    await settleFor(60);
    const content = dialog()!;
    const btn = (t: string) => [...content.querySelectorAll("button")].find((b) => b.textContent?.trim() === t) as HTMLButtonElement;
    const answers = () => content.querySelectorAll("[data-test-result]").length;
    fireEvent.click(btn("Test"));
    await settleFor(60);
    assert.equal(answers(), 1, "no answer to start from");
    fireEvent.change(content.querySelector('[data-config-field="host"] input')!, { target: { value: "10.0.0.9" } });
    await settleFor(20);
    assert.equal(answers(), 0, "an answer stayed over an edited field");
  });

  test("Save and Discard clear the answer too, and a Test that finishes after an edit is not shown", async (t) => {
    const content = await open(t, "obs");
    const field = () => content.querySelector("[data-config-field] input") as HTMLInputElement;
    const btn = (t: string) => [...content.querySelectorAll("button")].find((b) => b.textContent?.trim() === t) as HTMLButtonElement;
    const answers = () => content.querySelectorAll("[data-test-result]").length;
    // Test is disabled over edits, so each answer is got from the saved settings.
    fireEvent.click(btn("Test connection"));
    await settleFor(60);
    assert.equal(answers(), 1);
    fireEvent.change(field(), { target: { value: "edited" } });
    fireEvent.click(btn("Save"));
    await settleFor(60);
    assert.equal(answers(), 0, "an answer stayed after Save");
    fireEvent.click(btn("Test connection"));
    await settleFor(60);
    assert.equal(answers(), 1);
    fireEvent.change(field(), { target: { value: "again" } });
    fireEvent.click(btn("Discard"));
    await settleFor(20);
    assert.equal(answers(), 0, "an answer stayed after Discard");
    // Edited while the Test is still running: the answer, when it lands, is about the old settings.
    fireEvent.click(btn("Test connection"));
    fireEvent.change(field(), { target: { value: "during" } });
    await settleFor(60);
    assert.equal(answers(), 0, "a Test that finished after an edit was shown");
  });

  test("a footer dialog's Test waits for Save while the fields hold edits, and says so", async (t) => {
    const content = await open(t, "obs");
    const test = () => [...content.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Test connection") as HTMLButtonElement;
    assert.equal(test().disabled, false);
    fireEvent.change(content.querySelector("[data-config-field] input")!, { target: { value: "edited" } });
    await settleFor(20);
    assert.equal(test().disabled, true, "Test stayed live over unsaved fields");
    assert.match(content.querySelector("[data-test-needs-save]")?.textContent ?? "", /Save first/);
  });

  test("the same in a footer dialog: an edit clears the answer beside Test connection", async (t) => {
    const content = await open(t, "obs");
    const fieldInput = content.querySelector("[data-config-field] input") as HTMLInputElement;
    fireEvent.click([...content.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Test connection")!);
    await settleFor(60);
    assert.equal(content.querySelectorAll("[data-test-result]").length, 1);
    fireEvent.change(fieldInput, { target: { value: "x" } });
    await settleFor(20);
    assert.equal(content.querySelectorAll("[data-test-result]").length, 0, "the footer kept a stale answer");
  });

  test("Test waits for Save while the fields hold edits, and says so", async (t) => {
    // Test reads the SAVED host and port. Beside edited fields it would answer for a Companion
    // the operator is not looking at.
    serve(t, ["companion"], { companion: { config: { host: "10.0.0.5", port: 8000 }, configured: true } });
    const c = render(withQueryClientAndRouter(<IntegrationsPanel />));
    await actIdle();
    fireEvent.click(await integrationCard(c.container, "companion"));
    await settleFor(60);
    const content = dialog()!;
    const test = () => [...content.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Test") as HTMLButtonElement;
    assert.equal(test().disabled, false);
    assert.equal(content.querySelector("[data-test-needs-save]") === null, true);
    fireEvent.change(content.querySelector('[data-config-field="host"] input')!, { target: { value: "10.0.0.9" } });
    await settleFor(20);
    assert.equal(test().disabled, true, "Test stayed live over unsaved fields");
    assert.match(content.querySelector("[data-test-needs-save]")?.textContent ?? "", /Save first/);
  });

  test("Escape in Companion's page list closes the list, not the dialog behind it", async (t) => {
    // The list is a popover of its own inside the dialog. Escape pressed in its filter was
    // Radix's too, and closed the whole dialog, over unsaved fields and all.
    serve(
      t,
      ["companion"],
      {},
      {
        "GET /api/companion/buttons": { ok: true, buttons: [], pages: [{ page: 1, name: "Main", labelled: 2 }, { page: 3, name: "Looks", labelled: 4 }], cachedAt: 1 },
        "GET /api/companion/pages/:page": { ok: true, page: 1, name: "Main", cols: 8, rows: 4, keys: [], cachedAt: 1 },
      },
    );
    const c = render(withQueryClientAndRouter(<IntegrationsPanel />));
    await actIdle();
    fireEvent.click(await integrationCard(c.container, "companion"));
    await settleFor(60);
    const content = dialog()!;
    fireEvent.click([...content.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Browse buttons")!);
    await settleFor(60);
    fireEvent.click(content.querySelector('[aria-label="Companion page"]')!);
    await settleFor(20);
    const filter = content.querySelector('[aria-label="Filter pages"]') as HTMLElement;
    assert.ok(filter, "the page list did not open");
    fireEvent.keyDown(filter, { key: "Escape" });
    await settleFor(60);
    assert.equal(content.querySelector('[aria-label="Filter pages"]') === null, true, "Escape left the list open");
    assert.equal(dialog() !== null, true, "Escape closed the dialog as well as the list");
    // And with the list closed, Escape is the dialog's again.
    fireEvent.keyDown(content.querySelector('[aria-label="Companion page"]')!, { key: "Escape" });
    await settleFor(60);
    assert.equal(dialog() === null, true, "Escape no longer closes the dialog once the list is shut");
  });

  test("Planning Center keeps Refresh now and its synced label", async (t) => {
    const content = await open(t, "planning-center");
    assert.ok(labels(content).includes("Refresh now"));
    assert.match(content.textContent ?? "", /Never synced|Synced /);
    assert.ok(labels(content).includes("Test connection"));
  });

  test("ProdCom keeps Clear transcript", async (t) => {
    const content = await open(t, "prodcom");
    assert.ok(labels(content).includes("Clear transcript"));
  });

  test("ProdCom opens when the server's channels and transcript are not lists", async (t) => {
    serve(t, ["prodcom"], {}, { "GET /api/prodcom/channels": {}, "GET /api/prodcom/transcript": {} });
    await show("prodcom");
  });

  test("only Planning Center and ProdCom carry their own action", async (t) => {
    serve(t, ["obs", "reaper", "smaart"]);
    for (const id of ["obs", "reaper", "smaart"]) {
      const content = await show(id);
      const l = labels(content);
      assert.ok(l.includes("Test connection"), `${id} lost Test connection`);
      assert.equal(l.includes("Refresh now"), false, `${id} grew a Refresh now`);
      assert.equal(l.includes("Clear transcript"), false, `${id} grew a Clear transcript`);
      cleanup();
    }
  });

  test("a panel that saves its own list gets no Save, Discard or Test", async (t) => {
    // wireless, osc, rosstalk and scores each save as they are edited and had
    // none of these in the row either. Companion is not in this list: its cards
    // hold a real form, which keeps Save and Discard and has its own Test.
    serve(t, ["wireless", "osc", "rosstalk", "scores"]);
    for (const id of ["wireless", "osc", "rosstalk", "scores"]) {
      const content = await show(id);
      const l = labels(content);
      for (const gone of ["Save", "Discard", "Test connection"]) {
        assert.equal(l.includes(gone), false, `${id}'s dialog grew a "${gone}" it never had`);
      }
      cleanup();
    }
  });

  test("Save and Discard are dead until something is edited", async (t) => {
    const content = await open(t, "obs");
    const save = [...content.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Save")!;
    const discard = [...content.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Discard")!;
    assert.equal(save.disabled, true);
    assert.equal(discard.disabled, true);

    fireEvent.change(content.querySelector<HTMLInputElement>('[data-config-field="host"] input')!, {
      target: { value: "192.0.2.31" },
    });
    await settleFor();
    assert.equal(save.disabled, false);
    assert.equal(discard.disabled, false);
  });
});
