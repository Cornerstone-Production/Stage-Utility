// A layout revision stored as text is a number from the first read after an upgrade.
//
// An older build could leave views.json holding `"layoutRev": "3"` (a hand edit,
// or a restore of a backup that held text). Restore and import fit or refuse such
// a value (view-layout-rev.test.ts), but nothing read on load did: the server
// served "3", an export carried "3", and the import that now refuses text refused
// that export whole. This boots the real controller over such a file and follows
// the view through every reader: state, a layout save, export, then import.
//
// An unset revision stays unset: it is what marks Home as never edited
// (home-view.ts), so a load that wrote 0 over it would hand Home back to the
// default cards.
//
// Every id and name is invented.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { before, describe, it } from "node:test";
import { recordConsole } from "./fixtures/console-record.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const said = recordConsole();

const TMP = tempDataDir("stage-view-layout-rev-load-", { home: true });

const { stageController } = await import("./stage-controller.js");
const { viewRoutes } = await import("./routes/view-routes.js");
const { callRoute } = await import("./routes/route-harness.js");

const ctl = stageController as unknown as { broadcast: () => void; startUpdateChecks: () => void };
ctl.broadcast = () => {};
ctl.startUpdateChecks = () => {};

const NOW = "2026-01-01T00:00:00.000Z";
const LAYOUT = { version: 1, canvas: { width: 1920, height: 1080, background: null }, objects: [] };
const view = (id: string, name: string, layoutRev?: unknown) => ({
  id, name, kind: "custom", surface: "display", createdAt: NOW, layout: LAYOUT,
  ...(layoutRev === undefined ? {} : { layoutRev }),
});

const lines: string[] = [];

describe("views.json from an older build holding a layout revision as text", () => {
  before(async () => {
    await fs.writeFile(
      path.join(TMP, "settings.json"),
      JSON.stringify({
        appName: "Stage Utility",
        layoutDefaultsCleaned: true,
        cardHairlineRaised: true,
        outputs: [{ id: "display-1", name: "Wall screen", viewId: "wall" }],
      }),
      "utf8",
    );
    await fs.writeFile(
      path.join(TMP, "views.json"),
      JSON.stringify([view("wall", "Wall", "3"), view("lobby", "Lobby", "abc"), view("hall", "Hallway")]),
      "utf8",
    );
    said.lines.length = 0;
    await stageController.init();
    lines.push(...said.text("log", "warn"));
  });

  const rev = (id: string) => stageController.getState().views.find((v) => v.id === id)?.layoutRev;

  it("is read as the number it spells, an unreadable one as 0, and an unset one stays unset", () => {
    assert.equal(rev("wall"), 3);
    assert.equal(rev("lobby"), 0);
    assert.equal(rev("hall"), undefined);
  });

  it("says once, at load, which revisions it read as a number", () => {
    const revLines = lines.filter((l) => l.includes("layoutRev"));
    assert.equal(revLines.length, 1, revLines.join("\n"));
    assert.match(revLines[0], /2 views/);
  });

  it("exports as a number, and that export imports", async () => {
    for (const id of ["wall", "lobby"]) {
      const out = await callRoute(viewRoutes, `/api/views/${id}/export`, { method: "GET" });
      assert.equal(out.status, 200, JSON.stringify(out.json));
      const bundle = out.json as { views: { layoutRev?: unknown }[] };
      assert.equal(typeof bundle.views[0].layoutRev, "number", id);
      const back = await callRoute(viewRoutes, "/api/views/import", { method: "POST", body: bundle });
      assert.equal(back.status, 200, `${id}: ${JSON.stringify(back.json)}`);
    }
  });

  it("an editor that opened the revision it read saves at it, and the next is one more", async () => {
    const r = await callRoute(viewRoutes, "/api/views/wall", { method: "PATCH", body: { layout: LAYOUT, layoutRev: 3 } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(rev("wall"), 4);
    const onDisk = JSON.parse(await fs.readFile(path.join(TMP, "views.json"), "utf8")) as { id: string; layoutRev?: unknown }[];
    assert.equal(onDisk.find((v) => v.id === "wall")?.layoutRev, 4);
    assert.equal(onDisk.find((v) => v.id === "lobby")?.layoutRev, 0, "the save writes back what the load read");
    assert.equal(onDisk.find((v) => v.id === "hall")?.layoutRev, undefined);
  });
});
