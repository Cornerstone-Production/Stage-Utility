// A control that does nothing must not be offered.
//
// Every type in IDIOM_TYPES draws through `Readout`, which works its caption,
// value and sub-line sizes out of the BOX HEIGHT and hard-codes their weights.
// It reads neither `style.fontSize` nor `style.fontWeight`. The inspector
// offered both anyway, so an operator could set an attendance or SPL widget to
// 48px and watch nothing move — reported exactly that way.
//
// Rendered, not read off the source. The inspector proper needs a stack of live
// integration hooks to mount, which is why the decision lives in its own
// component: this mounts the real rows and asks what is actually in the DOM.

import { strict as assert } from "node:assert";
import { after, describe, test } from "node:test";

import type { LayoutObjectType } from "../../main/types/stage.js";
import type { LayoutObjectConfig } from "../../main/types/views.js";
import { IDIOM_TYPES } from "../../main/types/readout-types.js";
import { LAYOUT_OBJECTS } from "../main/layout-objects.js";
import { installDom } from "../test-dom.js";

const teardown = installDom();

const { render, cleanup } = await import("@testing-library/react");
const React = await import("react");
const { TextLookRows, UppercaseOption, sizesTypeFromItsBox, textRowsOf } = await import("./inspector-rows.js");

after(() => {
  cleanup();
  teardown();
});

/** The row labels the component put on screen for this config. */
function rowsOf(config: LayoutObjectConfig): string[] {
  const { container, unmount } = render(
    React.createElement(TextLookRows as never, {
      config,
      style: {},
      canvasHeight: 1080,
      onStyle: () => {},
    }),
  );
  // Row renders its label as the first span of the row; a note is a bare <p>.
  const labels = [...container.querySelectorAll("span.truncate")].map((el) => el.textContent ?? "");
  unmount();
  return labels;
}

const rowsFor = (type: LayoutObjectType) => rowsOf(LAYOUT_OBJECTS[type].config());

describe("the type-size rows a widget is offered", () => {
  test("a plain Text object gets both, because it renders at the size they set", () => {
    const rows = rowsFor("text" as LayoutObjectType);
    assert.deepEqual(rows, ["Font size", "Weight", "Color", "Align"]);
  });

  test("every self-sizing readout gets NEITHER, and is told why", () => {
    // EVERY member, not the two that were reported. `people-counter` (attendance)
    // and `spl-meter` are the ones the operator named; the other thirteen were
    // just as dead.
    assert.deepEqual([...IDIOM_TYPES].sort(), [
      "baptism-timer",
      "clock",
      "countdown-timer",
      "integration-status",
      "obs-status",
      "people-counter",
      "pp-timer",
      "reaper-status",
      "record-status",
      "section-chip",
      "service-pacing",
      "slide-progress",
      "spl-meter",
      "timer",
      "wireless-channel",
      "wireless-summary",
    ], "IDIOM_TYPES changed — re-check this list");
    for (const t of IDIOM_TYPES) {
      const rows = rowsFor(t);
      assert.deepEqual(rows, ["Color", "Align"], `${t} still offers ${rows.join(" + ")}, which it does not read`);
    }
  });

  test("the reason is on screen, not merely absent", () => {
    // A row that vanishes with no explanation reads as a missing feature. Both
    // widgets the operator named must SAY that they size themselves.
    for (const t of ["people-counter", "spl-meter"] as LayoutObjectType[]) {
      const { container, unmount } = render(
        React.createElement(TextLookRows as never, { config: LAYOUT_OBJECTS[t].config(), style: {}, canvasHeight: 1080, onStyle: () => {} }),
      );
      const note = container.querySelector("p")?.textContent ?? "";
      assert.match(note, /sets its own type/, `${t} hides the rows without saying why`);
      assert.match(note, /bigger/, `${t} does not tell the operator what to do instead`);
      unmount();
    }
  });

  test("the predicate and the registry agree on who sizes itself", () => {
    const selfSizing = (Object.keys(LAYOUT_OBJECTS) as LayoutObjectType[]).filter(sizesTypeFromItsBox);
    assert.deepEqual([...selfSizing].sort(), [
      "baptism-timer",
      "clock",
      "countdown-timer",
      "integration-status",
      "obs-status",
      "people-counter",
      "pp-timer",
      "reaper-status",
      "record-status",
      "section-chip",
      "service-pacing",
      "slide-progress",
      "spl-meter",
      "timer",
      "wireless-channel",
      "wireless-summary",
    ]);
    assert.deepEqual(new Set(selfSizing), IDIOM_TYPES);
    // And the control still exists for the objects that honour it, so this is a
    // narrowing rather than a removal.
    assert.equal(sizesTypeFromItsBox("text" as LayoutObjectType), false);
    assert.equal(sizesTypeFromItsBox("view-embed" as LayoutObjectType), false);
  });
});

