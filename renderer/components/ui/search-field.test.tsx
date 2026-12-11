// SearchField: the label is the input's accessible name, typing reports the
// string, and a ref reaches the input. Sizes, padding and the icon's position are
// CSS jsdom does not load; those are checked by eye in a browser, not here.

import { strict as assert } from "node:assert";
import { after, afterEach, describe, test } from "node:test";

import { installDom, unmountAndTeardown } from "../../test-dom.js";

const teardown = installDom();

const { fireEvent, render, screen, cleanup } = await import("@testing-library/react");
const { createRef, useState } = await import("react");
const { SearchField } = await import("./search-field.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(() => cleanup());

function Harness() {
  const [q, setQ] = useState("");
  return <SearchField value={q} onChange={setQ} aria-label="Search things" placeholder="Search things" />;
}

describe("SearchField", () => {
  test("is a textbox named by its aria-label and reports what is typed", () => {
    render(<Harness />);
    const input = screen.getByRole("textbox", { name: "Search things" }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "mic" } });
    assert.equal(input.value, "mic");
  });

  test("forwards its ref to the input", () => {
    const ref = createRef<HTMLInputElement>();
    render(<SearchField ref={ref} value="" onChange={() => {}} aria-label="Find" />);
    // ok(a === b), not equal(a, b): a failing equal would try to print two jsdom nodes and hang.
    assert.ok(ref.current === screen.getByRole("textbox", { name: "Find" }), "ref should be the input");
  });
});
