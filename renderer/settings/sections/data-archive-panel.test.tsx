// "Replace mine" in the archive panel discards this machine's recorded copy of
// every service that differs, so it asks first and says what goes. Keep mine and
// Merge lose nothing and do not ask. The dialog is Radix, driven here through the
// real ConfirmHost; how it looks is verified in a browser, not in jsdom.

import { strict as assert } from "node:assert";
import { after, afterEach, beforeEach, test } from "node:test";

import { installRenderDom, settle, unmountAndTeardown } from "../../test-dom.js";
import { ok, stubFetchWithLog } from "../../test-fixtures/fetch-log.js";

const teardown = installRenderDom();

const { render, screen, cleanup, fireEvent } = await import("@testing-library/react");
const React = await import("react");
const { DataArchivePanel } = await import("./data-archive-panel.js");
const { TooltipProvider, ConfirmHost, Toaster } = await import("../../components/ui/index.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(() => cleanup());

const PLAN = {
  newServices: [],
  identicalServices: [],
  differingServices: [
    { serviceKey: "a", serviceDate: "2026-01-04", label: "Morning" },
    { serviceKey: "b", serviceDate: "2026-01-11", label: null },
  ],
  newBaptismSessions: 0,
};

let imports: string[] = [];
let splOnlyServices: string[] = [];
let fetchStub: ReturnType<typeof stubFetchWithLog>;

beforeEach(() => {
  imports = [];
  splOnlyServices = [];
  fetchStub = stubFetchWithLog((url, init) => {
    if (url === "/api/archive/inspect") return ok(PLAN);
    if (url === "/api/archive/import") {
      imports.push(new Headers(init?.headers).get("X-Archive-Mode") ?? "");
      return ok({ added: [], merged: [], replaced: PLAN.differingServices, gapsRepaired: [], gapRepairFailed: null, splOnlyServices });
    }
    return ok({});
  });
});
afterEach(() => fetchStub.restore());

async function pickFile() {
  render(
    React.createElement(
      TooltipProvider,
      null,
      React.createElement(DataArchivePanel),
      React.createElement(ConfirmHost),
      React.createElement(Toaster),
    ),
  );
  const file = new File(["x"], "archive.zip", { type: "application/zip" });
  // jsdom's File has no arrayBuffer().
  Object.defineProperty(file, "arrayBuffer", { value: async () => new ArrayBuffer(1) });
  fireEvent.change(document.querySelector('input[type="file"]') as HTMLInputElement, { target: { files: [file] } });
  await settle();
  await settle();
}

test("Replace mine asks first, names what is discarded, and imports only on yes", async () => {
  await pickFile();
  fireEvent.click(screen.getByRole("button", { name: "Replace mine" }));
  fireEvent.click(screen.getByRole("button", { name: "Replace 2" }));
  await settle();
  const text = document.body.textContent ?? "";
  assert.match(text, /discard/i, "no confirm said what is discarded");
  assert.match(text, /2026-01-04/, "the confirm did not name the services");
  assert.deepEqual(imports, [], "imported before anyone said yes");

  fireEvent.click(screen.getByRole("button", { name: "Replace" }));
  await settle();
  await settle();
  assert.deepEqual(imports, ["replace"]);
});

test("cancelling the Replace confirm imports nothing", async () => {
  await pickFile();
  fireEvent.click(screen.getByRole("button", { name: "Replace mine" }));
  fireEvent.click(screen.getByRole("button", { name: "Replace 2" }));
  await settle();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await settle();
  assert.deepEqual(imports, []);
});

test("Merge loses nothing and imports without asking", async () => {
  await pickFile();
  fireEvent.click(screen.getByRole("button", { name: "Merge" }));
  fireEvent.click(screen.getByRole("button", { name: "Merge 2" }));
  await settle();
  await settle();
  assert.deepEqual(imports, ["merge"]);
});

async function mergeAll() {
  await pickFile();
  fireEvent.click(screen.getByRole("button", { name: "Merge" }));
  fireEvent.click(screen.getByRole("button", { name: "Merge 2" }));
  await settle();
  await settle();
}

test("the done message says how many services only have sound-level readings", async () => {
  splOnlyServices = ["a", "b"];
  await mergeAll();
  assert.match(document.body.textContent ?? "", /2 services have only sound-level readings, so they won't appear in History\./);
});

test("one such service reads in the singular", async () => {
  splOnlyServices = ["a"];
  await mergeAll();
  assert.match(document.body.textContent ?? "", /1 service has only sound-level readings, so it won't appear in History\./);
});

test("the done message says nothing about History when no service is sound-level-only", async () => {
  await mergeAll();
  const text = document.body.textContent ?? "";
  assert.match(text, /Import done/);
  assert.doesNotMatch(text, /sound-level|History/);
});
