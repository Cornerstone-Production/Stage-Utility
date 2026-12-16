// A refusal answers the status and the sentence it carries, through RemoteServer's
// real handler on a real socket. Each row is one request the server refuses in words
// (a Refused: reply-error.ts); the routes used to translate each by hand, and the
// dispatcher now does it once. The rows pin both sides of that move: the status and the
// exact text a client reads.

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { captureConsole } from "./fixtures/capture-console.js";
import { serveOnSocket, type SocketServer } from "./fixtures/socket-server.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-refusal-replies-", { home: true });

const { RemoteServer } = await import("./remote-server.js");

let server: SocketServer;
before(async () => {
  server = await serveOnSocket(new RemoteServer().handle);
});
after(async () => {
  await server.close();
});

const ask = (method: string, pathname: string, body?: unknown) =>
  server.send(method, pathname, {
    headers: { "content-type": "application/json", host: server.host, origin: `http://${server.host}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });


const ROWS: Array<[what: string, method: string, path: string, body: unknown, status: number, text: string]> = [
  ["slot targets of an unknown view", "GET", "/api/views/nope/slot-targets", null, 404, "There is no view nope."],
  ["clearing an override of an unknown view", "DELETE", "/api/views/nope/slots/override/p1", null, 404, "There is no view nope."],
  ["promoting an override of an unknown view", "POST", "/api/views/nope/slots/promote", {"planId": "p1"}, 404, "There is no view nope."],
  ["slots of an unknown view", "POST", "/api/views/nope/slots", {"slots": []}, 404, "There is no view nope."],
  ["slots of an unknown layout object", "POST", "/api/layout-objects/nope/slots", {"slots": []}, 404, "There is no mic-slots object nope on any layout."],
  ["copying slots into an unknown view", "POST", "/api/views/nope/copy-slots", {"fromViewId": "x"}, 404, "There is no view nope."],
  ["a preset from an unknown board", "POST", "/api/presets", {"name": "P", "boardId": "nope"}, 404, "There is no board nope."],
  ["a preset import onto an unknown board", "POST", "/api/presets/import", {"name": "P", "slots": [], "boardId": "nope"}, 404, "There is no board nope."],
  ["a preset overwritten from an unknown board", "PATCH", "/api/presets/nope", {"slots": [], "boardId": "nope"}, 404, "There is no board nope."],
  ["a layout save whose names collide", "POST", "/api/servicecue/layouts", {"layouts": [{"id": "a", "name": "Same"}, {"id": "b", "name": "same"}]}, 400, "There is already a layout called \"same\". Layout names must differ, ignoring case and punctuation."],
  ["a roles save the rules refuse", "POST", "/api/servicecue/roles", {"roles": [{"id": "r"}]}, 400, "Role 1 needs an id and a name."],
  ["slots for an unknown display", "POST", "/api/slots", {"displayId": "nope", "slots": []}, 404, "There is no view nope."],
  ["a trends metric that is not one", "POST", "/api/history/trends-prefs", {"soundMetric": 5}, 400, "soundMetric must be a metric name such as \"LAeq 2\", or null"],
  ["a snooze with no subject", "POST", "/api/home/snoozes", {"key": "no subject", "severity": "warn"}, 400, "key must look like source:subject"],
  ["a message to no group", "POST", "/api/messages", {"to": "x", "text": ""}, 400, "to must name at least one group, or be [\"everyone\"]"],
  ["a wireless connection edited that is not there", "PATCH", "/api/wireless/connections/nope", {"patch": {"name": "x"}}, 404, "Wireless: unknown id nope"],
  ["a wireless connection removed that is not there", "DELETE", "/api/wireless/connections/nope", null, 404, "Wireless: unknown id nope"],
  ["a wireless connection tested that is not there", "POST", "/api/wireless/connections/nope/test", null, 404, "Wireless: unknown id nope"],
  ["a certificate trusted for a connection that is not there", "POST", "/api/wireless/connections/nope/trust-certificate", {"sha256": "AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB"}, 404, "Wireless: unknown id nope"],
  ["an OSC target edited that is not there", "PATCH", "/api/osc/targets/nope", {"patch": {"name": "x"}}, 404, "OSC: unknown id nope"],
  ["an OSC target removed that is not there", "DELETE", "/api/osc/targets/nope", null, 404, "OSC: unknown id nope"],
  ["a RossTalk target edited that is not there", "PATCH", "/api/rosstalk/targets/nope", {"patch": {"name": "x"}}, 404, "RossTalk: unknown id nope"],
  ["a RossTalk target removed that is not there", "DELETE", "/api/rosstalk/targets/nope", null, 404, "RossTalk: unknown id nope"],
  ["a RossTalk target tested that is not there", "POST", "/api/rosstalk/targets/nope/test", null, 404, "RossTalk: unknown id nope"],
  ["a plan export with Planning Center not set up", "GET", "/api/plans/export?serviceTypeId=nope", null, 400, "Planning Center is not configured: add its App ID and secret in Integrations."],
  ["a plan preview with Planning Center not set up", "GET", "/api/plans/export/preview?serviceTypeId=nope", null, 400, "Planning Center is not configured: add its App ID and secret in Integrations."],
];

describe("a refusal the server declares", () => {
  for (const [what, method, path, body, status, text] of ROWS) {
    it(`${what}: ${status}, in the sentence it carries`, async () => {
      const answer = await ask(method, path, body ?? undefined);
      assert.equal(answer.status, status, answer.body);
      assert.deepEqual(JSON.parse(answer.body), { error: text });
    });
  }
});

describe("the log for a refusal", () => {
  it("is one info line naming the route and the reason, and never a handler error", async (t) => {
    const errors = captureConsole(t, "error");
    const infos = captureConsole(t, "info");
    await ask("POST", "/api/home/snoozes", { key: "no subject", severity: "warn" });
    assert.deepEqual(errors, []);
    assert.deepEqual(infos, ["[remote-server] refused /api/home/snoozes: key must look like source:subject"]);
  });
});

describe("a layout whose slots widget names a board that is gone", () => {
  it("is a 400 naming the board", async () => {
    const made = await ask("POST", "/api/views", { name: "Pad", kind: "custom" });
    assert.equal(made.status, 201, made.body);
    const id = (JSON.parse(made.body).views as Array<{ id: string; name: string }>).find((v) => v.name === "Pad")!.id;
    const layout = {
      version: 1,
      canvas: { width: 1920, height: 1080 },
      objects: [{ id: "g", x: 0, y: 0, w: 1, h: 1, z: 0, config: { type: "slots-grid", boardId: "nope" } }],
    };
    const answer = await ask("PATCH", `/api/views/${id}`, { layout });
    assert.equal(answer.status, 400, answer.body);
    assert.equal(JSON.parse(answer.body).error, "There is no board nope for mic-slots object g to show.");
  });
});
