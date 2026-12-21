// patch-section.test.tsx — a failed read on the Patch page says so.
//
// A failed `patch:get` used to put an EMPTY patch file in front of the
// operator: a blank Analog sheet that looked like a new install, and that Save
// would have written over the real patch. A failed stage-state read hid
// "This week" as though no plan were loaded. Neither said a word.
//
// Driven through the real component with a stubbed fetch. NOTHING BELOW PASSES
// A DOM NODE AS AN ASSERT OPERAND — node:assert inspects `actual` to build its
// failure message, and inspecting a live jsdom element does not finish in any
// useful time. Every query is coerced to a boolean or a string first.

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import { eventually, installRenderDom, settle, unmountAndTeardown, resetClientCaches } from "../../test-dom.js";
import { alerts, ok, reply, stubFetchWithLog } from "../../test-fixtures/fetch-log.js";
import { FakeEventSource } from "../../test-fixtures/fake-event-source.js";

const teardown = installRenderDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { render, screen, cleanup, fireEvent, act } = await import("@testing-library/react");
const React = await import("react");
const { PatchSection } = await import("./patch-section.js");
const { ConfirmHost, Toaster, TooltipProvider } = await import("../../components/ui/index.js");

after(() => unmountAndTeardown(cleanup, teardown));
// The weekly panel reads the page's one stage state, which is cached for the
// whole page; without the resets, a case that failed that read hands the
// failure to the next.
afterEach(async () => {
  cleanup();
  await resetClientCaches();
});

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

/** Answer the page's reads, throwing on the one named. */
function stubFetch(failing: "patch" | "state" | null) {
  return stubFetchWithLog((url) => {
    if (url.endsWith("/api/patch")) {
      if (failing === "patch") throw new TypeError("fetch failed");
      return ok(FILE);
    }
    if (url.includes("/api/state")) {
      if (failing === "state") throw new TypeError("fetch failed");
      return ok({ ...PLAN, allowedServiceTypeIds: [], pcoConfigured: true });
    }
    if (url.includes("/api/service-types")) return ok([{ id: "st1", name: "Weekend" }]);
    return ok({});
  });
}

async function mount(): Promise<void> {
  render(React.createElement(PatchSection));
  await settle();
  await settle();
}

