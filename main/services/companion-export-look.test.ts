// What the picker draws of a Companion export: colours, icons, references and
// the extent of a page.
//
// Every case runs the real parsers over the synthetic fixture, whose shapes were
// read off a real Companion 5 export (see fixtures/companion-export.ts): a box
// layer's `color` is the background and a text layer's `color` the text, both
// 24-bit RGB integers; an icon is the image layer's `base64Image.value`; a
// `button-reference` carries only `options.location`; every page declares an
// 18 by 8 `gridSize` whatever it uses.

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { findPairs, importedCues, parseButtons, parsePages } from "./companion-export.js";
import { fingerprintParams, readFingerprint } from "./companion-fingerprint.js";
import { FIXTURE_ICON, FIXTURE_PAGES, companionExportFixture } from "./fixtures/companion-export.js";

const buttons = parseButtons(companionExportFixture());
const { summaries, views } = parsePages(companionExportFixture());
const byLabel = (label: string, page: number) => buttons.find((b) => b.label === label && b.page === page)!;
const viewOf = (n: number) => views.find((v) => v.page === n)!;
const keyAt = (page: number, row: number, col: number) =>
  viewOf(page).keys.find((k) => k.row === row && k.col === col)!;

describe("a button's colours", () => {
  test("the box layer is the background and the text layer the text, as CSS hex", () => {
    const on = byLabel("Projectors ON", 1);
    assert.equal(on.bg, "#2e6691");
    assert.equal(on.fg, "#f4f0ec");
  });

  test("a button with no colours of its own reads the chrome's: black ground, white text", () => {
    const off = byLabel("Projectors OFF", 1);
    assert.equal(off.bg, "#000000");
    assert.equal(off.fg, "#ffffff");
  });

  test("a background that is an expression is null, not a colour", () => {
    assert.equal(byLabel("House Lights ON", 1).bg, null);
  });
});

describe("the page list", () => {
  test("every page with its name and how many labelled buttons it has", () => {
    assert.deepEqual(
      summaries.map((p) => `${p.page}|${p.name}|${p.labelled}`),
      [
        `1|${FIXTURE_PAGES.screens}|6`,
        `2|${FIXTURE_PAGES.lights}|6`,
        `3|${FIXTURE_PAGES.cameras}|6`,
        "4|PAGE|0",
        `5|${FIXTURE_PAGES.recorders}|11`,
      ],
    );
  });
});

describe("one page as the picker draws it", () => {
  test("disabled style layers stay out of the picker, cue names and fingerprints", () => {
    const doc = companionExportFixture() as {
      pages: { "1": { controls: { "0": { "1": { style: { layers: unknown[] } } } } } };
    };
    const disabled = { value: false };
    const layers = doc.pages["1"].controls["0"]["1"].style.layers;
    layers.unshift(
      { type: "box", enabled: disabled, color: { value: 0x112233 } },
      { type: "image", enabled: disabled, base64Image: { value: "data:image/png;base64,AAAA" } },
      {
        type: "text", enabled: disabled, text: { value: "old $(custom:old)" },
        color: { value: 0x112233 }, fontsize: { value: 50 },
      },
    );

    const parsed = parseButtons(doc);
    const on = parsed.find((b) => b.page === 1 && b.row === 0 && b.col === 1)!;
    const key = parsePages(doc).views[0]!.keys.find((k) => k.row === 0 && k.col === 1)!;
    assert.deepEqual({
      label: key.label, text: key.text, vars: key.vars, bg: key.bg, fg: key.fg, size: key.size, icon: key.icon,
      cue: importedCues(parsed).get("1:0:1")?.slug,
      pairs: findPairs(parsed).filter((p) => p.page === 1 && p.on === on).map((p) => p.base),
      fingerprint: readFingerprint(fingerprintParams(on, "in-place", "")).label,
    }, {
      label: "Projectors ON", text: "Projectors ON", vars: [], bg: "#2e6691", fg: "#f4f0ec", size: 11.7,
      icon: FIXTURE_ICON, cue: "room_a_screens_projectors_on", pairs: ["Projectors"], fingerprint: "Projectors ON",
    });
  });

  test("an icon is the image layer's data URI, and a built-in image name is not an icon", () => {
    assert.equal(keyAt(1, 0, 1).icon, FIXTURE_ICON);
    assert.equal(keyAt(1, 2, 3).label, "Take Screens");
    assert.equal(keyAt(1, 2, 3).icon, null);
  });

  test("a key carries its own colours", () => {
    const k = keyAt(1, 0, 1);
    assert.deepEqual([k.kind, k.label, k.bg, k.fg, k.pickable], ["button", "Projectors ON", "#2e6691", "#f4f0ec", true]);
  });

  test("a reference draws as the key it points at, marked, and a press goes to that key", () => {
    const ref = keyAt(3, 5, 11);
    assert.equal(ref.kind, "reference");
    assert.equal(ref.label, "Projectors ON");
    assert.equal(ref.bg, "#2e6691");
    assert.equal(ref.icon, FIXTURE_ICON);
    assert.deepEqual(ref.target, { page: 1, row: 0, col: 1 });
    assert.equal(ref.pickable, true);
  });

  test("a reference to nothing is a blank key that cannot be picked", () => {
    const ref = keyAt(3, 5, 12);
    assert.deepEqual([ref.kind, ref.label, ref.pickable], ["reference", "", false]);
    assert.deepEqual(ref.target, { page: 99, row: 0, col: 0 });
  });

  test("page furniture is blank and cannot be picked", () => {
    const controls = viewOf(1).keys.filter((k) => k.kind === "page-control");
    assert.deepEqual(
      controls.map((k) => `${k.row}/${k.col}|${k.label}|${k.pickable}`),
      ["7/0||false", "7/1||false", "7/2||false"],
    );
  });

  test("a button with actions and no label is pickable, and draws blank", () => {
    assert.equal(keyAt(1, 3, 0).pickable, true);
    assert.equal(keyAt(1, 3, 0).label, "");
  });

  test("references and furniture are not buttons: the button list is unchanged by them", () => {
    assert.equal(buttons.length, 30);
    assert.ok(!buttons.some((b) => b.page === 3 && b.row === 5));
  });
});

