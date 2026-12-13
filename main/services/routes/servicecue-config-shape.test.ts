// The landing page settings take only Planning Center service type ids, and a file saved
// before that rule still reads, and saves back, without what it should never have held.
//
// The file is written before any store loads, so the first read is the one a restart makes.

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, mock } from "node:test";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

const dir = tempDataDir("stage-servicecue-config-shape-", { home: true });
const file = join(dir, "servicecue-config.json");
writeFileSync(file, JSON.stringify({ serviceTypeIds: ["100", "[object Object]", "null", "200"], lanAddress: "192.0.2.10" }));

const { serviceCueRoutes } = await import("./servicecue-routes.js");
const { servicecuePublisher } = await import("../servicecue-publisher-instance.js");
const { callRoute } = await import("./route-harness.js");
servicecuePublisher.nudge = () => undefined;

const stored = () => JSON.parse(readFileSync(file, "utf8")) as unknown;
const post = (body: unknown) => callRoute(serviceCueRoutes, "/api/servicecue/config", { method: "POST", body });

describe("the ServiceCue landing page settings", () => {
  it("read a file saved before the rule as its service type ids alone, which save back", async () => {
    const got = await callRoute(serviceCueRoutes, "/api/servicecue/config");
    assert.equal(got.status, 200, got.body);
    assert.deepEqual(got.json, { serviceTypeIds: ["100", "200"] });
    const saved = await post(got.json);
    assert.equal(saved.status, 200, saved.body);
    assert.deepEqual(stored(), { serviceTypeIds: ["100", "200"] });
  });

  it("refuse an id that is not a Planning Center id with a 400, and store nothing", async () => {
    for (const ids of [[{ a: 1 }], [null], ["<img src=x>"], ["12a"], [""], ["1".repeat(21)], Array.from({ length: 201 }, (_, i) => String(i + 1))]) {
      const before = stored();
      const r = await post({ serviceTypeIds: ids });
      assert.equal(r.status, 400, JSON.stringify(ids).slice(0, 80));
      assert.deepEqual(stored(), before);
    }
  });

  it("store a repeated id once, and ignore a field the settings do not have", async () => {
    const warn = mock.method(console, "warn", () => undefined);
    const r = await post({ serviceTypeIds: ["300", "100", "300"], lanAddress: "192.0.2.10" });
    warn.mock.restore();
    assert.equal(r.status, 200, r.body);
    assert.deepEqual(stored(), { serviceTypeIds: ["300", "100"] });
    assert.deepEqual(warn.mock.calls.map((c) => String(c.arguments[0])), ["[servicecue] a landing page save ignored fields the settings do not have: lanAddress"]);
  });
});
