// A dismissed dialog is never consent to throw work away.
//
// Escape, the close button and a click outside all arrive at one handler. With
// unsaved edits it raises the app's UnsavedChangesDialog — Keep editing /
// Discard / Save & close — whose own comment carries the rule. Save stays
// explicit for the reason the screen-URL dialog gives: closing blurs the field,
// so a blur-save races the unmount, and a value the server REFUSED would read as
// accepted because the dialog is already gone.

import { strict as assert } from "node:assert";
import { after, beforeEach, describe, test } from "node:test";

import { fakeNetwork, reply } from "@main/services/fixtures/fake-network";
import { installDom, settle, unmountAndTeardown } from "../test-dom.js";
import { FakeEventSource } from "../test-fixtures/fake-event-source.js";
import { idleReads } from "../test-fixtures/idle-reads.js";

const teardown = installDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { render, cleanup, fireEvent } = await import("@testing-library/react");
const { withQueryClient, blankState, settleFor } = await import(
  "../test-fixtures/integrations-harness.js"
);
const { INTEGRATION_DESCRIPTOR_FIXTURE } = await import(
  "../test-fixtures/integration-descriptors.js"
);
const { IntegrationDialog } = await import("./integrations-panel.js");
const { StrictMode } = await import("react");

const OBS = INTEGRATION_DESCRIPTOR_FIXTURE.find((d) => d.id === "obs")!;
const PROPRESENTER = INTEGRATION_DESCRIPTOR_FIXTURE.find((d) => d.id === "propresenter")!;

/** When set, a save is answered this many milliseconds late. */
let saveDelayMs = 0;
/** When set, a save is refused. */
let refuse = false;
/** What the server answers a save with: the config it was sent, saved. */
const saved = (id: string) => async (req: { body: unknown }) => {
  if (saveDelayMs > 0) await new Promise((r) => setTimeout(r, saveDelayMs));
  if (refuse) return reply(500, { error: "Disk is full" });
  return blankState(id, { configured: true, config: (req.body as { config: Record<string, unknown> }).config });
};
const net = fakeNetwork({
  ...idleReads("GET /api/update/status"),
  // The fresh install's one instance, which the ProPresenter dialog lists its extra rows beside.
  "GET /api/propresenter/instances": { list: [{ id: "default", name: "Main" }], status: {}, conn: {} },
  "POST /api/integrations/obs/config": saved("obs"),
  "POST /api/integrations/propresenter/config": saved("propresenter"),
});

beforeEach(() => {
  cleanup();
  net.requests.length = 0;
  saveDelayMs = 0;
  refuse = false;
});

after(() => unmountAndTeardown(cleanup, teardown));

/** Every save the dialog sent, to any integration. */
const configPostsAnywhere = () => net.requests.filter((r) => r.method === "POST" && r.path.endsWith("/config"));

interface Opened {
  closes: number;
  container: HTMLElement;
}

async function openObs(): Promise<Opened> {
  const closed = { n: 0 };
  const c = render(
    withQueryClient(
      <IntegrationDialog
        descriptor={OBS}
        state={blankState("obs")}
        onStateChange={() => {}}
        onClose={() => {
          closed.n += 1;
        }}
      />,
    ),
  );
  await settle();
  return {
    get closes() {
      return closed.n;
    },
    container: c.container,
  };
}

const dialogs = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('[role="dialog"]')];
/** The settings dialog, told apart from the confirm by something only the form
 *  carries — the confirm quotes the integration's label back at you, so a match
 *  on the label alone finds either one. */
const settingsWith = (marker: RegExp): HTMLElement => {
  const el = dialogs().find((d) => marker.test(d.textContent ?? ""));
  assert.ok(el, `the settings dialog is not on screen (looking for ${marker})`);
  return el;
};
const settings = (): HTMLElement => settingsWith(/OBS Studio/);
const confirmDialog = (): HTMLElement | undefined =>
  dialogs().find((d) => /Unsaved changes/.test(d.textContent ?? ""));

const hostField = (): HTMLInputElement => {
  const el = settings().querySelector<HTMLInputElement>('[data-config-field="host"] input');
  assert.ok(el, "no host field");
  return el;
};

