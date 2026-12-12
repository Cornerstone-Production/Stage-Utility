// DELETE /api/outputs/:id answers a refusal with its reason and status.
//
// The route called removeOutput with no catch, so "cannot remove the last
// output" and an unknown id escaped to remote-server.ts's outer handler, which
// answers a generic 500: a server error for an operator's mistake. It now
// answers the way PATCH on the same path does (answerScreenWriteFailure): 400
// with the reason, for the last screen and for one that is not there.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { outputRouteHarness } from "../fixtures/output-routes.js";

const { viewRoutes, callRoute, stageController } = await outputRouteHarness("stage-output-delete-refusal-");

/** The route's answer, or 500 when it threw: what the dispatcher makes of a throw. */
async function del(id: string): Promise<{ status: number; error: string }> {
  try {
    const r = await callRoute(viewRoutes, `/api/outputs/${id}`, { method: "DELETE" });
    return { status: r.status ?? 0, error: (r.json as { error?: string } | null)?.error ?? "" };
  } catch (err) {
    return { status: 500, error: `threw to the dispatcher: ${String(err)}` };
  }
}

describe("DELETE /api/outputs/:id — a refusal", () => {
  it("answers 400 with the reason for the last screen, and keeps it", async () => {
    const r = await del("wall");
    assert.equal(r.status, 400, `removing the last screen answered ${r.status} (${r.error})`);
    assert.match(r.error, /cannot remove the last output/);
    assert.deepEqual(stageController.getOutputs().map((o) => o.id), ["wall"]);
  });

  it("answers 400 with the reason for a screen that is not there, as PATCH does", async () => {
    const r = await del("nowhere");
    assert.equal(r.status, 400, `an unknown screen answered ${r.status} (${r.error})`);
    assert.match(r.error, /not found/);
  });
});
