// A Field names the control beside its FieldLabel. FieldLabel is a <span>, so before
// this a screen reader met every Input, Switch, Select and NumberInput in a settings
// row with no name at all. Each test asks the accessibility tree (getByRole with a
// name), not the markup, and covers one control type the kit draws.

import assert from "node:assert/strict";
import { after, afterEach, describe, test } from "node:test";

import { installRenderDom } from "../../test-dom.js";

const teardown = installRenderDom();

const { render, cleanup, screen } = await import("@testing-library/react");
const React = (await import("react")).default;
const h = React.createElement;
const { Field, FieldContent, FieldLabel, FieldDescription, StackedField } = await import("./field.js");
const { Input } = await import("./input.js");
const { Switch } = await import("./switch.js");
const { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } = await import("./select.js");
const { NumberInput } = await import("./number-input.js");
const { ButtonGroup } = await import("./button-group.js");
const { Button } = await import("./button.js");
const { MultiSelect } = await import("./multi-select.js");

afterEach(cleanup);
after(() => {
  cleanup();
  teardown();
});

const row = (label: string, control: React.ReactNode, description?: string) =>
  h(Field, null, h(FieldContent, null, h(FieldLabel, null, label), description ? h(FieldDescription, null, description) : null), control);

describe("a Field names its one control after its FieldLabel", () => {
  test("a text Input", () => {
    render(row("Server name", h(Input, null)));
    assert.ok(screen.getByRole("textbox", { name: "Server name" }));
  });

  test("a Switch", () => {
    render(row("Auto-update", h(Switch, null)));
    assert.ok(screen.getByRole("switch", { name: "Auto-update" }));
  });

  test("a Select", () => {
    render(
      row(
        "Service type",
        h(Select, { value: "a" }, h(SelectTrigger, null, h(SelectValue, null)), h(SelectContent, null, h(SelectItem, { value: "a" }, "Alpha"))),
      ),
    );
    assert.ok(screen.getByRole("combobox", { name: "Service type" }));
  });

  test("a NumberInput", () => {
    render(row("Port", h(NumberInput, { value: 8788, onChange: () => {} })));
    assert.ok(screen.getByRole("textbox", { name: "Port" }));
  });

  test("a Switch inside a <form>, where Radix draws a hidden twin input beside it", () => {
    render(h("form", null, row("Auto-update", h(Switch, { name: "auto" }))));
    assert.ok(document.querySelector('input[aria-hidden="true"]'), "the form case must really draw the twin");
    assert.ok(screen.getByRole("switch", { name: "Auto-update" }));
  });

  test("a StackedField, which has no Field around it", () => {
    render(h(StackedField, { label: "Notes", children: h(Input, null) }));
    assert.ok(screen.getByRole("textbox", { name: "Notes" }));
  });

  test("the description is the control's accessible description", () => {
    render(row("Port", h(Input, null), "The port the server listens on."));
    assert.equal(screen.getByRole("textbox", { name: "Port" }).getAttribute("aria-describedby") !== null, true);
    assert.ok(screen.getByRole("textbox", { description: "The port the server listens on." }));
  });

  test("a control re-rendered into the Field after the first render is named too", () => {
    const r = render(row("Port", null));
    r.rerender(row("Port", h(Input, null)));
    assert.ok(screen.getByRole("textbox", { name: "Port" }));
  });
});

describe("a Field does not guess", () => {
  test("a control with its own aria-label keeps it", () => {
    render(row("Server name", h(Input, { "aria-label": "Hostname" })));
    assert.ok(screen.getByRole("textbox", { name: "Hostname" }));
  });

  test("a button in the row is not renamed after it", () => {
    render(row("Active plan", h(Button, null, "Refresh")));
    assert.ok(screen.getByRole("button", { name: "Refresh" }));
    assert.equal(screen.queryByRole("button", { name: "Active plan" }), null);
  });

  test("a group of buttons is named, its buttons keep their own names", () => {
    render(row("Plan selection", h(ButtonGroup, { role: "group" }, h(Button, null, "Auto"), h(Button, null, "Manual"))));
    assert.ok(screen.getByRole("group", { name: "Plan selection" }));
    assert.ok(screen.getByRole("button", { name: "Auto" }));
  });

  test("two controls under one label are both left alone: the label cannot say which", () => {
    render(row("Address", h("div", null, h(Input, { placeholder: "host" }), h(Input, { placeholder: "port" }))));
    assert.equal(screen.getAllByRole("textbox").filter((e) => e.getAttribute("aria-labelledby")).length, 0);
  });

  test("a MultiSelect beside an Input counts as a control, so neither is renamed", () => {
    render(row("Sources", h("div", null, h(MultiSelect, { label: "Calendars", options: [], selected: [], onChange: () => {} }), h(Input, null))));
    assert.equal(screen.getByRole("textbox").getAttribute("aria-labelledby"), null);
  });

  test("a nested Field keeps its own label and control", () => {
    render(h(Field, null, h(FieldLabel, null, "Outer"), h(Field, null, h(FieldLabel, null, "Inner"), h(Input, null))));
    assert.ok(screen.getByRole("textbox", { name: "Inner" }));
  });
});