const button = (root: HTMLElement, label: string): HTMLButtonElement => {
  const el = [...root.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);
  assert.ok(el, `no "${label}" button`);
  return el;
};

const portField = (): HTMLInputElement => {
  const el = settings().querySelector<HTMLInputElement>('[data-config-field="port"] input');
  assert.ok(el, "no port field");
  return el;
};

/** One of NumberInput's themed steppers on the port field. */
const stepper = (label: "Increase" | "Decrease"): HTMLButtonElement => {
  const el = settings().querySelector<HTMLButtonElement>(
    `[data-config-field="port"] button[aria-label="${label}"]`,
  );
  assert.ok(el, `no ${label} stepper on the port field`);
  return el;
};

const type = (value: string) => fireEvent.change(hostField(), { target: { value } });
const escape = () => fireEvent.keyDown(settings(), { key: "Escape" });

/** A NumberInput stepper steps on pointerdown now (press-and-hold repeat —
 *  see number-input.tsx), not on click; a released-quick press is still
 *  exactly one step. */
const tapStepper = (el: HTMLButtonElement) => {
  fireEvent.pointerDown(el, { pointerId: 1, isPrimary: true });
  fireEvent.pointerUp(el, { pointerId: 1, isPrimary: true });
};

describe("dismissing a dialog with unsaved changes", () => {
  test("Escape raises the confirm and does not close", async () => {
    const o = await openObs();
    type("192.0.2.20");
    escape();
    await settle();

    assert.ok(confirmDialog(), "Escape threw the edit away with no question asked");
    assert.equal(o.closes, 0, "the dialog closed anyway");
  });

  test("Keep editing goes back to the form with the edit still in it", async () => {
    const o = await openObs();
    type("192.0.2.20");
    escape();
    await settle();

    fireEvent.click(button(confirmDialog()!, "Keep editing"));
    await settle();

    assert.equal(confirmDialog(), undefined, "the confirm stayed up");
    assert.equal(o.closes, 0);
    assert.equal(hostField().value, "192.0.2.20", "Keep editing lost the edit it was protecting");
  });

  test("Discard closes and writes nothing", async () => {
    const o = await openObs();
    type("192.0.2.20");
    escape();
    await settle();

    fireEvent.click(button(confirmDialog()!, "Discard"));
    await settle();

    assert.equal(o.closes, 1, "Discard did not close the dialog");
    assert.deepEqual(
      configPostsAnywhere(),
      [],
      "Discard saved the changes it was asked to throw away",
    );
  });

  test("Save & close saves first, then closes", async () => {
    const o = await openObs();
    type("192.0.2.20");
    escape();
    await settle();

    fireEvent.click(button(confirmDialog()!, "Save & close"));
    await settleFor(60);

    const saves = net.sent("POST /api/integrations/obs/config");
    assert.equal(saves.length, 1, "Save & close did not save");
    assert.equal(
      (saves[0].body as { config: Record<string, unknown> }).config.host,
      "192.0.2.20",
    );
    assert.equal(o.closes, 1, "it saved but never closed");
  });

  test("a clean dialog closes on Escape with no question", async () => {
    const o = await openObs();
    escape();
    await settle();

    assert.equal(confirmDialog(), undefined, "a clean dialog asked about unsaved work");
    assert.equal(o.closes, 1);
  });

  test("a stepper click and back again leaves nothing to ask about", async () => {
    // The modal must fire for a real edit and nothing else. NumberInput's
    // onChange hands over a NUMBER; storing String(n) made 4455 and "4455"
    // unequal for ever, so one click on the port stepper left Save enabled and
    // put the blocking confirm in front of a config identical to the saved one.
    const o = await openObs();
    tapStepper(stepper("Increase"));
    await settle();
    tapStepper(stepper("Decrease"));
    await settle();

    assert.equal(portField().value, "4455", "the round trip did not land back on the saved port");
    // The disabled PROPERTY, not a class: a utility layer can restyle a button
    // that is still clickable.
    assert.equal(button(settings(), "Save").disabled, true, "Save stayed armed for an unchanged port");

    escape();
    await settle();
    assert.equal(confirmDialog(), undefined, "the confirm blocked a dismissal with nothing to save");
    assert.equal(o.closes, 1);
  });

  test("the footer's Save is the only thing that writes, and it stays open", async () => {
    // Explicit save, still. Nothing here is autosave: typing writes nothing.
    const o = await openObs();
    type("192.0.2.21");
    await settle();
    assert.deepEqual(configPostsAnywhere(), []);

    fireEvent.click(button(settings(), "Save"));
    await settleFor(60);
    assert.equal(net.sent("POST /api/integrations/obs/config").length, 1);
    assert.equal(o.closes, 0, "a footer Save closed the dialog — a refusal would have gone with it");
  });
});

