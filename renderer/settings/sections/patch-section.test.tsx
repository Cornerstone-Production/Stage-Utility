// patch-section.test.tsx — a failed read on the Patch page says so.
//
// A failed `patch:get` used to put an EMPTY patch file in front of the
// operator: a blank Analog sheet that looked like a new install, and that Save
// would have written over the real patch. A failed stage-state read hid
// "This week" as though no plan were loaded. Neither said a word.
//
// Driven through the real component with the network stood in for. NOTHING BELOW PASSES
// A DOM NODE AS AN ASSERT OPERAND — node:assert inspects `actual` to build its
// failure message, and inspecting a live jsdom element does not finish in any
// useful time. Every query is coerced to a boolean or a string first.

import { strict as assert } from "node:assert";
import { after, afterEach, test, type TestContext } from "node:test";

import { fakeNetwork, reply, type FakeRequest } from "@main/services/fixtures/fake-network";
import { eventually, installRenderDom, settle, resetClientCaches } from "../../test-dom.js";
import { alerts } from "../../test-fixtures/fetch-log.js";
import { FakeEventSource } from "../../test-fixtures/fake-event-source.js";
import { DEFAULT_STAGE_STATE } from "../../main/test-render-ctx.js";

const teardown = installRenderDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { appProviders } = await import("../../test-fixtures/app-providers.js");
const { render, screen, fireEvent, act } = await appProviders();
const React = await import("react");
const { PatchSection } = await import("./patch-section.js");

after(teardown);
// The weekly panel reads the page's one stage state, which is cached for the
// whole page; without the reset, a case that failed that read hands the
// failure to the next.
afterEach(resetClientCaches);

const FILE: PatchFile = {
  sheets: [
    {
      id: "analog",
      name: "Stage left",
      kind: "analog",
      devices: [],
      endpoints: [],
      variants: [],
      assignments: { byServiceType: {}, byPlan: {} },
    },
  ],
  updatedAt: "2026-09-20T12:00:00.000Z",
};

const PLAN = { serviceTypeId: "st1", planId: "p1", planTitle: "Sunday" };

const STATE = { ...DEFAULT_STAGE_STATE, ...PLAN, pcoConfigured: true };

const dead = (): never => {
  throw new TypeError("fetch failed");
};

/** The page's reads, and a save only where the test says how it is answered: a save
 *  that no route answers fails the test. */
function serve(t: TestContext, { patch = () => FILE, save, state = () => STATE }: { patch?: (req: FakeRequest) => unknown; save?: (req: FakeRequest) => unknown; state?: () => unknown } = {}) {
  const net = fakeNetwork(
    {
      "GET /api/patch": patch,
      ...(save && { "POST /api/patch": save }),
      "GET /api/state": state,
      "GET /api/service-types": [{ id: "st1", name: "Weekend" }],
    },
    t,
  );
  return {
    net,
    /** The saves the page sent, as the server was given them. */
    get posts() {
      return net.sent("POST /api/patch").map((r) => r.body as { file: PatchFile; base?: string });
    },
  };
}

async function mount(): Promise<void> {
  render(React.createElement(PatchSection));
  await settle();
  await settle();
}

