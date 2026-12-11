// The Q-SYS inspector: what choosing, adding and switching mode does to an object's config.
//
// The Core browser's own filtering is pinned in qsys-core-browser.test.tsx; this is
// the half after it: a choice lands in the right field of the right object, a list
// never holds an empty row, and a switch of mode does not leave the other mode's
// bindings behind to be shadowed.
//
// Not unit-tested: how the blocks look in the inspector column (jsdom loads no
// stylesheet). That is checked in a browser.

import { strict as assert } from "node:assert";
import { after, afterEach, describe, test } from "node:test";

import { installDom, unmountAndTeardown } from "../test-dom.js";
import { ok, stubFetchWithLog } from "../test-fixtures/fetch-log.js";

const teardown = installDom();

const { render, cleanup, fireEvent, act } = await import("@testing-library/react");
const React = await import("react");
const { TooltipProvider } = await import("../components/ui/index.js");
const { QsysInspector } = await import("./qsys-inspector.js");
type QsysConfig = import("./qsys-inspector.js").QsysConfig;
type LayoutObjectConfig = import("@main/types/views").LayoutObjectConfig;

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(() => {
  cleanup();
  withChoices = false;
});

const MIX = "Lobby_Mixer";
const CATALOG = {
  designCode: "d1",
  components: [
    {
      name: MIX,
      type: "mixer",
      controls: [
        { Name: "gain", Type: "Float", ValueMin: -100, ValueMax: 20 },
        { Name: "mute", Type: "Boolean" },
        { Name: "load.1", Type: "Trigger" },
        { Name: "load.2", Type: "Trigger" },
        { Name: "match.1", Type: "Boolean" },
        { Name: "zone_name", Type: "Text" },
        { Name: "meter.1", Type: "Float", ValueMin: -100, ValueMax: 20 },
        // A selector plugin's button: a Boolean, its name from the Core's Legend.
        { Name: "Button 2", Type: "Boolean", Legend: "Lectern" },
      ],
    },
    {
      name: "Input_Bank",
      type: "mixer",
      controls: [
        { Name: "input.3.gain", Type: "Float", ValueMin: -100, ValueMax: 20 },
        { Name: "input.3.mute", Type: "Boolean" },
        { Name: "meter.3", Type: "Float", ValueMin: -100, ValueMax: 20, Direction: "Read" },
        { Name: "text.display.3", Type: "Text", Direction: "Read" },
        { Name: "input.4.gain", Type: "Float", ValueMin: -100, ValueMax: 20 },
        { Name: "input.4.mute", Type: "Boolean" },
      ],
    },
    // A Snapshot Controller: load.N is a State Trigger, match.N its Boolean lamp. load.3 has no match.3.
    {
      name: "Snap_Controller",
      type: "snapshot_controller",
      controls: [
        { Name: "load.1", Type: "State Trigger" },
        { Name: "load.2", Type: "State Trigger" },
        { Name: "load.3", Type: "State Trigger" },
        { Name: "match.1", Type: "Boolean", Direction: "Read Only" },
        { Name: "match.2", Type: "Boolean", Direction: "Read Only" },
      ],
    },
    // A Gain block: one channel with no number, its level `gain` and its mute `mute`.
    {
      name: "Zone_Gain",
      type: "gain",
      controls: [
        { Name: "gain", Type: "Float", ValueMin: -100, ValueMax: 20 },
        { Name: "mute", Type: "Boolean" },
      ],
    },
    // A Gain block that also carries numbered channels.
    {
      name: "Gain_Plus",
      type: "gain",
      controls: [
        { Name: "gain", Type: "Float", ValueMin: -100, ValueMax: 20 },
        { Name: "mute", Type: "Boolean" },
        { Name: "input.1.gain", Type: "Float", ValueMin: -100, ValueMax: 20 },
      ],
    },
  ],
};
/** What the next catalog read answers: tests add a control that carries Choices. */
let withChoices = false;
const allow = (control: string, min: number | null = null, max: number | null = null) => ({ component: MIX, control, label: "", min, max, confirm: "none" });
const bank = (control: string, min: number | null = null, max: number | null = null) => ({ component: "Input_Bank", control, label: "", min, max, confirm: "none" });
// input.4.mute is deliberately not allowlisted.
const snap = (control: string) => ({ component: "Snap_Controller", control, label: "", min: null, max: null, confirm: "none" });
const ALLOW = { entries: [snap("load.1"), snap("load.2"), snap("load.3"), allow("gain", -100, 0), allow("mute"), allow("load.1"), allow("load.2"), allow("Button 2"), bank("input.3.gain", -100, 0), bank("input.3.mute"), bank("input.4.gain", -100, 0), { component: "Gain_Plus", control: "gain", label: "", min: -100, max: 0, confirm: "none" }, { component: "Gain_Plus", control: "input.1.gain", label: "", min: -100, max: 0, confirm: "none" }, { component: "Zone_Gain", control: "gain", label: "", min: -100, max: 0, confirm: "none" }, { component: "Zone_Gain", control: "mute", label: "", min: null, max: null, confirm: "none" }] };

