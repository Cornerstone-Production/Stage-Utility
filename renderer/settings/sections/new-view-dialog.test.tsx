// new-view-dialog.test.tsx — the New view dialog closes only once the view is made.
//
// The shared Dialog closed the moment Create was pressed, before the add was
// answered, and the form was cleared whatever the answer: a refused create threw
// away what the operator typed. A custom view is made in two writes (the view,
// then its starting layout), and a failed second write still handed the blank view
// to the caller to assign, though the operator asked for a template.
//
// The handlers are stubs; their own failures are toasted by them, not here.
// NOTHING BELOW PASSES A DOM NODE AS AN ASSERT OPERAND.

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import { installRenderDom, settle, unmountAndTeardown } from "../../test-dom.js";

const teardown = installRenderDom();

const { render, screen, cleanup, fireEvent, act } = await import("@testing-library/react");
const React = await import("react");
const { NewViewDialog } = await import("./new-view-dialog.js");
const { TooltipProvider } = await import("../../components/ui/index.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(() => cleanup());

interface Stubs {
  add: (name: string) => Promise<string | null>;
  layout?: () => Promise<unknown>;
}

async function open(stubs: Stubs, fixedSurface?: "console") {
  const made: string[] = [];
  const calls = { add: 0, layout: 0 };
  const handlers = {
    handleAddView: async (name: string) => {
      calls.add++;
      return stubs.add(name);
    },
    handleSetViewLayout: async () => {
      calls.layout++;
      return stubs.layout?.();
    },
  };
  render(
    React.createElement(
      TooltipProvider,
      null,
      React.createElement(NewViewDialog, {
        handlers: handlers as never,
        trigger: React.createElement("button", { type: "button" }, "New"),
        onCreated: (id: string) => void made.push(id),
        fixedSurface,
      }),
    ),
  );
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "New" }));
  });
  await settle();
  return { made, calls };
}

const nameField = () => screen.queryByPlaceholderText(/View name/) as HTMLInputElement | null;
const dialogOpen = () => screen.queryByRole("dialog") !== null;
const create = async () => {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
  });
  await settle();
  await settle();
};

test("a refused create keeps the dialog open with what was typed", async () => {
  const { made } = await open({ add: async () => null });
  await act(async () => {
    fireEvent.change(nameField()!, { target: { value: "Lyrics" } });
  });
  await create();
  assert.equal(dialogOpen(), true, "the dialog closed on a create that failed");
  assert.equal(nameField()?.value, "Lyrics", "a failed create threw away the typed name");
  assert.deepEqual(made, []);
});

test("a view whose starting layout failed to save is not assigned, and Create again retries only the layout", async () => {
  let fail = true;
  const { made, calls } = await open(
    {
      add: async () => "v9",
      layout: async () => {
        if (fail) throw new Error("disk full");
      },
    },
    "console",
  );
  const start = [...document.querySelectorAll<HTMLSelectElement>('[role="dialog"] select')].find((s) => [...s.options].some((o) => o.value === "dashboard"));
  assert.equal(start !== undefined, true, "no Start from select");
  await act(async () => {
    fireEvent.change(start!, { target: { value: "dashboard" } });
  });
  await create();
  assert.deepEqual(made, [], "the blank view was assigned though its layout was not saved");
  assert.equal(dialogOpen(), true, "the dialog closed on a layout save that failed");

  fail = false;
  await create();
  assert.deepEqual(calls, { add: 1, layout: 2 }, "Create again made a second view");
  assert.deepEqual(made, ["v9"]);
  assert.equal(dialogOpen(), false);
});

test("Create pressed twice while the first is out makes one view", async () => {
  let answer!: (id: string) => void;
  const { calls, made } = await open({ add: () => new Promise((r) => (answer = r)) });
  const button = screen.getByRole("button", { name: "Create" });
  await act(async () => {
    fireEvent.click(button);
  });
  await act(async () => {
    fireEvent.click(button);
  });
  await act(async () => answer("v1"));
  await settle();
  assert.equal(calls.add, 1, "a second press while the create was out made a second view");
  assert.deepEqual(made, ["v1"]);
  assert.equal(dialogOpen(), false, "a create that worked closes the dialog");
});

test("after a failed layout save, Create with a changed form makes the view it now describes", async () => {
  const { made, calls } = await open(
    {
      add: async (name) => (name === "First" ? "v1" : "v2"),
      layout: async () => {
        if (calls.layout === 1) throw new Error("disk full");
      },
    },
    "console",
  );
  const start = [...document.querySelectorAll<HTMLSelectElement>('[role="dialog"] select')].find((s) => [...s.options].some((o) => o.value === "dashboard"))!;
  await act(async () => {
    fireEvent.change(start, { target: { value: "dashboard" } });
    fireEvent.change(nameField()!, { target: { value: "First" } });
  });
  await create();
  assert.deepEqual(made, []);
  await act(async () => {
    fireEvent.change(nameField()!, { target: { value: "Second" } });
  });
  await create();
  assert.equal(calls.add, 2, "Create on a changed form put the new layout on the view made for the old one");
  assert.deepEqual(made, ["v2"]);
});
