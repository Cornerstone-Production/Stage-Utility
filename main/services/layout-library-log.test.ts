// The saved-layout and saved-group libraries log under [layout-library], the tag
// their restore lines already carry, not [stage-controller]: these left the
// controller (layout-library.ts says why), and a reader of /log filtering for the
// library found half of what it did under another area's name.

import assert from "node:assert/strict";
import { test } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-layout-library-log-", { home: true });
const { saveLayoutTemplate, updateLayoutTemplate, deleteLayoutTemplate, saveLayoutGroup, deleteLayoutGroup } = await import("./layout-library.js");
const { captureConsole } = await import("./fixtures/capture-console.js");

const layout = { objects: [], canvas: { width: 1920, height: 1080 } } as never;
const object = { id: "o1", type: "container", config: {}, children: [] } as never;

test("every library change is said on [layout-library]", async (t) => {
  const lines = captureConsole(t, "log");
  const [tpl] = await saveLayoutTemplate("Sunday", layout);
  await updateLayoutTemplate(tpl.id, { name: "Sunday 2" });
  await deleteLayoutTemplate(tpl.id);
  const [group] = await saveLayoutGroup("Lower third", object);
  await deleteLayoutGroup(group.id);

  assert.deepEqual(lines.map((l) => l.split(" ").slice(0, 2).join(" ")).sort(), [
    "[layout-library] deleteLayoutGroup",
    "[layout-library] deleteLayoutTemplate",
    "[layout-library] saveLayoutGroup",
    "[layout-library] saveLayoutTemplate",
    "[layout-library] updateLayoutTemplate",
  ]);
});