const f = stubFetchWithLog((url) => {
  if (url === "/api/qsys/catalog") {
    if (!withChoices) return ok(CATALOG);
    return ok({ ...CATALOG, components: [{ ...CATALOG.components[0], controls: [...CATALOG.components[0]!.controls, { Name: "source", Type: "Text", Choices: ["Mic", "Laptop"] }] }, ...CATALOG.components.slice(1)] });
  }
  if (url === "/api/qsys/allowlist") return ok(ALLOW);
  if (url === "/api/qsys/groups") return ok({ groups: [], rev: "g1" });
  throw new Error(`unexpected request ${url}`);
});
after(() => f.restore());

const wait = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });

/** Mounts the inspector over a config it keeps, as the editor does; `latest()` is what it holds now. */
function mount(initial: QsysConfig) {
  let current: LayoutObjectConfig = initial;
  function Host() {
    const [c, setC] = React.useState<LayoutObjectConfig>(initial);
    current = c;
    return React.createElement(QsysInspector as never, { c, onConfig: (n: LayoutObjectConfig) => setC(n) } as never);
  }
  const r = render(React.createElement(TooltipProvider, null, React.createElement(Host)));
  return { ...r, latest: () => current as never as Record<string, unknown> };
}

async function choose(r: ReturnType<typeof mount>, opener: string | RegExp, control: string, index = 0, component = MIX) {
  fireEvent.click(r.getAllByRole("button", { name: opener })[index]!);
  await wait();
  fireEvent.click(r.getByRole("button", { name: new RegExp(`^${component}`) }));
  await wait();
  // A level row also says its range, after the name.
  fireEvent.click(r.getByRole("button", { name: new RegExp(`^${control}( |$)`) }));
  await wait();
}

const b = (control: string) => ({ component: MIX, control });
/** load.1 on Lobby_Mixer, which carries match.1: filled with its lamp. */
const lit1 = { ...b("load.1"), indicator: b("match.1") };

