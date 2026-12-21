// One rundown, called from three places — and it has to stay that way.
//
// The requirement was that nothing looks different between the ServiceCue page,
// the `script` View-kind and the layout object. That was true the day it was
// built, verified in a browser: the rundown TABLE hashed identically on the page
// and inside a custom layout. A browser check proves it once; this stops it
// quietly becoming false later, which is the failure mode that matters — nobody
// re-runs a manual comparison before shipping an unrelated change.
//
// Deliberately structural rather than visual. A screenshot diff would be the
// obvious answer and the wrong one: it needs a browser, real PCO data and a
// frozen clock, and it fails for reasons that have nothing to do with the claim.
// What actually guarantees identical output is that there is only ONE component,
// so that is what gets asserted — no surface may grow its own rundown markup.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { EMBEDDABLE_VIEW_KINDS, isEmbeddableViewKind } from "./layout-objects.js";
import { embedRefusal } from "./embed-chain.js";
import { everyViewKind, type ViewKind } from "../../main/types/views.js";

/** Every kind a View can be — so "exactly these are embeddable" is checked
 *  against the real set rather than a list that can quietly fall behind. */
// everyViewKind, not a `ViewKind[]` annotation: an annotation refuses a kind
// that does not exist and says nothing about one left out, and a list that has
// fallen behind makes every assertion below quietly narrower.
const ALL_VIEW_KINDS = everyViewKind([
  "slots",
  "dashboard",
  "stage",
  "transcription",
  "custom",
  "script",
  "spl-rundown",
  "calendar",
]);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = (f: string) => fs.readFileSync(path.join(HERE, f), "utf8");

/** The three files that put a plan rundown on a screen. The layout object no
 *  longer names ServiceCue itself — every embedded View of every kind goes
 *  through embedded-view.tsx, so that is the surface now. */
const SURFACES = {
  page: "servicecue-plan-view.tsx",
  viewKind: "servicecue-view.tsx",
  layoutObject: "embedded-view.tsx",
} as const;

/** The shared implementation every one of them must go through. */
const SHARED = "servicecue-body.tsx";

