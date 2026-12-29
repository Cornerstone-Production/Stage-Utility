// PATCH /api/outputs/:id lands whole or not at all.
//
// The route wrote each field as its own write, in order, so a field refused
// after an earlier one had landed answered 400 (or 409) with the earlier one
// already on the screen: a blackout plus a rotation of 45 blacked the stage
// screen out and told the operator nothing had changed. Every body here pairs a
// valid blackout with one field the server refuses, and the screen, in memory
// and in settings.json, must be exactly as it was.
//
// A field sent with the wrong kind (a blackout of "yes") was dropped rather than
// refused, so it answered 200 having changed nothing it was asked to.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { describe, it } from "node:test";

import { outputRouteHarness } from "../fixtures/output-routes.js";
import type { Output } from "../../types/views.js";

const { viewRoutes, callRoute, stageController } = await outputRouteHarness("stage-output-whole-");

const patch = (body: Record<string, unknown>) =>
  callRoute(viewRoutes, "/api/outputs/wall", { method: "PATCH", body });
const wall = () => stageController.getState().outputs.find((o) => o.id === "wall");

/** settings.json as it is on disk, or null before anything wrote it. */
async function settingsOnDisk(): Promise<string | null> {
  return fs.readFile(path.join(process.env.STAGE_UTILITY_DATA!, "settings.json"), "utf8").catch(() => null);
}

/** A second screen that holds the link `foyer`, so `wall` cannot take it. */
function addLobby(): void {
  const state = (stageController as unknown as { state: { outputs: Output[] } }).state;
  state.outputs = [...state.outputs, { id: "lobby", name: "Lobby", viewId: "v1", slug: "foyer" } as Output];
}

const REFUSED: [what: string, body: Record<string, unknown>, status: number, setup?: () => void][] = [
  ["a rotation of 45", { rotation: 45 }, 400],
  ["a text size of 999", { textSize: 999 }, 400],
  ["a video mode that does not exist", { videoMode: "4k-nope" }, 400],
  ["a video quality that does not exist", { videoQuality: "1080p" }, 400],
  ["a message group that does not exist", { groups: ["g-00000000"] }, 400],
  ["groups that are not a list", { groups: "stage" }, 400],
  ["a link another screen holds", { slug: "foyer" }, 400, addLobby],
  ["a view that does not exist", { viewId: "nowhere" }, 404],
  ["a view of the other kind than expected", { viewId: "v1", expectSurface: "console" }, 409],
  ["a blank name", { name: "   " }, 400],
  ["a lock that is not true or false", { locked: "yes" }, 400],
  ["a link that is not text", { slug: 7 }, 400],
  ["a view id that is not text", { viewId: 7 }, 400],
];

describe("PATCH /api/outputs/:id — a refused field leaves every field as it was", () => {
  for (const [what, extra, status, setup] of REFUSED) {
    it(`blackout with ${what}: ${status}, and nothing written`, async () => {
      setup?.();
      const before = structuredClone(wall());
      const onDisk = await settingsOnDisk();
      const r = await patch({ blackout: true, ...extra });
      assert.equal(r.status, status, JSON.stringify(r.json));
      assert.deepEqual(wall(), before, "a refused PATCH changed the screen in memory");
      assert.equal(wall()?.blackout, undefined, "the blackout landed before the refusal");
      assert.equal(await settingsOnDisk(), onDisk, "a refused PATCH wrote settings.json");
    });
  }

  it("a blackout that is not true or false is refused, not dropped", async () => {
    const r = await patch({ blackout: "yes", locked: true });
    assert.equal(r.status, 400);
    assert.match((r.json as { error: string }).error, /body\.blackout/);
    assert.equal(wall()?.locked, undefined, "the lock landed beside a refused blackout");
  });

  it("an empty body is refused, and so is one carrying only fields the route does not take", async () => {
    // typedFields leaves an absent field out rather than returning it as undefined,
    // so the spread of the flags adds no key and the "nothing to change" check sees none.
    for (const body of [{}, { colour: "red" }]) {
      const before = structuredClone(wall());
      const r = await patch(body);
      assert.equal(r.status, 400, JSON.stringify(r.json));
      assert.deepEqual(wall(), before);
    }
  });

  it("a body whose every field is valid lands every field, in one write", async () => {
    const r = await patch({ blackout: true, rotation: 90, textSize: 150, name: "Back wall" });
    assert.equal(r.status, 200);
    const w = wall();
    assert.equal(w?.blackout, true);
    assert.equal(w?.rotation, 90);
    assert.equal(w?.textSize, 150);
    assert.equal(w?.name, "Back wall");
    const stored = JSON.parse((await settingsOnDisk())!) as { outputs: Output[] };
    assert.deepEqual(stored.outputs.find((o) => o.id === "wall"), w, "settings.json does not hold what memory does");
  });
});