test("a failed patch read says so and offers no editable empty patch", async (t) => {
  const f = serve(t, { patch: dead });
  await mount();
  await eventually(() => assert.match(alerts(), /Couldn't load the patch/i));
  // The editor is absent entirely — not a blank sheet a Save would write back.
  assert.equal(screen.queryAllByRole("tab").length, 0, "must not draw the blank default sheet");
  await eventually(() => assert.ok(
    f.net.logs.some((l) => l.tag === "patch" && /the patch/i.test(l.message)),
    `expected a [patch] line naming the patch — got ${JSON.stringify(f.net.logs)}`,
  ));
});

test("a patch the server could not read (503) is the same failure, with no Save to offer", async (t) => {
  const f = serve(t, { patch: () => reply(503, { error: "patch.json could not be read (EACCES)" }) });
  await mount();
  await eventually(() => assert.match(alerts(), /Couldn't load the patch/i));
  assert.equal(screen.queryAllByRole("tab").length, 0, "must not draw the blank default sheet");
  assert.equal(screen.queryByRole("button", { name: /^save/i }), null);
  await eventually(() => assert.ok(f.net.logs.some((l) => l.tag === "patch" && /EACCES/.test(l.message)), JSON.stringify(f.net.logs)));
});

test("a failed stage-state read says the plan could not load, not that there is none", async (t) => {
  const f = serve(t, { state: dead });
  await mount();
  await eventually(() => assert.equal(!!screen.queryByRole("tab", { name: "Stage left" }), true, "the patch itself loaded"));
  await eventually(() => assert.match(alerts(), /Couldn't load the current plan/i));
  assert.ok(
    // Its own line. The Weekly assignment panel reads the same stage state and
    // logs "…the Plan tab enables", which a bare /plan/ would accept instead.
    f.net.logs.some((l) => l.tag === "patch" && /the current plan/i.test(l.message)),
    `expected a [patch] line naming the plan — got ${JSON.stringify(f.net.logs)}`,
  );
});

test("control: both reads load, This week is offered and nothing alerts", async (t) => {
  const f = serve(t);
  await mount();
  await eventually(() => assert.equal(!!screen.queryByRole("tab", { name: "Stage left" }), true));
  await eventually(() => assert.equal(!!screen.queryByRole("option", { name: /This week/ }), true, "a loaded plan offers This week"));
  assert.equal(alerts(), "");
  assert.deepEqual(f.net.logs, []);
});

// ---- saving -----------------------------------------------------------------

/** Serve `file`; a save is answered with `saveAs`. */
function stubEditable(t: TestContext, file: PatchFile, saveAs: { status: number; json: unknown }) {
  return serve(t, { patch: () => file, save: () => reply(saveAs.status, saveAs.json) });
}

async function mountEditable(): Promise<void> {
  render(React.createElement(PatchSection));
  await settle();
  await settle();
  await eventually(() => assert.equal(!!screen.queryByRole("tab", { name: "Stage left" }), true));
}

const press = async (el: HTMLElement) => {
  await act(async () => {
    fireEvent.click(el);
  });
  await settle();
};

test("a refused save toasts the server's reason, not a bare failure", async (t) => {
  const f = stubEditable(t, FILE, { status: 400, json: { error: "That sheet name is taken" } });
  await mountEditable();
  await press(screen.getByRole("button", { name: /New variant/ }));
  await press(screen.getByRole("button", { name: "Save" }));
  await eventually(() => assert.match(document.body.textContent ?? "", /Couldn't save the patch: .*That sheet name is taken/));
  assert.equal(f.posts.length, 1);
});

test("a patch saved while the stage plot points could not follow it says so, and is not shown as unsaved", async (t) => {
  let stored: PatchFile = FILE;
  const message = "The patch was saved, but the stage plot connection points could not be updated to follow it. Saving the patch again retries it.";
  serve(t, {
    patch: () => stored,
    save: (req) => {
      stored = (req.body as { file: PatchFile }).file;
      return reply(500, { error: message, code: "plot-links-not-updated" });
    },
  });
  await mountEditable();
  await press(screen.getByRole("button", { name: /New variant/ }));
  await press(screen.getByRole("button", { name: "Save" }));
  await eventually(() => assert.ok((document.body.textContent ?? "").includes(message)));
  assert.ok(!(document.body.textContent ?? "").includes("Couldn't save the patch: The patch was saved"), "a stored patch was reported as not saved");
  await eventually(() => assert.equal(screen.queryByRole("button", { name: "Save" }), null, "the saved patch is still shown as unsaved"));
});

test("a save answered after another window's newer save was announced leaves the newer one on screen", async (t) => {
  // patch:save announces the file on patch:updated before it answers, so another
  // window's save can be announced between this one's and its answer. The answer
  // is older than that announcement and must not paint over it.
  const ours = { ...FILE, updatedAt: "2026-09-20T12:01:00.000Z" };
  const theirs = { ...FILE, sheets: [{ ...FILE.sheets[0]!, name: "Their sheet" }], updatedAt: "2026-09-20T12:02:00.000Z" };
  let answer!: () => void;
  const held = new Promise<void>((r) => (answer = r));
  serve(t, {
    save: async () => {
      await held;
      return ours;
    },
  });
  try {
    await mountEditable();
    await press(screen.getByRole("button", { name: /New variant/ }));
    await press(screen.getByRole("button", { name: "Save" }));
    await act(async () => {
      FakeEventSource.last!.push("patch:updated", ours);
      FakeEventSource.last!.push("patch:updated", theirs);
    });
    await act(async () => answer());
    await settle();
    assert.equal(!!screen.queryByRole("tab", { name: "Their sheet" }), true, "the save's answer painted over the newer save announced before it");
    assert.equal(screen.queryByRole("button", { name: "Save" }), null, "the page shows the newer file as unsaved");
  } finally {
    answer();
  }
});

test("the page's first read, answered after a newer save was announced, leaves the newer one on screen", async (t) => {
  const theirs = { ...FILE, sheets: [{ ...FILE.sheets[0]!, name: "Their sheet" }], updatedAt: "2026-09-20T12:02:00.000Z" };
  let answer!: () => void;
  const held = new Promise<void>((r) => (answer = r));
  serve(t, {
    patch: async () => {
      await held;
      return FILE;
    },
  });
  try {
    render(React.createElement(PatchSection));
    await settle();
    await act(async () => FakeEventSource.last!.push("patch:updated", theirs));
    await act(async () => answer());
    await settle();
    assert.equal(!!screen.queryByRole("tab", { name: "Their sheet" }), true, "the first read painted over the newer save announced while it was out");
  } finally {
    answer();
  }
});

test("the re-read after a save whose plot points could not follow yields to a newer save announced while it was out", async (t) => {
  const ours = { ...FILE, updatedAt: "2026-09-20T12:01:00.000Z" };
  const theirs = { ...FILE, sheets: [{ ...FILE.sheets[0]!, name: "Their sheet" }], updatedAt: "2026-09-20T12:02:00.000Z" };
  let saved = false;
  let answer!: () => void;
  const held = new Promise<void>((r) => (answer = r));
  serve(t, {
    patch: async () => {
      if (!saved) return FILE;
      await held;
      return ours;
    },
    save: () => {
      saved = true;
      return reply(500, { error: "The patch was saved, but the stage plot points could not follow it.", code: "plot-links-not-updated" });
    },
  });
  try {
    await mountEditable();
    await press(screen.getByRole("button", { name: /New variant/ }));
    await press(screen.getByRole("button", { name: "Save" }));
    await act(async () => FakeEventSource.last!.push("patch:updated", theirs));
    await act(async () => answer());
    await settle();
    assert.equal(!!screen.queryByRole("tab", { name: "Their sheet" }), true, "the re-read painted over the newer save announced while it was out");
  } finally {
    answer();
  }
});

// ---- leaving with unsaved edits ---------------------------------------------
//
// The editor is its own route (/patch/edit), so a sidebar link unmounts it and its
// draft with it. Mounted here under a real router over a memory history, with a
// link to another route standing in for the sidebar. A closing tab is the browser's
// own beforeunload dialog, which jsdom does not draw; that was checked in Chrome.

const { RouterProvider, createMemoryHistory, createRootRoute, createRoute, createRouter, Link, Outlet } = await import("@tanstack/react-router");
const { within } = await import("@testing-library/react");

async function mountRouted() {
  const root = createRootRoute({
    component: () => React.createElement(React.Fragment, null, React.createElement(Link, { to: "/elsewhere" as never }, "go elsewhere"), React.createElement(Outlet)),
  });
  const edit = createRoute({ getParentRoute: () => root, path: "/patch/edit", component: PatchSection });
  const there = createRoute({ getParentRoute: () => root, path: "/elsewhere", component: () => React.createElement("span", null, "elsewhere") });
  const router = createRouter({ routeTree: root.addChildren([edit, there]), history: createMemoryHistory({ initialEntries: ["/patch/edit"] }) });
  render(React.createElement(RouterProvider, { router } as never));
  await settle();
  await settle();
  await eventually(() => assert.equal(!!screen.queryByRole("tab", { name: "Stage left" }), true));
  return router;
}

/** Click the link and let the guard decide; never awaits the navigation, which a question holds. */
const leave = async () => {
  await press(screen.getByRole("link", { name: "go elsewhere" }));
  await settle();
};

/** Answer an open question, so a held navigation does not outlive the test. */
async function answer(label: "Cancel" | "Leave") {
  const dialog = screen.queryByRole("alertdialog");
  if (!dialog) return;
  await press(within(dialog).getByRole("button", { name: label }));
  await settle();
}

test("leaving with unsaved edits asks, and Cancel keeps the draft", async (t) => {
  serve(t);
  try {
    const router = await mountRouted();
    await press(screen.getByRole("button", { name: /New variant/ }));
    await leave();
    const dialog = screen.queryByRole("alertdialog");
    assert.equal(dialog === null, false, "left the patch editor with unsaved edits without asking");
    assert.match(dialog?.textContent ?? "", /patch/i);
    await answer("Cancel");
    assert.equal(router.state.location.pathname, "/patch/edit");
    assert.equal(!!screen.queryByRole("button", { name: "Save" }), true, "Cancel must keep the unsaved draft");
  } finally {
    await answer("Cancel");
  }
});

test("Add sheet names the new sheet past one that is still there, not after the list's length", async (t) => {
  // What is left of "Sheet 1, 2, 3" once the second is deleted: counting the list
  // would call the next one "Sheet 3" again.
  const sheet = (id: string, name: string): PatchFile["sheets"][number] => ({ ...FILE.sheets[0], id, name });
  serve(t, { patch: () => ({ ...FILE, sheets: [sheet("a", "Sheet 1"), sheet("c", "Sheet 3")] }) });
  render(React.createElement(PatchSection));
  await settle();
  await settle();
  await eventually(() => assert.equal(!!screen.queryByRole("tab", { name: "Sheet 1" }), true));
  await press(screen.getByRole("button", { name: "Add sheet" }));
  const tabs = screen.getAllByRole("tab").map((tab) => tab.textContent);
  assert.deepEqual(tabs.filter((name) => name === "Sheet 3"), ["Sheet 3"], `tabs: ${JSON.stringify(tabs)}`);
  assert.equal(tabs.length, 3);
});

test("leaving with nothing unsaved, or after Save, does not ask", async (t) => {
  stubEditable(t, FILE, { status: 200, json: { ...FILE, updatedAt: "2026-09-21T12:00:00.000Z" } });
  try {
    const router = await mountRouted();
    await press(screen.getByRole("button", { name: /New variant/ }));
    await press(screen.getByRole("button", { name: "Save" }));
    await eventually(() => assert.equal(!!screen.queryByRole("button", { name: "Save" }), false, "the save never landed"));
    await leave();
    assert.equal(screen.queryByRole("alertdialog") === null, true, "asked although everything was saved");
    await eventually(() => assert.equal(router.state.location.pathname, "/elsewhere"));
  } finally {
    await answer("Cancel");
  }
});

test("New variant is named past one that is still there, not after the list's length", async (t) => {
  const variant = (id: string, name: string) => ({ id, name, overrides: {} });
  const file: PatchFile = { ...FILE, sheets: [{ ...FILE.sheets[0], variants: [variant("v1", "Variant 1"), variant("v3", "Variant 3")] }] };
  const f = stubEditable(t, file, { status: 200, json: file });
  await mountEditable();
  await press(screen.getByRole("button", { name: /New variant/ }));
  await press(screen.getByRole("button", { name: "Save" }));
  await eventually(() => assert.equal(f.posts.length, 1));
  const names = f.posts[0].file.sheets[0].variants.map((v) => v.name);
  assert.deepEqual(names, ["Variant 1", "Variant 3", "Variant 4"]);
});

// ---- a save from an older copy (409 stale) ------------------------------------

test("a save refused as stale keeps the edits on screen, asks, and Keep mine saves them from the stored stamp", async (t) => {
  const theirs = { ...FILE, sheets: [{ ...FILE.sheets[0]!, name: "Their sheet" }], updatedAt: "2026-09-20T12:05:00.000Z" };
  const f = serve(t, {
    save: (req) => {
      if (f.posts.length === 1) return reply(409, { error: "The patch was saved from another window since this page loaded it.", code: "stale", updatedAt: theirs.updatedAt });
      return { ...(req.body as { file: PatchFile }).file, updatedAt: "2026-09-20T12:06:00.000Z" };
    },
  });
  await mountEditable();
  await press(screen.getByRole("button", { name: /New variant/ }));
  // Another window saves while this one is dirty: the draft stays, still based on the file it was loaded from.
  await act(async () => FakeEventSource.last!.push("patch:updated", theirs));
  await press(screen.getByRole("button", { name: "Save" }));
  await eventually(() => assert.equal(f.posts.length, 1));
  assert.equal(f.posts[0]!.base, FILE.updatedAt, "the save did not say which patch it was based on");
  const dialog = await eventually(() => {
    const d = screen.queryByRole("alertdialog");
    assert.ok(d !== null, "a stale save did not ask");
    return d;
  });
  assert.match(dialog.textContent ?? "", /Someone else saved the patch/);
  // Behind the question, the operator's edit is still there, unsaved.
  assert.equal((screen.getByLabelText("Variant name") as HTMLInputElement).value, "Variant 1", "the stale refusal discarded the edit");
  await press(within(dialog).getByRole("button", { name: "Keep mine" }));
  assert.equal((screen.getByLabelText("Variant name") as HTMLInputElement).value, "Variant 1");
  assert.equal(!!screen.queryByRole("button", { name: "Save" }), true, "kept edits must still read as unsaved");
  await press(screen.getByRole("button", { name: "Save" }));
  await eventually(() => assert.equal(f.posts.length, 2));
  assert.equal(f.posts[1]!.base, theirs.updatedAt, "Keep mine must save over the stored file, not be refused again");
  assert.deepEqual(f.posts[1]!.file.sheets[0]!.variants.map((v) => v.name), ["Variant 1"]);
});

test("a save refused as stale, answered Reload theirs, shows theirs", async (t) => {
  const theirs = { ...FILE, sheets: [{ ...FILE.sheets[0]!, name: "Their sheet" }], updatedAt: "2026-09-20T12:05:00.000Z" };
  let posted = false;
  serve(t, {
    patch: () => (posted ? theirs : FILE),
    save: () => {
      posted = true;
      return reply(409, { error: "The patch was saved from another window since this page loaded it.", code: "stale", updatedAt: theirs.updatedAt });
    },
  });
  await mountEditable();
  await press(screen.getByRole("button", { name: /New variant/ }));
  await press(screen.getByRole("button", { name: "Save" }));
  const dialog = await eventually(() => {
    const d = screen.queryByRole("alertdialog");
    assert.ok(d !== null, "a stale save did not ask");
    return d;
  });
  await press(within(dialog).getByRole("button", { name: "Reload theirs" }));
  await eventually(() => assert.equal(!!screen.queryByRole("tab", { name: "Their sheet" }), true, "Reload did not load theirs"));
  assert.equal(screen.queryByRole("button", { name: "Save" }), null, "their file is shown as unsaved");
});

// ---- an edit made while a save is out -----------------------------------------

test("an edit made while a save is out stays on screen and unsaved, and the next save is not refused as stale", async (t) => {
  const ours = { updatedAt: "2026-09-20T12:01:00.000Z" };
  let answer!: () => void;
  const held = new Promise<void>((r) => (answer = r));
  const f = serve(t, {
    save: async (req) => {
      if (f.posts.length === 1) await held;
      return { ...(req.body as { file: PatchFile }).file, ...ours };
    },
  });
  try {
    await mountEditable();
    await press(screen.getByRole("button", { name: /New variant/ }));
    await press(screen.getByRole("button", { name: "Save" }));
    await eventually(() => assert.equal(f.posts.length, 1));
    // Typed while the save is out.
    await act(async () => {
      fireEvent.change(screen.getByLabelText("Variant name"), { target: { value: "Acoustic" } });
    });
    await act(async () => answer());
    await settle();
    assert.equal((screen.getByLabelText("Variant name") as HTMLInputElement).value, "Acoustic", "the save's answer overwrote an edit typed while it was out");
    assert.equal(!!screen.queryByRole("button", { name: "Save" }), true, "an edit made while the save was out reads as saved");
    await press(screen.getByRole("button", { name: "Save" }));
    await eventually(() => assert.equal(f.posts.length, 2));
    assert.equal(f.posts[1]!.base, ours.updatedAt, "the kept edit is based on the save it followed, or the next save is refused as stale");
    assert.deepEqual(f.posts[1]!.file.sheets[0]!.variants.map((v) => v.name), ["Acoustic"]);
  } finally {
    answer();
  }
});

// ---- empty endpoints ----------------------------------------------------------

test("a channel typed then cleared, and one already empty in the file, are not saved as empty records", async (t) => {
  const rack = { id: "rack", name: "Rack", kind: "rack", inputs: 2, outputs: 0 } as PatchDevice;
  const file: PatchFile = {
    ...FILE,
    sheets: [{ ...FILE.sheets[0]!, devices: [rack], endpoints: [
      { rackId: "rack", dir: "in", index: 2, label: "Kick" },
      { rackId: "rack", dir: "in", index: 9, label: "", path: [], phantom: false },
    ] }],
  };
  const f = stubEditable(t, file, { status: 200, json: file });
  await mountEditable();
  const source = () => screen.getAllByLabelText("Source")[0]!;
  await act(async () => {
    fireEvent.change(source(), { target: { value: "Snare" } });
  });
  await act(async () => {
    fireEvent.change(source(), { target: { value: "" } });
  });
  await act(async () => {
    fireEvent.click(screen.getAllByLabelText("48V")[1]!);
  });
  await press(screen.getByRole("button", { name: "Save" }));
  await eventually(() => assert.equal(f.posts.length, 1));
  const saved = f.posts[0]!.file.sheets[0]!.endpoints.map((e) => `${e.index}:${e.label ?? ""}:${e.phantom ?? false}`);
  assert.deepEqual(saved, ["2:Kick:true"], "an endpoint with every field empty was saved");
});