describe("the rundown has one implementation", () => {
  it("every surface renders the shared body", () => {
    for (const [name, file] of Object.entries(SURFACES)) {
      const src = read(file);
      const usesShared =
        /<ServiceCueBody\b/.test(src) || /<ServiceCue\b/.test(src);
      assert.ok(usesShared, `${name} (${file}) no longer renders the shared rundown`);
    }
  });

  it("no surface builds its own rundown table", () => {
    // RundownTable is the row-level primitive. The moment a surface reaches for
    // it directly it has its own copy of the markup around it, which is exactly
    // how the three rundowns drifted apart the first time. Only the shared body
    // and the ServiceCue settings preview may use it.
    for (const [name, file] of Object.entries(SURFACES)) {
      const src = read(file);
      assert.ok(
        !/<RundownTable\b/.test(src),
        `${name} (${file}) renders RundownTable directly — build on ${SHARED} instead`,
      );
    }
  });

  it("the shared body owns the column and live-state derivation", () => {
    // If a surface computed its own columns or its own "is this plan live", the
    // two could disagree while the markup stayed identical — a rundown
    // highlighting a row on a service that is not running looks fine and is
    // wrong. The derivation lives in the hook; nobody else may call the pieces.
    const shared = read(SHARED);
    for (const fn of ["buildServiceCueColumns", "resolveServiceCueSpec", "computeClocks"]) {
      assert.ok(shared.includes(fn), `${SHARED} should own ${fn}`);
    }
    for (const [name, file] of Object.entries(SURFACES)) {
      const src = read(file);
      for (const fn of ["buildServiceCueColumns", "resolveServiceCueSpec", "computeClocks"]) {
        assert.ok(
          !src.includes(fn),
          `${name} (${file}) derives ${fn} itself — use useServiceCueRender`,
        );
      }
    }
  });

  // ANY quoted string, not `className="…"`.
  //
  // The narrower form could not fail on four of the six files it was widened to
  // cover. It required a double quote immediately after `className=`, and these
  // files overwhelmingly write className={cn("flex h-screen", …)} or a template
  // literal — so writing the defect back in the shape those files already use
  // left the scan green.
  //
  // The comment hazard the first draft hit is still real: servicecue-body.tsx's
  // own docblock names `su-h-viewport` in backticks to explain why not to use it.
  // Handled by skipping lines that OPEN with a comment marker, which is far
  // narrower than stripping comments wholesale — that has its own history here
  // of swallowing real code and hiding a route. A line beginning `*` or `//` is
  // prose in this codebase; a line beginning with code is code, and a trailing
  // comment naming the token on such a line turns this red, which is the safe
  // direction.
  const VIEWPORT_HEIGHT = /["'`][^"'`\n]*(?:su-h-viewport|h-\[100dvh\]|h-\[100vh\]|h-screen|h-dvh)/;
  const isProse = (line: string) => /^\s*(?:\/\/|\*|\/\*)/.test(line);
  const viewportHeightLines = (src: string) =>
    src.split("\n").filter((l) => !isProse(l) && VIEWPORT_HEIGHT.test(l));

  /**
   * Every component that renders both on a display and inside an Embedded view
   * tile, so it must fill whatever box it is given rather than assume it owns
   * the screen.
   *
   * A RECORD over ViewKind, not a list. The list arrived stale: it said "six,
   * not two" while the same work added a fifth surface, calendar-view.tsx,
   * which draws both on a display (stage-view.tsx) and in a tile
   * (embedded-view.tsx) — and it simply was not scanned. A Record makes the
   * COMPILER name a kind nobody added, the shape KIND_DRAWS_TOP_BAR already
   * uses.
   *
   * The value is the file that owns the kind's body on every surface it appears
   * on — for `slots` and `custom` that is a shared component rather than a
   * *-view.tsx, which is the point: it is the body that must not claim the
   * screen, wherever the route around it lives.
   */
  const VIEWPORT_HEIGHT_GUARDED: Record<ViewKind, string> = {
    slots: "../components/slots-columns.tsx",
    dashboard: "dashboard-view.tsx",
    stage: "stage-display-view.tsx",
    transcription: "transcription-view.tsx",
    custom: "layout-renderer.tsx",
    script: SURFACES.viewKind,
    "spl-rundown": "spl-rundown-view.tsx",
    calendar: "calendar-view.tsx",
  };

  it("no view surface sizes itself to the viewport", () => {
    // It is embedded in boxes of several different shapes — a page, a tile, a
    // console. A viewport height here means 100% of the SCREEN rather than of
    // the box it was given — on the page that pushes the last rows past the
    // clip, hidden by the sticky footer, so it looks right and scrolls short.
    // An earlier draft of the shared rundown body did exactly that.
    //
    // SHARED is scanned alongside the kinds: it is not a ViewKind of its own,
    // but it is the body three of them render.
    const offenders: string[] = [];
    for (const file of [SHARED, ...Object.values(VIEWPORT_HEIGHT_GUARDED)]) {
      for (const line of viewportHeightLines(read(file))) offenders.push(`${file}: ${line.trim()}`);
    }
    assert.deepEqual(offenders, [], "a view surface sized itself to the viewport — use h-full");
  });
});

describe("embedding cannot recurse", () => {
  // The first version of this asserted that the string `kind !== "custom"`
  // appeared SOMEWHERE in a 2,500-line file, and that the renderer lacked one
  // particular literal. Both halves were satisfiable while the behaviour broke:
  // any unrelated expression keeps the positive half true, and a custom branch
  // spelled differently slips past the negative one. A guard that can pass on
  // the bug it guards is the recurring failure in this repo, so the decision was
  // moved into a function and the function is what gets called here.

  it("refuses a view that is already being drawn above this one", () => {
    // Custom views used to be barred outright, which made recursion impossible
    // by making the only nestable kind unavailable. They render now, so the
    // guard is a real one: the ancestor chain, checked per box.
    assert.equal(isEmbeddableViewKind("custom"), true);
    assert.ok(embedRefusal("v-1", ["v-1"]), "a view inside itself was not refused");
    assert.ok(embedRefusal("v-9", ["a", "b", "c"]), "unbounded nesting was not refused");
    assert.equal(embedRefusal("v-9", ["a", "b"]), null, "legal nesting was refused");
  });

  it("offers exactly the kinds that render in a box", () => {
    // ONE assertion, against ALL_VIEW_KINDS.
    //
    // There were two, and they contradicted each other. The first was a
    // written-out literal — ALL_VIEW_KINDS reordered — defended by a comment
    // saying it kept embeddability "a deliberate decision"; the second asserted
    // the two sets are equal, which makes any deliberate EXCLUSION a failure.
    // The second is the one that describes the code: every kind renders in a
    // box, and EmbeddedView's switch is exhaustive over ViewKind.
    //
    // It is also the only one of the two that can fail usefully. ALL_VIEW_KINDS
    // is built by everyViewKind, which the compiler holds to the full union, so
    // a kind added to ViewKind and forgotten in EMBEDDABLE_VIEW_KINDS turns this
    // red. Against a hand-written literal it would have stayed green.
    //
    // Excluding a kind later is still open — it just has to be done here, in the
    // open, rather than by a literal drifting.
    assert.deepEqual([...EMBEDDABLE_VIEW_KINDS].sort(), [...ALL_VIEW_KINDS].sort());
  });

  // "never offers a kind it cannot render" used to live here, walking every kind
  // and checking the picker against the renderer. It guarded a real hazard while
  // the two lists could differ; isOfferableInEmbedPicker now just calls
  // isEmbeddableViewKind, so the loop asserted a function equals itself. What
  // actually stops a kind being offered that cannot be drawn is EmbeddedView's
  // exhaustive switch over ViewKind — a compile error, not a test — plus the
  // list equality asserted above.
});
