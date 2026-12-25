// Planning Center's Refresh now, when the server answers that it could not
// refresh: the failure reaches the operator as an error toast with the server's
// words, never "Plan refreshed from PCO." A refresh during a plan hold is that
// case: the server holds the followed plan while its service type cannot be read,
// and says so instead of answering 200.
//
// Driven through the real Integrations page over the fake network.

import { strict as assert } from "node:assert";
import { after, mock, test } from "node:test";

import { fakeNetwork, reply } from "@main/services/fixtures/fake-network";
import { installDom, unmountAndTeardown } from "../test-dom.js";
import { DEFAULT_STAGE_STATE } from "../main/test-render-ctx.js";
import { INTEGRATION_DESCRIPTOR_FIXTURE } from "../test-fixtures/integration-descriptors.js";
import { NoStream } from "../test-fixtures/no-stream.js";

const teardown = installDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = NoStream;

const { render, cleanup, fireEvent } = await import("@testing-library/react");
const { blankState, withQueryClientAndRouter, integrationCard, settleFor, actIdle } = await import(
  "../test-fixtures/integrations-harness.js"
);
const { IntegrationsPanel } = await import("./integrations-panel.js");
const { toast } = await import("./ui/index.js");

const IDLE_STATUS: UpdateStatus = {
  isGitRepo: false,
  branch: null,
  tracks: ["beta", "main"],
  version: "9.9.9",
  currentSha: null,
  currentDate: null,
  behind: 0,
  latestSha: null,
  latestDate: null,
  changelog: [],
  lastCheckedAt: null,
  phase: "idle",
  step: null,
  restartPending: false,
  lastResult: null,
  error: null,
};

const HELD = "holding the followed plan: Sunday could not be read — Planning Center returned 503";

after(() => unmountAndTeardown(cleanup, teardown));

test("a refresh the server refuses shows its reason, not a success", async (t) => {
  const net = fakeNetwork({
    "GET /api/state": DEFAULT_STAGE_STATE,
    "GET /api/update/status": IDLE_STATUS,
    "GET /api/integrations": {
      descriptors: INTEGRATION_DESCRIPTOR_FIXTURE,
      states: INTEGRATION_DESCRIPTOR_FIXTURE.map((d) => blankState(d.id, d.id === "planning-center" ? { enabled: true, configured: true } : {})),
    },
    "POST /api/refresh": reply(500, { error: HELD }),
  }, t);
  const errors: string[] = [];
  const successes: string[] = [];
  mock.method(toast, "error", (m: string) => {
    errors.push(m);
  });
  mock.method(toast, "success", (m: string) => {
    successes.push(m);
  });
  try {
    const c = render(withQueryClientAndRouter(<IntegrationsPanel />));
    await actIdle();
    fireEvent.click(await integrationCard(c.container, "planning-center"));
    await settleFor(60);
    const button = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Refresh now");
    assert.ok(button, "the Planning Center dialog has no Refresh now");
    fireEvent.click(button!);
    await settleFor(60);
    assert.deepEqual(successes, [], "a refused refresh was reported as a success");
    assert.deepEqual(errors, [`Could not refresh the plan: ${HELD}`]);
    assert.deepEqual(net.logs, [{ tag: "integrations", message: `could not refresh the plan: ${HELD}` }], "the refusal never reached /log");
  } finally {
    mock.restoreAll();
  }
});
