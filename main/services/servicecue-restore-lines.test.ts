// What a restore goes around in the ServiceCue roles and landing page settings is said, one
// [config-snapshot] line per field: a backup is never refused for one of them, so the line
// is the only place an operator can see what did not come back. The last block holds
// the same lines to naming a value that is not text, never showing it, in the publishing
// settings, the context bar and the history milestones. Every marker is invented.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { recordConsole } from "./fixtures/console-record.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const heard = recordConsole();
tempDataDir("stage-servicecue-restore-lines-", { home: true });
const { restoreCheckFor } = await import("./stores.js");

async function restore(file: string, raw: unknown): Promise<{ value: unknown; said: string[] }> {
  heard.lines.length = 0;
  const result = await restoreCheckFor(file)!(raw);
  assert.ok(result.ok, JSON.stringify(result));
  return { value: result.value, said: heard.text("warn") };
}

describe("a restored servicecue-roles.json", () => {
  it("says members that are not a list, which restore as none", async () => {
    const { value, said } = await restore("servicecue-roles.json", [{ id: "r1", name: "Audio", members: "Audio" }]);
    assert.deepEqual(value, [{ id: "r1", name: "Audio", members: [] }]);
    assert.deepEqual(said, ['[config-snapshot] restore: servicecue-roles.json role 1\'s members was "Audio"; restored as none, as they are not a list']);
  });

  it("says a dropped role even when a kept role has its id", async () => {
    const { value, said } = await restore("servicecue-roles.json", [
      { id: "r1", name: "Audio", members: ["Audio"] },
      { id: "r1", name: "   ", members: [] },
    ]);
    assert.deepEqual(value, [{ id: "r1", name: "Audio", members: ["Audio"] }]);
    assert.equal(said.length, 1, JSON.stringify(said));
    // Named, never shown: an entry may hold anything.
    assert.match(said[0]!, /^\[config-snapshot\] restore: servicecue-roles\.json entry 2 \(id "r1", " {3}"\) \(content not shown\); /);
  });
});

describe("a restored servicecue-config.json", () => {
  it("says service type ids that are not a list, which restore as none", async () => {
    const { value, said } = await restore("servicecue-config.json", { serviceTypeIds: "123" });
    assert.deepEqual(value, { serviceTypeIds: [] });
    assert.deepEqual(said, ['[config-snapshot] restore: servicecue-config.json serviceTypeIds was "123"; restored as no service types']);
  });

  it("says service type ids that are missing as missing", async () => {
    const { value, said } = await restore("servicecue-config.json", {});
    assert.deepEqual(value, { serviceTypeIds: [] });
    assert.deepEqual(said, ["[config-snapshot] restore: servicecue-config.json serviceTypeIds is missing; restored as no service types"]);
  });
});

const FAKE = "FAKE-SECRET-not-real-7c2e";
/** The invented secret reached no line at all, whatever its level. */
const neverShown = () => assert.ok(heard.text().every((l) => !l.includes(FAKE)), JSON.stringify(heard.text()));

describe("a restored servicecue-publish.json, bar-config.json or history-milestones.json", () => {
  it("names a publishing address that is not text, never shows it", async () => {
    const { value, said } = await restore("servicecue-publish.json", { enabled: true, url: { k: FAKE } });
    assert.deepEqual(value, { enabled: false, url: "" });
    assert.deepEqual(said, ["[config-snapshot] restore: servicecue-publish.json url (content not shown); restored as publishing off with no page address"]);
    neverShown();
  });

  it("names a bar set that is not a list, never shows it", async () => {
    const { said } = await restore("bar-config.json", { items: { k: FAKE }, mobileItems: [] });
    assert.deepEqual(said, ["[config-snapshot] restore: the bar's items (content not shown); not a list; kept as it is and read as no items, until the bar is next saved"]);
    neverShown();
  });

  it("names a milestone's label that is not text, and shows a text one without an address's password", async () => {
    const { said } = await restore("history-milestones.json", [
      { label: { k: FAKE } },
      { label: `see https://user:${FAKE}@host.invalid/x` },
    ]);
    assert.equal(said.length, 2, JSON.stringify(said));
    neverShown();
    assert.match(said[0]!, /^\[config-snapshot\] restore: milestone 1 \(content not shown\); /);
    assert.match(said[1]!, /^\[config-snapshot\] restore: milestone 2 was "see https:\/\/host\.invalid\/x"; /);
  });
});