// A Q-SYS object is offered the text rows that reach what it draws, and no others. The
// list was found by changing each setting on each object in a real page and comparing
// what was drawn (a button's colour and weight are its own, a meter bar has no text,
// nothing aligns). Exact, a line per object and mode, so two branches that each change
// one merge without conflict and a row cannot slip back in unseen.
describe("the text rows a Q-SYS object is offered", () => {
  const q = (type: string, over: object = {}) => ({ ...LAYOUT_OBJECTS[type as LayoutObjectType].config(), ...over }) as LayoutObjectConfig;
  const rows = (c: LayoutObjectConfig) => [...textRowsOf(c)].join(", ");

  test("each object and mode, exactly", () => {
    assert.deepEqual(
      [
        `qsys-button: ${rows(q("qsys-button"))}`,
        `qsys-fader, dB readout off, no steps: ${rows(q("qsys-fader", { showDb: false, steps: false }))}`,
        `qsys-fader, dB readout off, steps: ${rows(q("qsys-fader", { showDb: false, steps: true }))}`,
        `qsys-fader, dB readout on: ${rows(q("qsys-fader", { showDb: true, steps: false }))}`,
        `qsys-fader, dense, dB readout on, no steps: ${rows(q("qsys-fader", { showDb: true, steps: false, density: "dense" }))}`,
        `qsys-label: ${rows(q("qsys-label"))}`,
        `qsys-meter, bar: ${rows(q("qsys-meter", { form: "bar" }))}`,
        `qsys-meter, number: ${rows(q("qsys-meter", { form: "number" }))}`,
        `qsys-mute: ${rows(q("qsys-mute"))}`,
        `qsys-presets: ${rows(q("qsys-presets"))}`,
        `qsys-selector: ${rows(q("qsys-selector"))}`,
        `qsys-status: ${rows(q("qsys-status"))}`,
        `qsys-strip, dense, with level: ${rows(q("qsys-strip", { gain: { component: "c", control: "g" }, density: "dense" }))}`,
        `qsys-strip, no level: ${rows(q("qsys-strip", { gain: null }))}`,
        `qsys-strip, with level: ${rows(q("qsys-strip", { gain: { component: "c", control: "g" } }))}`,
        `qsys-switch: ${rows(q("qsys-switch"))}`,
      ],
      [
        "qsys-button: size",
        "qsys-fader, dB readout off, no steps: ",
        "qsys-fader, dB readout off, steps: size",
        "qsys-fader, dB readout on: size, weight",
        "qsys-fader, dense, dB readout on, no steps: weight",
        "qsys-label: size, color, uppercase",
        "qsys-meter, bar: ",
        "qsys-meter, number: size, weight, color, uppercase",
        "qsys-mute: size",
        "qsys-presets: size",
        "qsys-selector: size",
        "qsys-status: size, weight, color, uppercase",
        "qsys-strip, dense, with level: weight, color, uppercase",
        "qsys-strip, no level: size, color, uppercase",
        "qsys-strip, with level: size, weight, color, uppercase",
        "qsys-switch: size, color, uppercase",
      ],
    );
  });

  test("the other objects keep theirs: Lyrics a colour, a readout colour and align, Text all five", () => {
    const of = (t: LayoutObjectType) => [...textRowsOf(LAYOUT_OBJECTS[t].config())].join(", ");
    assert.deepEqual([`lyrics: ${of("lyrics")}`, `spl-meter: ${of("spl-meter")}`, `text: ${of("text")}`], [
      "lyrics: color",
      "spl-meter: color, align",
      "text: size, weight, color, align, uppercase",
    ]);
  });

  test("a meter's bar form shows no text rows at all, and its number form shows its own", () => {
    assert.deepEqual(rowsOf(q("qsys-meter", { form: "bar" })), []);
    assert.deepEqual(rowsOf(q("qsys-meter", { form: "number" })), ["Font size", "Weight", "Color"]);
  });

  test("Uppercase's More options is withheld where nothing would change", () => {
    const more = (c: LayoutObjectConfig) => {
      const { container, unmount } = render(React.createElement(UppercaseOption as never, { config: c, style: {}, onStyle: () => {} }));
      const found = container.textContent?.includes("More options") ?? false;
      unmount();
      return found;
    };
    assert.equal(more(q("qsys-meter", { form: "bar" })), false);
    assert.equal(more(q("qsys-button")), false);
    assert.equal(more(q("qsys-label")), true);
  });
});
