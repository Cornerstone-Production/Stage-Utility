// The oauth-device field inside the REAL YouTube dialog — not the row in
// isolation (that is youtube-connect-row.test.tsx), but everything integrations-
// panel.tsx does around it: the connectFieldsUnready gate, and that handleSave's
// mask-skip actually applies to this field type and not just to "password".

import { strict as assert } from "node:assert";
import { after, afterEach, describe, test, type TestContext } from "node:test";

import { fakeNetwork, type FakeNetwork } from "@main/services/fixtures/fake-network";
import type { ConnectStatus } from "@main/services/youtube-connect";
import { DEFAULT_STAGE_STATE } from "../main/test-render-ctx.js";
import { installDom, settle, unmountAndTeardown } from "../test-dom.js";
import { idleReads } from "../test-fixtures/idle-reads.js";

const teardown = installDom();

const { render, cleanup, fireEvent } = await import("@testing-library/react");
const { installQuietEventSource, integrationsServer, withQueryClient, integrationCard, settleFor, actIdle } = await import(
  "../test-fixtures/integrations-harness.js"
);
const { IntegrationsPanel } = await import("./integrations-panel.js");

installQuietEventSource();

afterEach(() => cleanup());

after(() => unmountAndTeardown(cleanup, teardown));

let net: FakeNetwork;

/** Open YouTube's dialog with the given saved config, and answer the connect
 *  row's own GET as idle — this file is not exercising the connect flow
 *  itself, only what the surrounding card does around the field. */
async function openYoutube(
  t: TestContext,
  config: Record<string, unknown>,
  row: Record<string, unknown> = {},
  connect: ConnectStatus = { status: "idle" },
): Promise<HTMLElement> {
  const server = integrationsServer({ youtube: { config, configured: true, ...row } });
  net = fakeNetwork(
    {
      ...server.routes,
      "GET /api/state": DEFAULT_STAGE_STATE,
      ...idleReads("GET /api/update/status"),
      "GET /api/integrations/youtube/connect": connect,
    },
    t,
  );
  const c = render(withQueryClient(<IntegrationsPanel />));
  await actIdle();
  fireEvent.click(await integrationCard(c.container, "youtube"));
  await settleFor(60);
  const content = document.querySelector<HTMLElement>('[role="dialog"]');
  assert.ok(content, "the youtube dialog did not open");
  return content!;
}

const connectButton = (content: HTMLElement) =>
  [...content.querySelectorAll("button")].find((b) => b.textContent?.includes("Connect YouTube"));

describe("the oauth-device field in the real dialog", () => {
  test("a token on file over a failing integration shows the card's error beside Connected", async (t) => {
    // GUARD. The row read only its own status route, which says "connected"
    // whenever a token is on file, so a token YouTube refused (the check right
    // after Connect, or a revoke later) read as a plain Connected in the dialog.
    const content = await openYoutube(
      t,
      { mode: "oauth", clientId: "saved-id", clientSecret: "••••", refreshToken: "••••" },
      { enabled: true, connection: "error", message: "Token has been expired or revoked." },
      { status: "connected", channelTitle: "A Church" },
    );
    await settleFor(30);
    const row = content.querySelector('[data-config-field="refreshToken"]');
    assert.ok(row, "the connect row is not in the dialog");
    assert.match(row!.textContent ?? "", /Connected/);
    assert.match(row!.textContent ?? "", /Token has been expired or revoked\./, "the card's error is not on the connect row");
  });

  test("renders the connect row rather than a bare password field", async (t) => {
    const content = await openYoutube(t, { mode: "oauth", clientId: "saved-id", clientSecret: "••••" });
    await settleFor(30);
    assert.match(content.textContent ?? "", /Not connected|Connect YouTube/);
    assert.equal(
      content.querySelector('[data-config-field="refreshToken"] input[type="password"]'),
      null,
      "the paste disclosure must start closed, so no password input yet",
    );
  });

  test("Connect is disabled when the client id and secret were never saved", async (t) => {
    const content = await openYoutube(t, { mode: "oauth", clientId: "", clientSecret: "" });
    await settleFor(30);
    assert.equal(connectButton(content)?.disabled, true);
    assert.match(content.textContent ?? "", /Save the client ID and secret first/);
  });

  test("Connect is enabled once the client id and secret are saved and untouched", async (t) => {
    const content = await openYoutube(t, { mode: "oauth", clientId: "saved-id", clientSecret: "••••" });
    await settleFor(30);
    assert.equal(connectButton(content)?.disabled, false);
  });

  test("Connect goes back to disabled the moment the client secret is edited, before Save", async (t) => {
    const content = await openYoutube(t, { mode: "oauth", clientId: "saved-id", clientSecret: "••••" });
    await settleFor(30);
    assert.equal(connectButton(content)?.disabled, false, "sanity: starts enabled");

    const secretInput = content.querySelector<HTMLInputElement>('[data-config-field="clientSecret"] input')!;
    fireEvent.change(secretInput, { target: { value: "a-new-secret-being-typed" } });
    await settle();

    assert.equal(connectButton(content)?.disabled, true, "an unsaved edit must gate Connect off again");
  });
});

describe("saving the card does not resubmit the connect row's mask", () => {
  test("an unrelated field save omits refreshToken while it still shows the mask", async (t) => {
    const content = await openYoutube(t, {
      mode: "oauth",
      clientId: "saved-id",
      clientSecret: "••••",
      refreshToken: "••••",
      channelTitle: "Grace Church",
    });
    await settleFor(30);

    const clientIdInput = content.querySelector<HTMLInputElement>('[data-config-field="clientId"] input')!;
    fireEvent.change(clientIdInput, { target: { value: "saved-id-2" } });
    await settle();

    const saveButton = [...content.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Save")!;
    fireEvent.click(saveButton);
    await settleFor(60);

    const post = net.sent("POST /api/integrations/:id/config").find((p) => p.path === "/api/integrations/youtube/config");
    assert.ok(post, "no save reached the server");
    const body = (post!.body as { config: Record<string, unknown> }).config;
    assert.equal("refreshToken" in body, false, "an unedited masked refreshToken must not be resubmitted");
  });
});
