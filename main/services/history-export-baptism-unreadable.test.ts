// baptism.json there and unreadable, for the .xlsx history export.
//
// The export read the three history stores strictly and the baptism store not at
// all: an unreadable baptism.json came back as "no sessions", so the workbook
// carried an empty Baptisms sheet as if no one had been baptized. A directory
// where the file should be is the unreadable case, without depending on file
// permissions. Its own file: the store is a singleton that keeps the failure.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import { tempDataDir } from "./fixtures/temp-data-dir.js";
import { captureConsole } from "./fixtures/capture-console.js";

const TMP = tempDataDir("stage-export-baptism-", { home: true });
await fs.mkdir(path.join(TMP, "baptism.json"));

const { buildHistoryWorkbook } = await import("./history-export.js");

describe("with baptism.json there and unreadable", () => {
  it("an export fails rather than shipping an empty Baptisms sheet", async (t) => {
    captureConsole(t, "error");
    await assert.rejects(buildHistoryWorkbook({ include: ["baptisms"] }), {
      name: "StoreReadError",
      code: "EISDIR",
      message: /^baptism\.json could not be read/,
    });
  });

  it("an export that did not ask for baptisms still fails, like the other stores", async (t) => {
    captureConsole(t, "error");
    await assert.rejects(buildHistoryWorkbook({ include: ["services"] }), { name: "StoreReadError", code: "EISDIR" });
  });
});
