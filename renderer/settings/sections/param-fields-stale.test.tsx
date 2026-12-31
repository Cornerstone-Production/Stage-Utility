// A saved choice the list no longer offers, in every automation param that reads its options at runtime.
//
// The note "No longer offered by the target list" was written for the ProPresenter macro and RossTalk target a
// rule still names after the booth changed. It reaches every source but service types, which say it in their
// own words ("(not in Planning Center)", missingLabel): the guard is that no other source stops saying it.
//
// NOT unit-tested here, and driven in a browser instead: how the note looks under the select.

import assert from "node:assert/strict";
import { after, afterEach, describe, test } from "node:test";

import type { ParamDef } from "@main/types/automation";

import { installRenderDom } from "../../test-dom.js";
import { appProviders } from "../../test-fixtures/app-providers.js";
import { buildOptionSources, OPTION_SOURCE_KEYS, type OptionSources } from "./automation-option-sources.js";

const teardown = installRenderDom();

const { render, cleanup } = await appProviders();
const React = await import("react");
const { ParamField } = await import("./param-fields.js");

afterEach(cleanup);
after(teardown);

const NOTE = "No longer offered by the target list: saved as it is. The target may be off.";

/** `key` answering with one option, "here", and the field holding `value`. */
function mount(key: ParamDef["optionsFrom"] & string, value: string, options = [{ value: "here", label: "Here" }]) {
  const sources: OptionSources = { ...buildOptionSources({}), [key]: { ...buildOptionSources({})[key], options } };
  const spec: ParamDef = { key: "p", label: "Choice", type: "enum", optionsFrom: key };
  render(React.createElement(ParamField, { spec, value, onChange: () => {}, optionSources: sources }));
}

describe("a saved choice its source no longer offers", () => {
  for (const key of OPTION_SOURCE_KEYS.filter((k) => k !== "service-types")) {
    test(`is noted for ${key}, and kept`, () => {
      mount(key, "gone");
      assert.equal(document.body.textContent?.includes(NOTE), true, document.body.textContent ?? "");
    });
    test(`is not noted for ${key} while it is offered, or while the list is empty`, () => {
      mount(key, "here");
      assert.equal(document.body.textContent?.includes(NOTE), false);
      cleanup();
      mount(key, "gone", []);
      assert.equal(document.body.textContent?.includes(NOTE), false);
    });
  }

  test("is left to service types' own words, not this note", () => {
    mount("service-types", "gone");
    assert.equal(document.body.textContent?.includes(NOTE), false);
  });
});
