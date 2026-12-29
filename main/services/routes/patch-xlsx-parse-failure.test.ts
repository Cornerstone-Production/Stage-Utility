// A .xlsx the patch importer cannot read is the caller's 400, and leaves a line on /log:
// a library fault and a bad file otherwise read the same, with nothing to go on.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { recordConsole } from "../fixtures/console-record.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("stage-patch-xlsx-failure-", { home: true });

const { serviceCueRoutes } = await import("./servicecue-routes.js");
const { callRoute } = await import("./route-harness.js");

describe("POST /api/patch/parse-xlsx with a file that is not a spreadsheet", () => {
  it("answers 400 and says why on a [patch] line", async (t) => {
    const heard = recordConsole(t);
    const r = await callRoute(serviceCueRoutes, "/api/patch/parse-xlsx", { method: "POST", body: { xlsx: Buffer.from("not an xlsx").toString("base64") } });
    assert.equal(r.status, 400, r.body);
    const lines = heard.text("warn");
    assert.equal(lines.filter((l) => l.startsWith("[patch] .xlsx import failed: ")).length, 1, JSON.stringify(lines));
  });
});

describe("POST /api/patch/parse-xlsx with a file over the import's limits", () => {
  it("answers 400 with the reason and says so on a [patch] line", async (t) => {
    const heard = recordConsole(t);
    const big = Buffer.alloc(5 * 1024 * 1024 + 1, 1).toString("base64");
    const r = await callRoute(serviceCueRoutes, "/api/patch/parse-xlsx", { method: "POST", body: { xlsx: big } });
    assert.equal(r.status, 400, r.body);
    assert.match(r.body, /over the 5 MB the import reads/);
    const lines = heard.text("warn");
    assert.equal(lines.filter((l) => l.startsWith("[patch] .xlsx import refused: ")).length, 1, JSON.stringify(lines));
  });
});