// The rule has to hold for work the dialog does not itself hold.
//
// ProPresenter's extra instances live in ProPresenterInstancesPanel's own
// useState, and `instances` is not in the
// descriptor's configSchema — so the dialog's form-vs-saved comparison was blind
// to them and Escape closed without asking, unmounting the buffer with the
// dialog. Every suite above drives OBS, which has no sub-panel at all; that is
// exactly why this shipped.

const propSettings = (): HTMLElement => settingsWith(/Additional instances/);

/**
 * @param config saved config to open on — `{}` is a fresh install.
 * @param strict wrap in StrictMode, which is how the app itself mounts
 *   (renderer/app/index.tsx). It simulates mount → unmount → mount, so a panel
 *   that registered its unsaved work in an effect and deregistered it in a
 *   cleanup has to end up registered anyway.
 */
async function openProPresenter(
  config: Record<string, unknown> = {},
  strict = false,
): Promise<Opened> {
  const closed = { n: 0 };
  const dialog = withQueryClient(
    <IntegrationDialog
      descriptor={PROPRESENTER}
      state={blankState("propresenter", { config })}
      onStateChange={() => {}}
      onClose={() => {
        closed.n += 1;
      }}
    />,
  );
  const c = render(strict ? <StrictMode>{dialog}</StrictMode> : dialog);
  await settle();
  return {
    get closes() {
      return closed.n;
    },
    container: c.container,
  };
}

/** Add an instance row and name it — the operator's half-finished work. */
async function addInstance(name: string): Promise<void> {
  fireEvent.click(button(propSettings(), "Add instance"));
  await settle();
  const field = propSettings().querySelector<HTMLInputElement>('[aria-label="Instance name"]');
  assert.ok(field, "the new instance row has no name field");
  fireEvent.change(field, { target: { value: name } });
  await settle();
}

const configPosts = () => net.sent("POST /api/integrations/propresenter/config");

const instancesSaved = (): { name?: string }[] => {
  const last = configPosts().at(-1)?.body as { config?: { instances?: { name?: string }[] } } | undefined;
  return last?.config?.instances ?? [];
};

describe("the footer's Save and Discard over a sub-panel's rows", () => {
  test("Save lights up for a row, writes it, and stays open", async () => {
    const o = await openProPresenter();
    assert.equal(button(propSettings(), "Save").disabled, true);
    await addInstance("Overflow");
    fireEvent.click(button(propSettings(), "Save"));
    await settleFor(60);
    assert.deepEqual(instancesSaved().map((r) => r.name), ["Overflow"]);
    assert.equal(configPosts().length, 1, "the form was written too, with nothing changed in it");
    assert.equal(o.closes, 0);
  });

  test("Discard takes the row away and writes nothing", async () => {
    await openProPresenter();
    await addInstance("Overflow");
    fireEvent.click(button(propSettings(), "Discard"));
    await settle();
    assert.equal(propSettings().querySelector('[aria-label="Instance name"]') === null, true);
    assert.equal(button(propSettings(), "Save").disabled, true);
    assert.deepEqual(configPostsAnywhere(), []);
  });
});