describe("the Q-SYS inspector", () => {
  test("every object type draws an inspector, the status object having nothing to set", () => {
    const configs: QsysConfig[] = [
      { type: "qsys-fader", binding: null, orientation: "vertical", showDb: true, steps: false, stepDb: 3 },
      { type: "qsys-meter", binding: null, form: "bar" },
      { type: "qsys-mute", binding: null },
      { type: "qsys-button", binding: null, label: "", hold: false },
      { type: "qsys-switch", binding: null, label: "" },
      { type: "qsys-presets", items: [] },
      { type: "qsys-selector", items: [] },
      { type: "qsys-label", binding: null, text: "" },
      { type: "qsys-strip", name: null, label: "", gain: null, mute: null, meter: null },
    ];
    for (const c of configs) {
      cleanup();
      const r = mount(c);
      assert.ok(r.container.querySelector("button"), `${c.type} drew no control`);
    }
    cleanup();
    assert.equal(mount({ type: "qsys-status" }).container.textContent, "");
  });

  test("a fader's level control lands in binding, and its step size shows only with step buttons", async () => {
    const r = mount({ type: "qsys-fader", binding: null, orientation: "vertical", showDb: true, steps: false, stepDb: 3 });
    assert.equal(r.queryByLabelText("Step size"), null);
    await choose(r, "Level control", "gain");
    assert.deepEqual(r.latest().binding, b("gain"));
    fireEvent.click(r.getByRole("switch", { name: "Step buttons" }));
    assert.ok(r.getByLabelText("Step size"), "step size appears with the step buttons");
    assert.equal(r.latest().steps, true);
  });

  test("a strip binds each part from its own kind of control", async () => {
    const r = mount({ type: "qsys-strip", name: null, label: "", gain: null, mute: null, meter: null });
    await choose(r, "Level", "gain");
    await choose(r, "Mute", "mute");
    await choose(r, "Meter", "meter.1");
    await choose(r, "Name", "zone_name");
    const s = r.latest();
    assert.deepEqual([s.gain, s.mute, s.meter, s.name], [b("gain"), b("mute"), b("meter.1"), b("zone_name")]);
  });

  test("adding a preset picks the control first and never adds an empty row", async () => {
    const r = mount({ type: "qsys-presets", items: [] });
    // Open the add browser and shut it without choosing: nothing is added.
    fireEvent.click(r.getByRole("button", { name: "Add preset" }));
    await wait();
    fireEvent.click(r.getByRole("button", { name: "Add preset" }));
    assert.deepEqual(r.latest().items, [], "opening and closing added a row");
    await choose(r, "Add preset", "load.1");
    assert.deepEqual(r.latest().items, [{ label: "load.1", binding: lit1 }]);
    await choose(r, "Add preset", "load.2");
    assert.deepEqual((r.latest().items as { label: string }[]).map((i) => i.label), ["load.1", "load.2"]);
    // A preset's label is the operator's to rename.
    fireEvent.change(r.getAllByLabelText("Label")[0]!, { target: { value: "Full band" } });
    assert.equal((r.latest().items as { label: string }[])[0]!.label, "Full band");
    fireEvent.click(r.getByRole("button", { name: "Remove Full band" }));
    assert.deepEqual((r.latest().items as { label: string }[]).map((i) => i.label), ["load.2"]);
  });

  test("a preset's lamp control is kept when its control is changed", async () => {
    // A lamp the operator chose (not the control's own match.N) goes with the preset, not the snapshot.
    const r = mount({ type: "qsys-presets", items: [{ label: "One", binding: { ...b("load.1"), indicator: b("mute") } }] });
    await choose(r, "Control", "load.2");
    assert.deepEqual((r.latest().items as { binding: unknown }[])[0]!.binding, { ...b("load.2"), indicator: b("mute") });
  });

  const SNAP = (control: string) => ({ component: "Snap_Controller", control });

  test("a preset bound to a snapshot's load.N is lit by its match.N, without setup", async () => {
    const r = mount({ type: "qsys-presets", items: [] });
    await choose(r, "Add preset", "load.2", 0, "Snap_Controller");
    assert.deepEqual((r.latest().items as { binding: unknown }[])[0]!.binding, { ...SNAP("load.2"), indicator: SNAP("match.2") });
  });

  test("a button bound to a snapshot's load.N is lit by its match.N, and the lamp can be cleared", async () => {
    const r = mount({ type: "qsys-button", binding: null, label: "", hold: false });
    await choose(r, "Control", "load.1", 0, "Snap_Controller");
    assert.deepEqual(r.latest().binding, { ...SNAP("load.1"), indicator: SNAP("match.1") });
    fireEvent.click(r.getByRole("button", { name: "Clear Lit by" }));
    await wait();
    assert.deepEqual(r.latest().binding, SNAP("load.1"), "clearing the lamp left it behind");
  });

  test("a snapshot's own lamp follows the control when the control changes; a chosen lamp is kept", async () => {
    const r = mount({ type: "qsys-presets", items: [{ label: "One", binding: { ...SNAP("load.1"), indicator: SNAP("match.1") } }] });
    await choose(r, "Control", "load.2", 0, "Snap_Controller");
    assert.deepEqual((r.latest().items as { binding: unknown }[])[0]!.binding, { ...SNAP("load.2"), indicator: SNAP("match.2") }, "match.1 stayed on load.2");
    await choose(r, "Control", "load.3", 0, "Snap_Controller");
    assert.deepEqual((r.latest().items as { binding: unknown }[])[0]!.binding, SNAP("load.3"), "no match.3 on the component, so no lamp");
  });

  test("a load.N with no match.N of the same number gets no lamp", async () => {
    // Lobby_Mixer carries match.1 but no match.2.
    const r = mount({ type: "qsys-presets", items: [] });
    await choose(r, "Add preset", "load.2");
    assert.deepEqual((r.latest().items as { binding: unknown }[])[0]!.binding, b("load.2"));
  });

  test("a switch changing mode clears the other mode's controls", async () => {
    const r = mount({ type: "qsys-switch", binding: b("mute"), label: "Mute" });
    fireEvent.click(r.getByRole("button", { name: "On and off" }));
    await wait();
    const s = r.latest();
    assert.equal(s.binding, null, "the single control would shadow the pair");
    await choose(r, "On trigger", "load.1");
    await choose(r, "Off trigger", "load.2");
    assert.deepEqual([r.latest().onBinding, r.latest().offBinding], [lit1, b("load.2")]);
    fireEvent.click(r.getByRole("button", { name: "One control" }));
    await wait();
    assert.deepEqual([r.latest().onBinding, r.latest().offBinding], [null, null]);
  });

  test("a button's control type decides which controls it is offered", async () => {
    const r = mount({ type: "qsys-button", binding: null, label: "", hold: false });
    await choose(r, "Control", "load.1");
    assert.deepEqual(r.latest().binding, lit1);
  });

  test("a label's text control and its own text are separate fields", async () => {
    const r = mount({ type: "qsys-label", binding: null, text: "" });
    await choose(r, "Text control", "zone_name");
    fireEvent.change(r.getByLabelText("Text"), { target: { value: "Zone 1" } });
    assert.deepEqual([r.latest().binding, r.latest().text], [b("zone_name"), "Zone 1"]);
  });

  test("a button's Trigger or Momentary type is saved on the object, and a saved momentary reopens as one", async () => {
    const r = mount({ type: "qsys-button", binding: null, label: "", hold: false });
    fireEvent.click(r.getByRole("button", { name: "Momentary" }));
    await wait();
    assert.equal(r.latest().press, "momentary");
    await choose(r, "Control", "mute");
    assert.deepEqual(r.latest().binding, b("mute"), "a momentary is offered on and off controls");
    cleanup();
    const again = mount({ type: "qsys-button", binding: b("mute"), label: "", hold: false, press: "momentary" });
    assert.equal(again.getByRole("button", { name: "Momentary" }).getAttribute("aria-pressed") ?? again.getByRole("button", { name: "Momentary" }).getAttribute("aria-checked"), "true");
    fireEvent.click(again.getByRole("button", { name: "Trigger" }));
    await wait();
    assert.equal(again.latest().press, undefined, "trigger is the absence of the field");
    assert.equal(again.latest().binding, null, "a boolean is not a trigger: the binding is cleared");
  });

  test("a selector's button can be a selector plugin's Boolean, and its row is named as the Core names it", async () => {
    const r = mount({ type: "qsys-selector", items: [] });
    await choose(r, "Add button", "Button 2");
    assert.deepEqual(r.latest().items, [{ label: "Lectern", binding: b("Button 2") }]);
    cleanup();
    // A preset stays a trigger: the Boolean is not offered there.
    const p = mount({ type: "qsys-presets", items: [] });
    fireEvent.click(p.getByRole("button", { name: "Add preset" }));
    await wait();
    fireEvent.click(p.getByRole("button", { name: new RegExp(`^${MIX}`) }));
    await wait();
    assert.equal(p.queryByRole("button", { name: /^Button 2/ }), null);
  });

  test("a selector offers the choice list only where the Core reports Choices", async () => {
    let r = mount({ type: "qsys-selector", items: [] });
    await wait();
    assert.equal(r.queryByRole("button", { name: "Choice list" }), null, "no Choices on this Core, so no choice-list mode");
    assert.ok(r.getByRole("button", { name: "Add button" }), "the set of triggers is always there");
    cleanup();
    withChoices = true;
    r = mount({ type: "qsys-selector", items: [] });
    await wait();
    assert.ok(r.getByRole("button", { name: "Choice list" }));
    cleanup();
    withChoices = false;
    r = mount({ type: "qsys-selector", binding: b("source"), items: [] });
    await wait();
    assert.ok(r.getByRole("button", { name: "Choice list" }), "an existing choice binding stays visible so it can be cleared");
  });

  test("with buttons the choice list does nothing, so it is offered only to clear one that is bound", async () => {
    // The panel draws a selector's buttons when it has any, and its choice list only when it has none.
    const item = { label: "Lectern", binding: b("Button 2") };
    withChoices = true;
    let r = mount({ type: "qsys-selector", items: [item] });
    await wait();
    assert.equal(!!r.queryByRole("button", { name: "Choice list" }), false, "buttons are drawn, so a choice list would be a setting that does nothing");
    cleanup();
    r = mount({ type: "qsys-selector", binding: b("source"), items: [item] });
    await wait();
    assert.ok(r.getByRole("button", { name: "Choice list" }), "a choice binding left under buttons stays visible so it can be cleared");
  });

  test("Bind a channel fills the strip from one component's names, allowlisted writes only, and says why a slot is empty", async () => {
    const r = mount({ type: "qsys-strip", name: null, label: "", gain: null, mute: null, meter: null });
    fireEvent.click(r.getByRole("button", { name: "Bind a channel" }));
    await wait();
    const select = r.getByLabelText("Component") as HTMLSelectElement;
    assert.deepEqual([...select.options].map((o) => o.value), ["", "Lobby_Mixer", "Input_Bank", "Zone_Gain", "Gain_Plus"], "only components with channel-named controls (meter.1 alone makes one), and Gain blocks");
    fireEvent.change(select, { target: { value: "Input_Bank" } });
    await wait();
    fireEvent.click(r.getByRole("button", { name: "Input 4" }));
    await wait();
    const four = r.latest() as Record<string, unknown>;
    const ib = (control: string) => ({ component: "Input_Bank", control });
    assert.deepEqual([four.gain, four.mute, four.meter, four.name], [ib("input.4.gain"), null, null, null]);
    const notes = r.container.querySelector("[data-qsys-fill-notes]")!.textContent ?? "";
    assert.match(notes, /mute control is not on the allowlist/);
    assert.match(notes, /No meter control found/);
    fireEvent.click(r.getByRole("button", { name: "Input 3" }));
    await wait();
    const three = r.latest() as Record<string, unknown>;
    assert.deepEqual([three.gain, three.mute, three.meter, three.name], [ib("input.3.gain"), ib("input.3.mute"), ib("meter.3"), ib("text.display.3")]);
    assert.equal(r.container.querySelector("[data-qsys-fill-notes]"), null, "nothing to explain");
    // Any field can be changed afterwards.
    await choose(r, "Mute", "mute");
    assert.deepEqual((r.latest() as Record<string, unknown>).mute, b("mute"));
  });

  test("Bind a channel offers a Gain block as one channel: level from gain, mute from mute", async () => {
    const r = mount({ type: "qsys-strip", name: null, label: "", gain: null, mute: null, meter: null });
    fireEvent.click(r.getByRole("button", { name: "Bind a channel" }));
    await wait();
    fireEvent.change(r.getByLabelText("Component"), { target: { value: "Zone_Gain" } });
    await wait();
    assert.deepEqual([...r.getByRole("group", { name: "Channel" }).querySelectorAll("button")].map((x) => x.textContent), ["Gain block"]);
    fireEvent.click(r.getByRole("button", { name: "Gain block" }));
    await wait();
    const s = r.latest();
    const zg = (control: string) => ({ component: "Zone_Gain", control });
    assert.deepEqual([s.gain, s.mute, s.meter, s.name], [zg("gain"), zg("mute"), null, null]);
  });

  test("a field's picker, left open, closes when Bind a channel fills it", async () => {
    const r = mount({ type: "qsys-strip", name: null, label: "", gain: null, mute: null, meter: null });
    fireEvent.click(r.getByRole("button", { name: "Level" }));
    await wait();
    assert.equal(r.getByRole("button", { name: "Level" }).getAttribute("aria-expanded"), "true");
    fireEvent.click(r.getByRole("button", { name: "Bind a channel" }));
    await wait();
    fireEvent.change(r.getByLabelText("Component"), { target: { value: "Input_Bank" } });
    await wait();
    fireEvent.click(r.getByRole("button", { name: "Input 3" }));
    await wait();
    assert.deepEqual(r.latest().gain, { component: "Input_Bank", control: "input.3.gain" });
    assert.equal(r.getByRole("button", { name: /^Level$/ }).getAttribute("aria-expanded"), "false", "the Level picker stayed open over the filled field");
  });

  test("Bind a channel closes a field's open picker even when it fills the same channel again", async () => {
    const same = { component: "Input_Bank", control: "input.3.gain" };
    const r = mount({ type: "qsys-strip", name: null, label: "", gain: same, mute: null, meter: null });
    fireEvent.click(r.getByRole("button", { name: "Bind a channel" }));
    await wait();
    fireEvent.change(r.getByLabelText("Component"), { target: { value: "Input_Bank" } });
    await wait();
    fireEvent.click(r.getByRole("button", { name: "Input 3" }));
    await wait();
    // Open the Level picker over the filled field, then fill the same channel once more.
    fireEvent.click(r.getByRole("button", { name: "Level" }));
    await wait();
    assert.equal(r.getByRole("button", { name: "Level" }).getAttribute("aria-expanded"), "true");
    fireEvent.click(r.getByRole("button", { name: "Input 3" }));
    await wait();
    assert.deepEqual(r.latest().gain, same);
    assert.equal(r.getByRole("button", { name: "Level" }).getAttribute("aria-expanded"), "false", "the Level picker stayed open after the same channel was filled again");
  });

  test("a Gain-type component that also has numbered channels offers both: the Gain block and each channel", async () => {
    const r = mount({ type: "qsys-strip", name: null, label: "", gain: null, mute: null, meter: null });
    fireEvent.click(r.getByRole("button", { name: "Bind a channel" }));
    await wait();
    fireEvent.change(r.getByLabelText("Component"), { target: { value: "Gain_Plus" } });
    await wait();
    assert.deepEqual([...r.getByRole("group", { name: "Channel" }).querySelectorAll("button")].map((x) => x.textContent), ["Gain block", "Input 1"]);
    fireEvent.click(r.getByRole("button", { name: "Input 1" }));
    await wait();
    assert.deepEqual(r.latest().gain, { component: "Gain_Plus", control: "input.1.gain" });
  });

  test("Break apart is offered on a strip and calls the editor's action", () => {
    let called = 0;
    const r = render(
      React.createElement(
        TooltipProvider,
        null,
        React.createElement(QsysInspector as never, { c: { type: "qsys-strip", name: null, label: "", gain: null, mute: null, meter: null }, onConfig: () => {}, onBreakApart: () => called++ } as never),
      ),
    );
    fireEvent.click(r.getByRole("button", { name: "Break apart" }));
    assert.equal(called, 1);
  });
});
