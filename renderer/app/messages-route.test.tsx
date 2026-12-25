// Settings -> Messages must not wait on the stage state. The page only borrows
// the screens from it, to say how many are in each group, and a stage state that
// fails to load once held the whole page on a spinner.

import { strict as assert } from "node:assert";
import { after, test } from "node:test";

import { fakeNetwork, reply } from "@main/services/fixtures/fake-network";
import { eventually, installRenderDom, settle } from "../test-dom.js";

const teardown = installRenderDom();

const { appProviders } = await import("../test-fixtures/app-providers.js");
const { render, screen } = await appProviders();
const { MessagesRoute } = await import("./settings-routes.js");

after(teardown);

const CONFIG = {
  version: 1,
  groups: [{ id: "g-11111111", name: "Green room" }],
  quickMessages: ["Walk now"],
  quickReplies: ["Copy"],
};

test("the page draws although the stage state failed to load, with no screen count rather than a 0", async (t) => {
  let stateRefusalRead = false;
  fakeNetwork(
    {
      "GET /api/messaging": () => CONFIG,
      // What the settings hook reads on mount; none of it is under test, so each is empty.
      "GET /api/integrations/wireless/channels": [],
      "GET /api/layout-templates": [],
      "GET /api/presets": [],
      "GET /api/update/status": {
        isGitRepo: false, branch: null, tracks: [], version: "0.0.0", currentSha: null, currentDate: null, behind: 0,
        latestSha: null, latestDate: null, changelog: [], lastCheckedAt: null, phase: "idle", step: null, restartPending: false, lastResult: null,
      },
      // The stage state fails: the page must not be waiting on it.
      "GET /api/state": () => {
        const refusal = reply(500, { error: "boom" });
        return {
          ...refusal,
          json: async () => ((stateRefusalRead = true), refusal.json()),
          text: async () => ((stateRefusalRead = true), refusal.text()),
        };
      },
    },
    t,
  );
  render(<MessagesRoute />);
  await settle();
  await eventually(() => assert.ok(screen.getByLabelText("Rename Green room"), "the groups editor never drew"));
  // "No count" is only worth reading once the stage state has been refused and
  // the page has had its chance to draw one.
  await eventually(() => assert.ok(stateRefusalRead, "the stage state was never read"));
  await settle();
  const row = document.querySelector('[data-group-row="g-11111111"]');
  assert.ok(row, "no group row");
  assert.doesNotMatch(row.textContent ?? "", /screen/, "a count was drawn before the screens were known");
});
