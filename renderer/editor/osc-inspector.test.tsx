// The OSC button's inspector: the argument value fields and the feedback match.
//
//  - "Active when =" says "blank = any truthy", so clearing it must store NO match
//    (absent), not "" which never equals anything and left the button dark.
//  - An int or float argument is a number field (NumberInput), so "abc" cannot be
//    saved as an int; a string argument stays free text.
//
// NOT unit-tested: how the stepper looks. jsdom loads no stylesheet.

import { strict as assert } from "node:assert";
import { after, afterEach, describe, test } from "node:test";

import type { LayoutObject, LayoutObjectConfig } from "@main/types/views.js";
import { LAYOUT_OBJECTS } from "../main/layout-objects.js";
import { installRenderDom, resetClientCaches, settle, unmountAndTeardown } from "../test-dom.js";
import { ok, stubFetchWithLog } from "../test-fixtures/fetch-log.js";

const teardown = installRenderDom();

const { render, cleanup, fireEvent, screen } = await import("@testing-library/react");
const React = await import("react");
const { Inspector } = await import("./inspector.js");
const { resolveOscActive } = await import("../main/use-osc-state.js");
const { TooltipProvider } = await import("../components/ui/index.js");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(async () => {
  cleanup();
  await resetClientCaches();
});

type OscC = Extract<LayoutObjectConfig, { type: "osc-button" }>;
const noop = () => {};

/** Mounts the Inspector on an OSC button whose config is a live useState, so a
 *  edit redraws the panel from what it wrote; `seen` collects every config written. */
async function mount(over: Partial<OscC>) {
  const spec = LAYOUT_OBJECTS["osc-button"];
  const seen: OscC[] = [];
  function Wrapper() {
    const [config, setConfig] = React.useState<LayoutObjectConfig>({ ...spec.config(), ...over } as LayoutObjectConfig);
    const o = { id: "o1", x: 0.1, y: 0.1, w: 0.5, h: 0.5, z: 0, config, style: spec.style() } as LayoutObject;
    return React.createElement(Inspector, {
      o, viewId: "v1", viewName: "Test", draftObjects: [], canvas: { width: 1920, height: 1080 },
      parentW: 1920, parentH: 1080, nested: false, locked: false,
      onGeom: noop, onStyle: noop, onResetLook: noop, onReorder: noop, onDuplicate: noop, onRemove: noop,
      onReparentOut: noop, onToggleLock: noop, onSaveGroup: noop, onSnapToGrid: noop, onBound: noop,
      onConfig: (next: LayoutObjectConfig) => { seen.push(next as OscC); setConfig(next); },
    });
  }
  render(
    React.createElement(
      QueryClientProvider,
      { client: new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } }) },
      React.createElement(TooltipProvider, null, React.createElement(Wrapper)),
    ),
  );
  await settle();
  await settle();
  return seen;
}

describe("the OSC button's feedback match", () => {
  test("clearing 'Active when =' stores no match, and a truthy value then lights the button", async () => {
    const f = stubFetchWithLog(() => ok([]));
    try {
      const seen = await mount({ address: "/a", feedback: { address: "/a", equals: 1 } } as Partial<OscC>);
      fireEvent.change(screen.getByLabelText("Active when ="), { target: { value: "" } });
      await settle();
      const fb = seen.at(-1)!.feedback!;
      assert.equal(fb.equals, undefined, `a cleared match must be absent, got ${JSON.stringify(fb.equals)}`);
      assert.equal(resolveOscActive({ values: { "*::/a": 1 } } as never, null, fb), true, "a truthy value must light a blank match");
    } finally {
      f.restore();
    }
  });

  test("a match saved as '' by an older build still lights on any truthy value", () => {
    assert.equal(resolveOscActive({ values: { "*::/a": 1 } } as never, null, { address: "/a", equals: "" }), true);
    assert.equal(resolveOscActive({ values: { "*::/a": 0 } } as never, null, { address: "/a", equals: "" }), false);
  });
});

describe("the OSC button's int and float arguments are number fields", () => {
  test("an int steps by 1 and rounds; a float keeps its decimals; a string stays text", async () => {
    const f = stubFetchWithLog(() => ok([]));
    try {
      const seen = await mount({
        args: [{ type: "i", value: 1 }, { type: "f", value: 0.5 }, { type: "s", value: "x" }],
      } as Partial<OscC>);
      // A NumberInput carries stepper buttons; a plain Input does not.
      const steppers = (n: number) => screen.getByLabelText(`Argument ${n} value`).closest("div.flex")!.querySelectorAll('button[aria-label="Increase"]').length;
      assert.deepEqual([steppers(1), steppers(2), steppers(3)], [1, 1, 0], "int and float are NumberInputs, the string is not");
      fireEvent.change(screen.getByLabelText("Argument 2 value"), { target: { value: "0.25" } });
      await settle();
      assert.equal(seen.at(-1)!.args![1].value, 0.25, "a float must keep its decimals");
      fireEvent.change(screen.getByLabelText("Argument 1 value"), { target: { value: "3.7" } });
      await settle();
      assert.equal(seen.at(-1)!.args![0].value, 4, "an int must be a whole number");
    } finally {
      f.restore();
    }
  });
});