test("a failed patch read says so and offers no editable empty patch", async () => {
  const f = stubFetch("patch");
  try {
    await mount();
    await eventually(() => assert.match(alerts(), /Couldn't load the patch/i));
    // The editor is absent entirely — not a blank sheet a Save would write back.
    assert.equal(screen.queryAllByRole("tab").length, 0, "must not draw the blank default sheet");
    await eventually(() => assert.ok(
      f.logs.some((l) => l.tag === "patch" && /the patch/i.test(l.message)),
      `expected a [patch] line naming the patch — got ${JSON.stringify(f.logs)}`,
    ));
  } finally {
    f.restore();
  }
});

test("a failed stage-state read says the plan could not load, not that there is none", async () => {
  const f = stubFetch("state");
  try {
    await mount();
    await eventually(() => assert.equal(!!screen.queryByRole("tab", { name: "Stage left" }), true, "the patch itself loaded"));
    await eventually(() => assert.match(alerts(), /Couldn't load the current plan/i));
    assert.ok(
      // Its own line. The Weekly assignment panel reads the same stage state and
      // logs "…the Plan tab enables", which a bare /plan/ would accept instead.
      f.logs.some((l) => l.tag === "patch" && /the current plan/i.test(l.message)),
      `expected a [patch] line naming the plan — got ${JSON.stringify(f.logs)}`,
    );
  } finally {
    f.restore();
  }
});

test("control: both reads load, This week is offered and nothing alerts", async () => {
  const f = stubFetch(null);
  try {
    await mount();
    await eventually(() => assert.equal(!!screen.queryByRole("tab", { name: "Stage left" }), true));
    await eventually(() => assert.equal(!!screen.queryByRole("option", { name: /This week/ }), true, "a loaded plan offers This week"));
    assert.equal(alerts(), "");
    assert.deepEqual(f.logs, []);
  } finally {
    f.restore();
  }
});

// ---- saving -----------------------------------------------------------------

/** Serve `file`; a POST to /api/patch is recorded and answered with `saveAs`. */
function stubEditable(file: PatchFile, saveAs: { status: number; json: unknown }) {
  const posts: { file: PatchFile }[] = [];
  const f = stubFetchWithLog((url, init) => {
    if (url.endsWith("/api/patch")) {
      if (init?.method === "POST") {
        posts.push(JSON.parse(String(init.body)) as { file: PatchFile });
        return reply(saveAs.status, saveAs.json);
      }
      return ok(file);
    }
    if (url.includes("/api/state")) return ok({ ...PLAN, allowedServiceTypeIds: [], pcoConfigured: true });
    if (url.includes("/api/service-types")) return ok([{ id: "st1", name: "Weekend" }]);
    return ok({});
  });
  return { ...f, posts };
}

async function mountEditable(): Promise<void> {
  render(
    React.createElement(
      TooltipProvider,
      null,
      React.createElement(PatchSection),
      React.createElement(ConfirmHost),
      React.createElement(Toaster),
    ),
  );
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

test("a refused save toasts the server's reason, not a bare failure", async () => {
  const f = stubEditable(FILE, { status: 400, json: { error: "That sheet name is taken" } });
  try {
    await mountEditable();
    await press(screen.getByRole("button", { name: /New variant/ }));
    await press(screen.getByRole("button", { name: "Save" }));
    await eventually(() => assert.match(document.body.textContent ?? "", /Couldn't save the patch: .*That sheet name is taken/));
    assert.equal(f.posts.length, 1);
  } finally {
    f.restore();
  }
});

test("a patch saved while the stage plot points could not follow it says so, and is not shown as unsaved", async () => {
  let stored: PatchFile = FILE;
  const message = "The patch was saved, but the stage plot connection points could not be updated to follow it. Saving the patch again retries it.";
  const f = stubFetchWithLog((url, init) => {
    if (url.endsWith("/api/patch")) {
      if (init?.method === "POST") {
        stored = (JSON.parse(String(init.body)) as { file: PatchFile }).file;
        return reply(500, { error: message, code: "plot-links-not-updated" });
      }
      return ok(stored);
    }
    if (url.includes("/api/state")) return ok({ ...PLAN, allowedServiceTypeIds: [], pcoConfigured: true });
    if (url.includes("/api/service-types")) return ok([{ id: "st1", name: "Weekend" }]);
    return ok({});
  });
  try {
    await mountEditable();
    await press(screen.getByRole("button", { name: /New variant/ }));
    await press(screen.getByRole("button", { name: "Save" }));
    await eventually(() => assert.ok((document.body.textContent ?? "").includes(message)));
    assert.ok(!(document.body.textContent ?? "").includes("Couldn't save the patch: The patch was saved"), "a stored patch was reported as not saved");
    await eventually(() => assert.equal(screen.queryByRole("button", { name: "Save" }), null, "the saved patch is still shown as unsaved"));
  } finally {
    f.restore();
  }
});

test("a save answered after another window's newer save was announced leaves the newer one on screen", async () => {
  // patch:save announces the file on patch:updated before it answers, so another
  // window's save can be announced between this one's and its answer. The answer
  // is older than that announcement and must not paint over it.
  const ours = { ...FILE, updatedAt: "2026-09-20T12:01:00.000Z" };
  const theirs = { ...FILE, sheets: [{ ...FILE.sheets[0]!, name: "Their sheet" }], updatedAt: "2026-09-20T12:02:00.000Z" };
  let answer!: () => void;
  const held = new Promise<void>((r) => (answer = r));
  const f = stubFetchWithLog(async (url, init) => {
    if (url.endsWith("/api/patch")) {
      if (init?.method !== "POST") return ok(FILE);
      await held;
      return ok(ours);
    }
    if (url.includes("/api/state")) return ok({ ...PLAN, allowedServiceTypeIds: [], pcoConfigured: true });
    if (url.includes("/api/service-types")) return ok([{ id: "st1", name: "Weekend" }]);
    return ok({});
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
    f.restore();
  }
});

test("the page's first read, answered after a newer save was announced, leaves the newer one on screen", async () => {
  const theirs = { ...FILE, sheets: [{ ...FILE.sheets[0]!, name: "Their sheet" }], updatedAt: "2026-09-20T12:02:00.000Z" };
  let answer!: () => void;
  const held = new Promise<void>((r) => (answer = r));
  const f = stubFetchWithLog(async (url) => {
    if (url.endsWith("/api/patch")) {
      await held;
      return ok(FILE);
    }
    if (url.includes("/api/state")) return ok({ ...PLAN, allowedServiceTypeIds: [], pcoConfigured: true });
    if (url.includes("/api/service-types")) return ok([{ id: "st1", name: "Weekend" }]);
    return ok({});
  });
  try {
    render(React.createElement(TooltipProvider, null, React.createElement(PatchSection)));
    await settle();
    await act(async () => FakeEventSource.last!.push("patch:updated", theirs));
    await act(async () => answer());
    await settle();
    assert.equal(!!screen.queryByRole("tab", { name: "Their sheet" }), true, "the first read painted over the newer save announced while it was out");
  } finally {
    answer();
    f.restore();
  }
});

test("the re-read after a save whose plot points could not follow yields to a newer save announced while it was out", async () => {
  const ours = { ...FILE, updatedAt: "2026-09-20T12:01:00.000Z" };
  const theirs = { ...FILE, sheets: [{ ...FILE.sheets[0]!, name: "Their sheet" }], updatedAt: "2026-09-20T12:02:00.000Z" };
  let saved = false;
  let answer!: () => void;
  const held = new Promise<void>((r) => (answer = r));
  const f = stubFetchWithLog(async (url, init) => {
    if (url.endsWith("/api/patch")) {
      if (init?.method === "POST") {
        saved = true;
        return reply(500, { error: "The patch was saved, but the stage plot points could not follow it.", code: "plot-links-not-updated" });
      }
      if (!saved) return ok(FILE);
      await held;
      return ok(ours);
    }
    if (url.includes("/api/state")) return ok({ ...PLAN, allowedServiceTypeIds: [], pcoConfigured: true });
    if (url.includes("/api/service-types")) return ok([{ id: "st1", name: "Weekend" }]);
    return ok({});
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
    f.restore();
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
    component: () =>
      React.createElement(
        TooltipProvider,
        null,
        React.createElement(Link, { to: "/elsewhere" as never }, "go elsewhere"),
        React.createElement(Outlet),
        React.createElement(ConfirmHost),
        React.createElement(Toaster),
      ),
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

test("leaving with unsaved edits asks, and Cancel keeps the draft", async () => {
  const f = stubEditable(FILE, { status: 200, json: FILE });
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
    f.restore();
  }
});

test("Add sheet names the new sheet past one that is still there, not after the list's length", async () => {
  // What is left of "Sheet 1, 2, 3" once the second is deleted: counting the list
  // would call the next one "Sheet 3" again.
  const sheet = (id: string, name: string): PatchFile["sheets"][number] => ({ ...FILE.sheets[0], id, name });
  const f = stubEditable({ ...FILE, sheets: [sheet("a", "Sheet 1"), sheet("c", "Sheet 3")] }, { status: 200, json: { ok: true } });
  try {
    render(
      React.createElement(TooltipProvider, null, React.createElement(PatchSection), React.createElement(ConfirmHost), React.createElement(Toaster)),
    );
    await settle();
    await settle();
    await eventually(() => assert.equal(!!screen.queryByRole("tab", { name: "Sheet 1" }), true));
    await press(screen.getByRole("button", { name: "Add sheet" }));
    const tabs = screen.getAllByRole("tab").map((t) => t.textContent);
    assert.deepEqual(tabs.filter((t) => t === "Sheet 3"), ["Sheet 3"], `tabs: ${JSON.stringify(tabs)}`);
    assert.equal(tabs.length, 3);
  } finally {
    f.restore();
  }
});

test("leaving with nothing unsaved, or after Save, does not ask", async () => {
  const f = stubEditable(FILE, { status: 200, json: { ...FILE, updatedAt: "2026-09-21T12:00:00.000Z" } });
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
    f.restore();
  }
});

test("New variant is named past one that is still there, not after the list's length", async () => {
  const variant = (id: string, name: string) => ({ id, name, overrides: {} });
  const file: PatchFile = { ...FILE, sheets: [{ ...FILE.sheets[0], variants: [variant("v1", "Variant 1"), variant("v3", "Variant 3")] }] };
  const f = stubEditable(file, { status: 200, json: file });
  try {
    await mountEditable();
    await press(screen.getByRole("button", { name: /New variant/ }));
    await press(screen.getByRole("button", { name: "Save" }));
    await eventually(() => assert.equal(f.posts.length, 1));
    const names = f.posts[0].file.sheets[0].variants.map((v) => v.name);
    assert.deepEqual(names, ["Variant 1", "Variant 3", "Variant 4"]);
  } finally {
    f.restore();
  }
});

// ---- a save from an older copy (409 stale) ------------------------------------

test("a save refused as stale keeps the edits on screen, asks, and Keep mine saves them from the stored stamp", async () => {
  const theirs = { ...FILE, sheets: [{ ...FILE.sheets[0]!, name: "Their sheet" }], updatedAt: "2026-09-20T12:05:00.000Z" };
  const posts: { file: PatchFile; base?: string }[] = [];
  const f = stubFetchWithLog((url, init) => {
    if (url.endsWith("/api/patch")) {
      if (init?.method !== "POST") return ok(FILE);
      posts.push(JSON.parse(String(init.body)) as { file: PatchFile; base?: string });
      if (posts.length === 1) return reply(409, { error: "The patch was saved from another window since this page loaded it.", code: "stale", updatedAt: theirs.updatedAt });
      return ok({ ...posts[1]!.file, updatedAt: "2026-09-20T12:06:00.000Z" });
    }
    if (url.includes("/api/state")) return ok({ ...PLAN, allowedServiceTypeIds: [], pcoConfigured: true });
    if (url.includes("/api/service-types")) return ok([{ id: "st1", name: "Weekend" }]);
    return ok({});
  });
  try {
    await mountEditable();
    await press(screen.getByRole("button", { name: /New variant/ }));
    // Another window saves while this one is dirty: the draft stays, still based on the file it was loaded from.
    await act(async () => FakeEventSource.last!.push("patch:updated", theirs));
    await press(screen.getByRole("button", { name: "Save" }));
    await eventually(() => assert.equal(posts.length, 1));
    assert.equal(posts[0]!.base, FILE.updatedAt, "the save did not say which patch it was based on");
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
    await eventually(() => assert.equal(posts.length, 2));
    assert.equal(posts[1]!.base, theirs.updatedAt, "Keep mine must save over the stored file, not be refused again");
    assert.deepEqual(posts[1]!.file.sheets[0]!.variants.map((v) => v.name), ["Variant 1"]);
  } finally {
    f.restore();
  }
});

test("a save refused as stale, answered Reload theirs, shows theirs", async () => {
  const theirs = { ...FILE, sheets: [{ ...FILE.sheets[0]!, name: "Their sheet" }], updatedAt: "2026-09-20T12:05:00.000Z" };
  let posted = false;
  const f = stubFetchWithLog((url, init) => {
    if (url.endsWith("/api/patch")) {
      if (init?.method === "POST") {
        posted = true;
        return reply(409, { error: "The patch was saved from another window since this page loaded it.", code: "stale", updatedAt: theirs.updatedAt });
      }
      return ok(posted ? theirs : FILE);
    }
    if (url.includes("/api/state")) return ok({ ...PLAN, allowedServiceTypeIds: [], pcoConfigured: true });
    if (url.includes("/api/service-types")) return ok([{ id: "st1", name: "Weekend" }]);
    return ok({});
  });
  try {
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
  } finally {
    f.restore();
  }
});

// ---- an edit made while a save is out -----------------------------------------

test("an edit made while a save is out stays on screen and unsaved, and the next save is not refused as stale", async () => {
  const ours = { updatedAt: "2026-09-20T12:01:00.000Z" };
  const posts: { file: PatchFile; base?: string }[] = [];
  let answer!: () => void;
  const held = new Promise<void>((r) => (answer = r));
  const f = stubFetchWithLog(async (url, init) => {
    if (url.endsWith("/api/patch")) {
      if (init?.method !== "POST") return ok(FILE);
      const body = JSON.parse(String(init.body)) as { file: PatchFile; base?: string };
      posts.push(body);
      if (posts.length === 1) await held;
      return ok({ ...body.file, ...ours });
    }
    if (url.includes("/api/state")) return ok({ ...PLAN, allowedServiceTypeIds: [], pcoConfigured: true });
    if (url.includes("/api/service-types")) return ok([{ id: "st1", name: "Weekend" }]);
    return ok({});
  });
  try {
    await mountEditable();
    await press(screen.getByRole("button", { name: /New variant/ }));
    await press(screen.getByRole("button", { name: "Save" }));
    await eventually(() => assert.equal(posts.length, 1));
    // Typed while the save is out.
    await act(async () => {
      fireEvent.change(screen.getByLabelText("Variant name"), { target: { value: "Acoustic" } });
    });
    await act(async () => answer());
    await settle();
    assert.equal((screen.getByLabelText("Variant name") as HTMLInputElement).value, "Acoustic", "the save's answer overwrote an edit typed while it was out");
    assert.equal(!!screen.queryByRole("button", { name: "Save" }), true, "an edit made while the save was out reads as saved");
    await press(screen.getByRole("button", { name: "Save" }));
    await eventually(() => assert.equal(posts.length, 2));
    assert.equal(posts[1]!.base, ours.updatedAt, "the kept edit is based on the save it followed, or the next save is refused as stale");
    assert.deepEqual(posts[1]!.file.sheets[0]!.variants.map((v) => v.name), ["Acoustic"]);
  } finally {
    answer();
    f.restore();
  }
});

// ---- empty endpoints ----------------------------------------------------------

test("a channel typed then cleared, and one already empty in the file, are not saved as empty records", async () => {
  const rack = { id: "rack", name: "Rack", kind: "rack", inputs: 2, outputs: 0 } as PatchDevice;
  const file: PatchFile = {
    ...FILE,
    sheets: [{ ...FILE.sheets[0]!, devices: [rack], endpoints: [
      { rackId: "rack", dir: "in", index: 2, label: "Kick" },
      { rackId: "rack", dir: "in", index: 9, label: "", path: [], phantom: false },
    ] }],
  };
  const f = stubEditable(file, { status: 200, json: file });
  try {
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
  } finally {
    f.restore();
  }
});

// ---- import follows the "Editing" select ---------------------------------------

test("an import made while a variant is being edited lands in that variant, not the sheet's base patch", async () => {
  const rack = { id: "rack", name: "Rack", kind: "rack", inputs: 4, outputs: 0 } as PatchDevice;
  const base: PatchEndpoint = { rackId: "rack", dir: "in", index: 1, label: "Kick" };
  const file: PatchFile = { ...FILE, sheets: [{ ...FILE.sheets[0]!, devices: [rack], endpoints: [base] }] };
  const f = stubEditable(file, { status: 200, json: file });
  try {
    await mountEditable();
    await press(screen.getByRole("button", { name: /New variant/ }));
    await press(screen.getByRole("button", { name: /^Import/ }));
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    await act(async () => {
      fireEvent.change(input, { target: { files: [new File(["Ch,Source\n1,Bass\n2,Snare\n"], "patch.csv", { type: "text/csv" })] } });
    });
    await settle();
    await eventually(() => assert.match(document.body.textContent ?? "", /Inputs · into Variant 1/));
    await press(screen.getByRole("button", { name: "Apply import" }));
    await press(screen.getByRole("button", { name: "Save" }));
    await eventually(() => assert.equal(f.posts.length, 1));
    const sheet = f.posts[0]!.file.sheets[0]!;
    assert.deepEqual(sheet.endpoints, [base], "the import rewrote the sheet's base patch while a variant was being edited");
    const overrides = JSON.stringify(sheet.variants[0]!.overrides);
    assert.match(overrides, /Bass/);
    assert.match(overrides, /Snare/);
  } finally {
    f.restore();
  }
});

test("an import made on the default patch lands in the sheet's base patch and says so", async () => {
  const rack = { id: "rack", name: "Rack", kind: "rack", inputs: 4, outputs: 0 } as PatchDevice;
  const file: PatchFile = { ...FILE, sheets: [{ ...FILE.sheets[0]!, devices: [rack] }] };
  const f = stubEditable(file, { status: 200, json: file });
  try {
    await mountEditable();
    await press(screen.getByRole("button", { name: /^Import/ }));
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    await act(async () => {
      fireEvent.change(input, { target: { files: [new File(["Ch,Source\n1,Bass\n"], "patch.csv", { type: "text/csv" })] } });
    });
    await settle();
    await eventually(() => assert.match(document.body.textContent ?? "", /Inputs · into Default patch/));
    await press(screen.getByRole("button", { name: "Apply import" }));
    await press(screen.getByRole("button", { name: "Save" }));
    await eventually(() => assert.equal(f.posts.length, 1));
    assert.deepEqual(f.posts[0]!.file.sheets[0]!.endpoints.map((e) => e.label), ["Bass"]);
  } finally {
    f.restore();
  }
});
