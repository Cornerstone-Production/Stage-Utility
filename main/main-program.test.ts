// main-program.test.ts — main/tsconfig.json checks main/ on its own.
//
// The root tsconfig.json also pulls in renderer/, and renderer/types.d.ts declares
// `View`, `Output`, `Slot` and about a hundred more types into the global scope. A
// server file that used one without importing it compiled, because the renderer sat
// in the same program; a program of main/ alone refuses it (`npm run type-check`
// runs both). That only holds while main/ stays alone, so this asks the TypeScript
// API, which is what tsc itself uses, what main/tsconfig.json's program holds.
//
// A test that drives renderer code against the server imports renderer/, and the
// import pulls renderer/ into the program, `declare global` and all. Those tests are
// named in the config's `exclude`, the root tsconfig.json checks them, and the list
// here is exact and sorted: a new one is a decision made here, not by an import that
// happened to compile.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import ts from "typescript";

const ROOT = path.resolve(import.meta.dirname, "..");
const CONFIG = path.join(ROOT, "main/tsconfig.json");

const EXCLUDED_BECAUSE_THEY_IMPORT_THE_RENDERER = [
  "services/history-window-mode-drop.test.ts",
  "services/integration-descriptor-fixture.test.ts",
  "services/list-enabled-rows.test.ts",
  "services/pco-live-length.test.ts",
  "services/routes/baptism-lane-route.test.ts",
];

function readConfig() {
  const config = ts.readConfigFile(CONFIG, ts.sys.readFile);
  assert.equal(config.error, undefined, "main/tsconfig.json did not parse");
  return config.config as { exclude: string[] };
}

test("main/tsconfig.json's program holds no file outside main/ except the Worker's own sources", () => {
  const parsed = ts.parseJsonConfigFileContent(readConfig(), ts.sys, path.dirname(CONFIG));
  const program = ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options });
  const outside = program
    .getSourceFiles()
    .map((f) => path.relative(ROOT, f.fileName).split(path.sep).join("/"))
    .filter((f) => !f.startsWith("main/") && !f.startsWith("node_modules/") && !f.startsWith("publish/servicecue/src/"))
    .sort();
  assert.deepEqual(outside, [], "main/ now imports something outside itself; the renderer's globals come with it");
});

test("the tests main/tsconfig.json leaves out are exactly the ones that import the renderer", () => {
  const excluded = readConfig().exclude.filter((e) => e !== "node_modules");
  assert.deepEqual(excluded, EXCLUDED_BECAUSE_THEY_IMPORT_THE_RENDERER);
  for (const rel of excluded) {
    const text = fs.readFileSync(path.join(ROOT, "main", rel), "utf8");
    assert.match(text, /["']((\.\.\/)+)renderer\//, `${rel} no longer imports renderer/: take it off the exclude list`);
  }
});
