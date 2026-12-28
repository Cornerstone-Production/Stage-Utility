// A save carrying the mask with text typed into it is refused, and nothing is written.
//
// A field seeded with the mask the server sends for a stored credential sent
// "••••••••abc" when the typing landed after the bullets, and both folds stored
// it: the working credential was gone, replaced with bullets and a fragment.
// Driven through the bodies of the two routes that fold a credential,
// integrationManager.setConfig and wirelessManager.updateConnection, with
// everything left disabled so nothing is dialled.

import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { recordConsole } from "./fixtures/console-record.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-mask-with-text-", { home: true });

const { integrationManager } = await import("./integration-manager.js");
const { wirelessManager } = await import("./wireless-manager.js");
const { wirelessSecretSlot } = await import("./wireless-credentials.js");
const { secretsStore } = await import("./secrets.js");
const { settingsStore } = await import("./settings-store.js");
const { FORM_MASK } = await import("./mask.js");
const { replyStatus } = await import("./reply-error.js");

const SECRET = "entered-secret";
const MIXED = `${FORM_MASK}typed`;

let said: ReturnType<typeof recordConsole>;
beforeEach((t) => {
  said = recordConsole(t);
});

/** The refusal a route answers: 400, in words naming the field and what to do. */
function refusal(label: string) {
  return (err: unknown) => {
    assert.equal(replyStatus(err), 400, "the refusal does not answer 400");
    assert.match((err as Error).message, new RegExp(`^${label}: that looks like the hidden placeholder with text added`));
    assert.match((err as Error).message, /Clear the field and type the whole value/);
    return true;
  };
}

describe("an integration save", () => {
  test("is refused whole: the stored secret and the rest of the body are left as they were", async () => {
    (integrationManager as unknown as { states: Map<string, unknown> }).states.set("obs", {
      id: "obs", enabled: false, connection: "disconnected", message: null, config: {},
    });
    await integrationManager.setConfig("obs", { host: "obs-a.example", password: SECRET });

    await assert.rejects(integrationManager.setConfig("obs", { host: "obs-b.example", password: MIXED }), refusal("Server Password"));

    assert.equal((await secretsStore.getSecrets("obs")).password, SECRET, "the stored password changed");
    assert.equal((await settingsStore.load()).integrationConfigs?.obs?.host, "obs-a.example", "the rest of a refused save was written");
    const line = said.text("warn").find((l) => l.startsWith("[integration-manager] refused a save on obs: password"));
    assert.ok(line, `nothing in /log says the save was refused. Saw: ${JSON.stringify(said.text("warn"))}`);
    // The value is kept out of every level, not only out of the warning.
    assert.ok(!said.text().join("\n").includes("typed") && !said.text().join("\n").includes(SECRET), "the log carried the value");
  });
});

describe("a wireless save", () => {
  test("is refused whole: the stored password and the rest of the patch are left as they were", async () => {
    const list = await wirelessManager.addConnection({ name: "Refused base", providerId: "sennheiser-spectera" });
    const id = list[list.length - 1]!.id;
    await wirelessManager.updateConnection({ id, patch: { config: { host: "spectera-a.example", password: SECRET } } });

    await assert.rejects(
      wirelessManager.updateConnection({ id, patch: { config: { host: "spectera-b.example", password: MIXED } } }),
      refusal("API Password"),
    );

    assert.equal((await secretsStore.getSecrets(wirelessSecretSlot(id))).password, SECRET, "the stored password changed");
    assert.equal(wirelessManager.listConnections().find((c) => c.id === id)?.config.host, "spectera-a.example", "the rest of a refused save was written");
    const line = said.text("warn").find((l) => l.startsWith("[wireless] refused a save on Refused base: password"));
    assert.ok(line, `nothing in /log says the save was refused. Saw: ${JSON.stringify(said.text("warn"))}`);
    // The value is kept out of every level, not only out of the warning.
    assert.ok(!said.text().join("\n").includes("typed") && !said.text().join("\n").includes(SECRET), "the log carried the value");
  });
});
