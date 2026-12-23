// An entry a store keeps aside is the operator's, as it is, and may hold anything,
// a password included. Its content never reaches a log line or a reply: the
// store's line, a backup's line and a restore's reply name it by place, id and
// name only. And a store that keeps credentials out of its file (wireless
// connections, video feeds) never has one written there by a restore, as a
// restore drops every credential it carries.
//
// Driven from the store registry: every store that keeps entries aside is in
// the table below, or this fails. Each gets one kept entry carrying a marker in
// a field shaped like a secret and another in an ordinary field, and is run
// through the real code: a boot of server.ts on the files, every store's own
// load and save, a backup, and a restore of it. Every marker is invented.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import { captureConsole } from "./fixtures/capture-console.js";
import { bootServer } from "./fixtures/boot-server.js";

const DIR = tempDataDir("kept-entry-leak-", { home: true });

/** In a field shaped like a secret, and in an ordinary one. Clearly fake. */
const SECRET = "FAKE-PASSWORD-not-real-7f3a";
const ORDINARY = "FAKE-NOTE-not-real-91c2";
const ENTRY = { password: SECRET, note: ORDINARY };
/** A layout library keeps only what is not an object aside. */
const TEXT_ENTRY = `note ${ORDINARY} password ${SECRET}`;

type Contents = Record<string, unknown> | unknown[];
/**
 * Every store that keeps entries aside: the file holding one kept entry, and
 * whether the store keeps credentials out of its file. Sorted, one per line.
 */
const STORES: [string, Contents, boolean][] = [
  ["automation-rules.json", [ENTRY], false],
  ["host-names.json", { accepted: [ENTRY], dismissed: [] }, false],
  ["layout-groups.json", [TEXT_ENTRY], false],
  ["layout-templates.json", [TEXT_ENTRY], false],
  ["osc-targets.json", [{ ...ENTRY, name: "Kept", config: { host: "192.0.2.10", password: SECRET } }], false],
  ["rosstalk-targets.json", [{ ...ENTRY, name: "Kept", config: { host: "192.0.2.11", password: SECRET } }], false],
  ["saved-colors.json", [ENTRY], false],
  ["scores-favourites.json", { favourites: [ENTRY] }, false],
  ["settings.json", { outputs: [ENTRY] }, false],
  ["video-feeds.json", { feeds: [{ ...ENTRY, name: "Kept", source: { kind: "pull", url: "rtsp://192.0.2.12/x", username: "" } }] }, true],
  ["views.json", [ENTRY], false],
  ["wireless-connections.json", [{ ...ENTRY, name: "Kept", providerId: "sennheiser-spectera", enabled: false, config: { host: "192.0.2.13", password: SECRET } }], true],
];
for (const [file, contents] of STORES) fs.writeFileSync(path.join(DIR, file), JSON.stringify(contents));

const { allStores } = await import("./stores.js");
const { configSnapshot } = await import("./config-snapshot.js");

const markersIn = (text: string) => [SECRET, ORDINARY].filter((m) => text.includes(m));
const onDisk = (file: string) => fs.readFileSync(path.join(DIR, file), "utf8");

describe("an entry a store keeps aside", () => {
  it("every store that keeps entries aside is in the table", () => {
    assert.deepEqual(allStores().filter((s) => s.keptIn).map((s) => s.filename).sort(), STORES.map(([f]) => f));
  });

  it("is named, never shown, when a server starts on it", { timeout: 180_000 }, async () => {
    const copy = fs.mkdtempSync(path.join(path.dirname(DIR), "kept-entry-leak-boot-"));
    after(() => fs.rmSync(copy, { recursive: true, force: true }));
    for (const [file, contents] of STORES) fs.writeFileSync(path.join(copy, file), JSON.stringify(contents));
    const booted = await bootServer(copy, 120_000);
    assert.equal(booted.ended, "listening", booted.output.slice(-2000));
    assert.deepEqual(markersIn(booted.output), [], `a kept entry's content reached the server's output:\n${booted.output.split("\n").filter((l) => markersIn(l).length > 0).join("\n")}`);
    // Kept in the files as they were: a boot rewrites none of them.
    for (const [file, contents] of STORES) {
      const now = JSON.parse(fs.readFileSync(path.join(copy, file), "utf8")) as unknown;
      assert.ok(JSON.stringify(now).includes(JSON.stringify(Array.isArray(contents) ? contents[0] : Object.values(contents)[0])), `${file} lost its kept entry at boot`);
    }
  });

  it("is named, never shown, by every store's load and save, a backup, and a restore of it", async (t) => {
    const lines = captureConsole(t, "log", "warn", "error", "info");
    const stores: Record<string, () => Promise<void>> = {
      "automation-rules.json": async () => {
        const { automationStore } = await import("./automation-store.js");
        await automationStore.saveRules(await automationStore.loadRules());
      },
      "host-names.json": async () => {
        const { hostNamesConfigStore: s } = await import("./host-names.js");
        await s.save(await s.load());
      },
      "layout-groups.json": async () => {
        const { layoutGroupsStore: s } = await import("./layout-groups-store.js");
        await s.save(await s.load());
      },
      "layout-templates.json": async () => {
        const { layoutTemplatesStore: s } = await import("./layout-templates-store.js");
        await s.save(await s.load());
      },
      "osc-targets.json": async () => {
        const { oscStore: s } = await import("./osc-store.js");
        await s.save(await s.load());
      },
      "rosstalk-targets.json": async () => {
        const { rosstalkTargets: s } = await import("./rosstalk-store.js");
        await s.save(await s.load());
      },
      "saved-colors.json": async () => {
        const { savedColorsStore } = await import("./saved-colors-store.js");
        await savedColorsStore.init();
        await savedColorsStore.add("#112233");
      },
      "scores-favourites.json": async () => {
        const { scoresFavourites: s } = await import("./scores-store.js");
        await s.save(await s.load());
      },
      "settings.json": async () => {
        const { settingsStore } = await import("./settings-store.js");
        await settingsStore.patch({ appName: "Leak test" });
      },
      "video-feeds.json": async () => {
        const { videoFeedsStore: s } = await import("./video/feed-store.js");
        await s.save(await s.load());
      },
      "views.json": async () => {
        const { viewsStore: s } = await import("./views-store.js");
        await s.save(await s.load());
      },
      "wireless-connections.json": async () => {
        const { wirelessStore: s } = await import("./wireless-store.js");
        await s.save(await s.load());
      },
    };
    assert.deepEqual(Object.keys(stores), STORES.map(([f]) => f));
    for (const [file] of STORES) {
      await stores[file]!();
      assert.ok(onDisk(file).includes(ORDINARY), `${file}: a save dropped its kept entry: ${onDisk(file).slice(0, 400)}`);
    }
    const bundle = await configSnapshot.build("leak");
    const report = { replacesOriginal: true, leftOut: [] as string[], kept: [] as string[] };
    await configSnapshot.apply(bundle, report);
    assert.ok(report.kept.length >= STORES.length - 2, `the reply named too few kept entries: ${JSON.stringify(report.kept)}`);
    assert.deepEqual(markersIn(JSON.stringify(report)), [], "a kept entry's content reached the restore's reply");
    assert.deepEqual(markersIn(lines.join("\n")), [], `a kept entry's content reached a log line:\n${lines.filter((l) => markersIn(l).length > 0).join("\n")}`);
    for (const [file, , splitsSecrets] of STORES) {
      if (splitsSecrets) assert.ok(!onDisk(file).includes(SECRET), `${file}: a restore wrote a kept entry's credential into the plain file`);
    }
  });
});