describe("a page's extent", () => {
  /** A document with one page holding only the given controls. */
  const doc = (controls: Record<string, Record<string, unknown>>) => ({
    pages: { "1": { name: "P", controls, gridSize: { minColumn: 0, maxColumn: 17, minRow: 0, maxRow: 7 } } },
  });
  const btn = { type: "button-layered", style: { layers: [{ type: "text", text: { value: "X", isExpression: false } }] } };

  test("is at least 8 columns by 4 rows however little is used", () => {
    const v = parsePages(doc({ "0": { "0": btn } })).views[0]!;
    assert.deepEqual([v.cols, v.rows], [8, 4]);
  });

  test("grows to what is used, not to the declared grid", () => {
    const v = parsePages(doc({ "0": { "0": btn }, "5": { "11": btn } })).views[0]!;
    assert.deepEqual([v.cols, v.rows], [12, 6]);
  });

  test("a page with no controls at all is still 8 by 4", () => {
    const v = parsePages({ pages: { "1": { name: "Empty" } } }).views[0]!;
    assert.deepEqual([v.cols, v.rows, v.keys.length], [8, 4, 0]);
  });

  test("a key beyond 64 columns or 64 rows is ignored, so a hostile export cannot ask for a huge grid", () => {
    const v = parsePages(doc({ "0": { "0": btn, "63": btn, "64": btn, "99999": btn, "-1": btn }, "63": { "0": btn }, "64": { "0": btn }, "-1": { "0": btn }, "99999": { "5": btn } })).views[0]!;
    assert.deepEqual([v.cols, v.rows], [64, 64]);
    assert.deepEqual(
      v.keys.map((k) => `${k.row}/${k.col}`).sort(),
      ["0/0", "0/63", "63/0"],
    );
  });

  test("the fixture's wide page", () => {
    const v = viewOf(3);
    assert.deepEqual([v.cols, v.rows], [13, 8]);
  });
});

describe("the page's keys and the button list agree", () => {
  // An unlabelled control whose only action names no connection is in neither: the list drops
  // it, so the page must not offer it, or picking it finds nothing to press.
  const doc = companionExportFixture() as { pages: Record<string, { controls: Record<string, Record<string, unknown>> }> };
  doc.pages["1"]!.controls["6"] = {
    ...(doc.pages["1"]!.controls["6"] ?? {}),
    "6": {
      type: "button-layered",
      style: { layers: [] },
      steps: { "0": { action_sets: { down: [{ type: "action", id: "x", definitionId: "power", connectionId: "", options: {}, children: {} }], up: [] }, options: {} } },
    },
  };
  const listed = new Set(parseButtons(doc).map((b) => `${b.page}/${b.row}/${b.col}`));
  const pickable = parsePages(doc).views.flatMap((v) =>
    v.keys.filter((k) => k.pickable).map((k) => (k.target ? `${k.target.page}/${k.target.row}/${k.target.col}` : `${v.page}/${k.row}/${k.col}`)),
  );

  test("every key a page offers is a button the list has", () => {
    assert.deepEqual(pickable.filter((p) => !listed.has(p)), []);
  });

  test("and the odd control is the case that tells them apart", () => {
    assert.equal(listed.has("1/6/6"), false);
    assert.equal(pickable.includes("1/6/6"), false);
  });
});

