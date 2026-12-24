// The instances payload (propresenter:instances) says the primary's connection the way it says each
// extra's: connecting and error, with the message, not only connected or disconnected. Driven through
// the real manager, as propresenter-row.test.ts is, because the primary's state is the Integrations row's.
//
// Every write to the primary's row goes through one setter (integration-manager.ts
// setConnectionState), so the Test button's answer and its throw reach the payload too.
//
// Nothing here contacts a real ProPresenter: the stub is a server on an ephemeral port on 127.0.0.1.

import assert from "node:assert/strict";
import * as http from "node:http";
import * as net from "node:net";
import { after, before, describe, it, mock } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import { until } from "./fixtures/within.js";

tempDataDir("prop-primary-conn-", { home: true });

const { integrationManager } = await import("./integration-manager.js");
const { propresenterService, propresenterManager } = await import("./propresenter-service.js");
const { setSubscriberCheck } = await import("./broadcaster.js");
setSubscriberCheck(() => false);

/** Accepts the status subscription and never answers it, so the primary stays CONNECTING. */
let silent: http.Server;
let silentPort = 0;
/** A port nothing listens on, so the dial is refused and the primary reads ERROR. */
let closedPort = 0;
const held: net.Socket[] = [];

before(async () => {
  silent = http.createServer((req) => void req.resume());
  silent.on("connection", (s) => void held.push(s));
  await new Promise<void>((r) => silent.listen(0, "127.0.0.1", r));
  silentPort = (silent.address() as net.AddressInfo).port;
  const probe = net.createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  closedPort = (probe.address() as net.AddressInfo).port;
  await new Promise<void>((r) => probe.close(() => r()));
});

after(async () => {
  await integrationManager.setEnabled("propresenter", false);
  propresenterService.stop();
  propresenterManager.apply(null, []);
  for (const s of held) s.destroy();
  await new Promise<void>((r) => silent.close(() => r()));
});

const states = (integrationManager as unknown as { states: Map<string, { id: string; enabled: boolean; connection: string; message: string | null; config: Record<string, unknown> }> }).states;
const primary = () => propresenterManager.getInstancesDto().conn.default;
const row = () => integrationManager.getStates().find((x) => x.id === "propresenter")!;

async function enableAt(port: number): Promise<void> {
  states.set("propresenter", { id: "propresenter", enabled: false, connection: "disconnected", message: null, config: { name: "Main", host: "127.0.0.1", port: String(port) } });
  await integrationManager.setEnabled("propresenter", true);
}

describe("the primary's connection on the instances payload", () => {
  it("says connecting, with its message, while the stream has not answered", async () => {
    await enableAt(silentPort);
    assert.deepEqual(primary(), { state: "connecting", message: `Connecting to 127.0.0.1:${silentPort}` });
    assert.deepEqual(primary(), { state: row().connection, message: row().message }, "the payload and the Integrations row agree");
  });

  it("says error, with the failure, when the dial is refused", async () => {
    await integrationManager.setEnabled("propresenter", false);
    await enableAt(closedPort);
    await until(() => primary().state === "error", "the refused dial to read as an error");
    assert.ok(primary().message, "the error carries its message");
    assert.deepEqual(primary(), { state: row().connection, message: row().message });
  });

  it("says disconnected with no message once switched off", async () => {
    await integrationManager.setEnabled("propresenter", false);
    assert.deepEqual(primary(), { state: "disconnected", message: null });
  });

  it("says a Test's error, with its message, while the integration is on", async () => {
    // On in the row only: nothing is started, so the Test's own answer is what the row holds.
    states.set("propresenter", { ...states.get("propresenter")!, enabled: true, config: { name: "Main", host: "127.0.0.1", port: String(closedPort) } });
    const answer = await integrationManager.test("propresenter");
    assert.equal(answer.ok, false);
    assert.equal(primary().state, "error");
    assert.ok(primary().message, "the error carries its message");
    assert.deepEqual(primary(), { state: row().connection, message: row().message });
  });

  it("says a Test that throws as an error, with the failure, while the integration is on", async () => {
    states.set("propresenter", { ...states.get("propresenter")!, enabled: true, connection: "disconnected", message: null });
    propresenterManager.setPrimaryConnection("disconnected", null);
    mock.method(propresenterService, "test", () => Promise.reject(new Error("socket hang up")));
    try {
      await integrationManager.test("propresenter");
    } finally {
      mock.restoreAll();
    }
    assert.equal(primary().state, "error");
    assert.match(primary().message ?? "", /socket hang up/);
    assert.deepEqual(primary(), { state: row().connection, message: row().message });
  });

  it("says a failing Test's error while the integration is off, and plain off after a passing one", async () => {
    states.set("propresenter", { ...states.get("propresenter")!, enabled: false, connection: "disconnected", message: null });
    propresenterManager.setPrimaryConnection("disconnected", null);
    assert.equal((await integrationManager.test("propresenter")).ok, false, "the refused dial");
    assert.equal(primary().state, "error");
    assert.ok(primary().message, "the error carries its message");
    assert.deepEqual(primary(), { state: row().connection, message: row().message });
    mock.method(propresenterService, "test", () => Promise.resolve({ ok: true, message: "Stubbed ok" }));
    try {
      await integrationManager.test("propresenter");
    } finally {
      mock.restoreAll();
    }
    assert.deepEqual(primary(), { state: "disconnected", message: null });
    assert.deepEqual({ connection: row().connection, message: row().message }, { connection: "disconnected", message: null });
  });
});
