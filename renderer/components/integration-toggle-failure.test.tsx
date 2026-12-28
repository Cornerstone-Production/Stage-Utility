// A failed enable or disable names the integration and the server's own
// message — never String(err)'s "Error: " prefix, and never words two
// failing cards would share. Drives the real card grid against a fake
// server that fails the one POST, and reads the rendered toast text: the
// bug was in what the operator's screen shows, not in a helper.
//
// actIdle() comes before integrationCard(), as in integration-dialog.test.tsx:
// the card is looked for only once the initial integrations:list query has
// settled. Looked for first, every update from that query landed outside
// act() and warned.

import { strict as assert } from "node:assert";
import { after, describe, test } from "node:test";

import { fakeNetwork, reply } from "@main/services/fixtures/fake-network";
import { DEFAULT_STAGE_STATE } from "../main/test-render-ctx.js";
import { eventually, installDom } from "../test-dom.js";
import { appProviders } from "../test-fixtures/app-providers.js";

const teardown = installDom();

const { render, fireEvent, screen, act } = await appProviders();
const { installQuietEventSource, integrationsServer, integrationCard, actIdle } = await import(
  "../test-fixtures/integrations-harness.js"
);
const { IntegrationsPanel } = await import("./integrations-panel.js");

installQuietEventSource();

after(() => teardown());

describe("a failed toggle's toast", () => {
  test("names the integration, and never carries String(err)'s \"Error: \" prefix", async (t) => {
    const server = integrationsServer();
    let failed = false;
    fakeNetwork(
      {
        ...server.routes,
        "GET /api/state": DEFAULT_STAGE_STATE,
        // The first enable of the video feeds fails, with the text apiFetch reads from `{ error }`.
        "POST /api/integrations/video/enabled": (req) => {
          if (failed) return server.routes["POST /api/integrations/:id/enabled"]!(req);
          failed = true;
          return reply(500, { error: "the relay is not running" });
        },
      },
      t,
    );
    const view = render(<IntegrationsPanel />);
    await actIdle();
    const card = await integrationCard(view.container, "video");
    const sw = card.querySelector<HTMLElement>('[aria-label="Enable Video feeds"]');
    assert.ok(sw, "no enable switch on the video card");
    act(() => {
      fireEvent.click(sw!);
    });

    await eventually(() => {
      assert.ok(screen.getByText(/Could not enable Video feeds: the relay is not running/));
    });
    const toastText = document.body.textContent ?? "";
    assert.equal(toastText.includes("Error:"), false, `toast still carries String(err)'s prefix: "${toastText}"`);
  });
});