// "Use another button's style": Companion draws a button carrying an internal `bank_style`
// feedback with the look of the button at that location; its own layers are blank.
// Shapes read off a real export; labels here are invented.
describe("a button that uses another button's style", () => {
  const ICON = "data:image/png;base64,AAAA";
  const layers = (text: string, bg: number, fg: number, icon: string | null = null) => [
    { id: "box0", type: "box", color: { value: bg, isExpression: false } },
    { id: "image0", type: "image", base64Image: { value: icon, isExpression: false } },
    { id: "text0", type: "text", text: { value: text, isExpression: false }, color: { value: fg, isExpression: false } },
  ];
  const button = (text: string, bg: number, fg: number, extra: Record<string, unknown> = {}, icon: string | null = null) => ({
    type: "button-layered",
    style: { layers: layers(text, bg, fg, icon) },
    steps: { "0": { action_sets: { down: [{ type: "action", connectionId: "c1", definitionId: "go" }] } } },
    ...extra,
  });
  const styleFrom = (loc: unknown, over: Record<string, unknown> = {}) => ({
    feedbacks: [
      { type: "feedback", connectionId: "internal", definitionId: "bank_style", options: { location: loc }, ...over },
    ],
  });
  const at = (value: string) => ({ isExpression: false, value });
  const doc = (controls: Record<string, Record<string, unknown>>) => ({
    instances: { c1: { label: "Dev", moduleId: "mod" } },
    pages: { "1": { name: "P", controls } },
  });
  const key = (controls: Record<string, Record<string, unknown>>, row: number, col: number) =>
    parsePages(doc(controls)).views[0]!.keys.find((k) => k.row === row && k.col === col)!;

  // The copier's own layers are the blank black box a real one carries.
  const copier = (loc: unknown, over: Record<string, unknown> = {}) => button("", 0, 0, styleFrom(loc, over));

  test("takes the label, colours and icon of the button it copies, and the press stays its own", () => {
    const controls = { "0": { "0": button("Source", 0x112233, 0xffeedd, {}, ICON), "1": copier(at("1/0/0")) } };
    const k = key(controls, 0, 1);
    assert.deepEqual([k.label, k.bg, k.fg, k.icon], ["Source", "#112233", "#ffeedd", ICON]);
    const listed = parseButtons(doc(controls)).find((b) => b.col === 1)!;
    assert.deepEqual([listed.label, listed.bg, listed.fg, listed.page, listed.row, listed.col], ["Source", "#112233", "#ffeedd", 1, 0, 1]);
    assert.equal(k.pickable, true);
  });

  test("a chain of two is followed to the end", () => {
    const controls = { "0": { "0": button("End", 0x010203, 0x040506), "1": copier(at("1/0/0")), "2": copier(at("1/0/1")) } };
    assert.equal(key(controls, 0, 2).label, "End");
    assert.equal(key(controls, 0, 2).bg, "#010203");
  });

  test("a broken style chain keeps the last button's look", () => {
    const controls = {
      "0": {
        "0": button("Last button", 0x010203, 0x040506, styleFrom(at("1/0/4"))),
        "1": copier(at("1/0/0")),
        "2": button("Other button", 0x112233, 0xffffff, styleFrom(at("1/0/5"))),
        "3": copier(at("1/0/2")),
        "4": { type: "pageup" },
      },
    };
    assert.deepEqual([1, 3].map((col) => {
      const k = key(controls, 0, col);
      return [k.label, k.bg, k.fg];
    }), [["Last button", "#010203", "#040506"], ["Other button", "#112233", "#ffffff"]]);
  });

  test("a cycle falls back to the button's own look and does not hang", () => {
    const controls = { "0": { "0": { ...button("A", 0x111111, 0xffffff), ...styleFrom(at("1/0/1")) }, "1": { ...button("B", 0x222222, 0xffffff), ...styleFrom(at("1/0/0")) } } };
    assert.equal(key(controls, 0, 0).label, "A");
    assert.equal(key(controls, 0, 1).label, "B");
  });

  test("a cycle of three does too, whichever button the depth cap runs out on", () => {
    const loop = (name: string, next: number) => ({ ...button(name, 0x111111, 0xffffff), ...styleFrom(at(`1/0/${next}`)) });
    const controls = { "0": { "0": loop("A", 1), "1": loop("B", 2), "2": loop("C", 0) } };
    assert.deepEqual([0, 1, 2].map((c) => key(controls, 0, c).label), ["A", "B", "C"]);
  });

  test("an expression location, a disabled feedback and a missing target leave the own look", () => {
    const src = button("Source", 0x112233, 0xffffff);
    const controls = {
      "0": {
        "0": src,
        "1": { ...button("Own1", 0, 0xffffff), ...styleFrom({ isExpression: true, value: "1/0/0" }) },
        "2": { ...button("Own2", 0, 0xffffff), ...styleFrom(at("1/0/0"), { disabled: true }) },
        "3": { ...button("Own3", 0, 0xffffff), ...styleFrom(at("1/5/5")) },
      },
    };
    for (const col of [1, 2, 3]) assert.equal(key(controls, 0, col).label, `Own${col}`);
  });

  test("a copier with no text of its own is listed and found by the label it shows", () => {
    const controls = { "0": { "0": button("Source", 0, 0xffffff), "1": copier(at("1/0/0")) } };
    assert.deepEqual(
      parseButtons(doc(controls)).map((b) => b.label),
      ["Source", "Source"],
    );
  });
});