describe("dismissing a dialog whose sub-panel holds unsaved rows", () => {
  test("Escape raises the confirm and does not close", async () => {
    const o = await openProPresenter();
    await addInstance("Overflow");

    fireEvent.keyDown(propSettings(), { key: "Escape" });
    await settle();

    assert.ok(confirmDialog(), "Escape threw the unsaved instance away with no question asked");
    assert.equal(o.closes, 0, "the dialog closed anyway");
  });

  test("and under StrictMode, which is how the app actually mounts", async () => {
    // StrictMode runs mount → unmount → mount, so the panel's registration
    // effect fires, its deregistration cleanup fires, and the effect fires
    // again. Ending clean there would put the guard back to where it was.
    const o = await openProPresenter({}, true);
    await addInstance("Overflow");

    fireEvent.keyDown(propSettings(), { key: "Escape" });
    await settle();

    assert.ok(confirmDialog(), "a StrictMode remount deregistered the panel's unsaved work");
    assert.equal(o.closes, 0);
  });

  test("a sub-panel with nothing added still closes on Escape with no question", async () => {
    const o = await openProPresenter();

    fireEvent.keyDown(propSettings(), { key: "Escape" });
    await settle();

    assert.equal(confirmDialog(), undefined, "a clean dialog asked about unsaved work");
    assert.equal(o.closes, 1);
  });

  test("Save & close writes the sub-panel's rows, then closes", async () => {
    const o = await openProPresenter();
    await addInstance("Overflow");

    fireEvent.keyDown(propSettings(), { key: "Escape" });
    await settle();
    assert.ok(confirmDialog(), "Escape threw the unsaved instance away with no question asked");
    fireEvent.click(button(confirmDialog()!, "Save & close"));
    await settleFor(60);

    const rows = instancesSaved();
    assert.equal(rows.length, 1, "Save & close did not write the instance");
    assert.equal(rows[0].name, "Overflow", "it wrote a row, but not the one that was typed");
    assert.equal(o.closes, 1, "it saved but never closed");
  });

  test("Save & close stays open on a refused row, with the row still there", async () => {
    const o = await openProPresenter();
    await addInstance("Overflow");
    refuse = true;
    fireEvent.keyDown(propSettings(), { key: "Escape" });
    await settle();
    fireEvent.click(button(confirmDialog()!, "Save & close"));
    await settleFor(60);
    assert.equal(configPosts().length, 1);
    assert.equal(o.closes, 0, "it closed over a row that was not saved");
    assert.equal(propSettings().querySelector<HTMLInputElement>('[aria-label="Instance name"]')?.value, "Overflow");
  });

  test("the confirm goes busy for the WHOLE save, panels included", async () => {
    // `saving` used to be the FORM's flag, and a dismissal whose only unsaved
    // work is a sub-panel's never sets it — so all three confirm buttons stayed
    // live for the length of the panel's round trip and a second click ran the
    // save again. Driven with a slow reply, since an instant one closes the
    // dialog before a second click is possible.
    const o = await openProPresenter();
    await addInstance("Overflow");

    saveDelayMs = 80;
    fireEvent.keyDown(propSettings(), { key: "Escape" });
    await settle();
    fireEvent.click(button(confirmDialog()!, "Save & close"));
    await settleFor(20);

    // The three choices, not Radix's own X in the corner.
    const busy = [...confirmDialog()!.querySelectorAll("button")].filter((b) =>
      /Keep editing|Discard|Save & close|Saving/.test(b.textContent ?? ""),
    );
    assert.equal(busy.length, 3, `expected three choices, saw ${busy.length}`);
    assert.deepEqual(
      busy.map((b) => b.disabled),
      [true, true, true],
      "the confirm's choices stayed live while the panel was still saving",
    );

    await settleFor(160);
    assert.equal(
      configPosts().length,
      1,
      `the save ran ${configPosts().length} times for one click`,
    );
    assert.equal(o.closes, 1);
  });

  test("Discard closes and writes nothing", async () => {
    const o = await openProPresenter();
    await addInstance("Overflow");

    fireEvent.keyDown(propSettings(), { key: "Escape" });
    await settle();
    assert.ok(confirmDialog(), "Escape threw the unsaved instance away with no question asked");
    fireEvent.click(button(confirmDialog()!, "Discard"));
    await settleFor(60);

    assert.equal(o.closes, 1, "Discard did not close the dialog");
    assert.deepEqual(
      configPostsAnywhere(),
      [],
      "Discard saved the rows it was asked to throw away",
    );
  });
});
