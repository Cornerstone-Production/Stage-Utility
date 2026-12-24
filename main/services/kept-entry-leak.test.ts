// What this proves, and no more. For the stores in COVERED (each with its real
// save path: the module's own mutating method, or the DataStore save its manager
// calls), four entries no reader can use are put inside the list the store
// reads: one that is not an object, one with no id, one of the wrong shape, and
// one whose id and name are not text, each carrying a fake marker (the last two
// with a label too, one text holding an address with a password, one not text).
// Then:
//
//   - a start of server.ts on those files, a backup, the store's real save, and a
//     restore of each file (all but the wrong-shape entry, a restore question of
//     its own, see NOT_YET_COVERED's note) show no
//     marker on any log line, in any reply or in any thrown message;
//   - each real save wrote its file (a save that never ran fails here);
//   - each of the four entries is still in the file, byte for byte, after the
//     real save, or is on DOES_NOT_KEEP with what happens to it;
//   - each restore lands, or is refused for a reason on EXPECTED_REFUSED;
//   - a store that keeps credentials out of its file holds no fake credential
//     after a restore that landed.
//
// Every other registered store is on NOT_YET_COVERED with why, so the three
// lists together are every store the registry knows: a new store fails here
// until it is placed. Every marker is invented.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import { captureConsole } from "./fixtures/capture-console.js";
import { bootServer } from "./fixtures/boot-server.js";

const DIR = tempDataDir("kept-entry-leak-", { home: true });

const NON_OBJECT = "FAKE-NONOBJECT-not-real-3b7e";
const NO_ID = "FAKE-NOID-not-real-c41a";
const SHAPE = "FAKE-SHAPE-not-real-9e02";
const SECRET = "FAKE-SECRET-not-real-61dd";
const MARKERS = [NON_OBJECT, NO_ID, SHAPE, SECRET];
const markersIn = (text: string) => MARKERS.filter((m) => text.includes(m));

/** The four entries, by name. */
const JUNK: Record<string, unknown> = {
  "non-object": `junk ${NON_OBJECT}`,
  "no-id": { note: NO_ID, password: SECRET, label: `see https://user:${SECRET}@host.invalid/x` },
  "wrong-shape": { id: "wrong-shape", name: 5, enabled: "yes", config: `x ${SHAPE}`, token: SECRET, source: { url: `rtsp://admin:${SECRET}@192.0.2.30/x` }, note: SHAPE },
  // An id and a name that are not text: a line naming the entry by them would show them.
  "object-id": { id: { k: SECRET }, name: { k: SECRET }, label: { k: SECRET } },
};

type Save = () => Promise<unknown>;
/**
 * The stores covered, sorted: [file, where the junk goes (null for a file that is
 * the list, "{}" for one whose entries are the values of a map, else the list
 * field), the store's real save]. Each save runs after the junk is in the file.
 */
const COVERED: [string, string | null, Save][] = [
  ["automation-rules.json", null, async () => {
    const { automationStore } = await import("./automation-store.js");
    await automationStore.saveRules(await automationStore.loadRules());
  }],
  ["bar-config.json", "items", async () => {
    const { barConfigStore } = await import("./bar-config-store.js");
    await barConfigStore.init();
    // The set the operator saves (stage-controller.ts setBarItems).
    await barConfigStore.set({ items: ["clock"] });
  }],
  ["history-milestones.json", null, async () => {
    const { historyMilestonesStore } = await import("./history-milestones-store.js");
    await historyMilestonesStore.init();
    await historyMilestonesStore.save({ date: "2026-01-04", label: "Guard", serviceTypeId: null } as never);
  }],
  ["host-names.json", "accepted", async () => {
    const { hostNames } = await import("./host-names.js");
    await hostNames.init();
    await hostNames.add("guard.example.org", "added");
  }],
  ["layout-groups.json", null, async () => {
    const { saveLayoutGroup } = await import("./layout-library.js");
    await saveLayoutGroup("Guard", { id: "o", x: 0, y: 0, w: 1, h: 1, z: 0, config: { type: "text" } } as never);
  }],
  ["layout-templates.json", null, async () => {
    const { saveLayoutTemplate } = await import("./layout-library.js");
    await saveLayoutTemplate("Guard", { version: 1, canvas: { width: 1920, height: 1080 }, objects: [] } as never);
  }],
  ["messaging.json", "groups", async () => {
    const { messagingStore } = await import("./messaging-store.js");
    await messagingStore.init();
    await messagingStore.replace(messagingStore.get());
  }],
  ["notes.json", "{}", async () => {
    const { notesStore } = await import("./notes-store.js");
    await notesStore.init();
    await notesStore.set("obj-guard", { text: "guard" } as never);
  }],
  ["osc-targets.json", null, async () => {
    // The OSC manager saves its list through the store itself.
    const { oscStore } = await import("./osc-store.js");
    await oscStore.save(await oscStore.load());
  }],
  ["rosstalk-targets.json", null, async () => {
    const { rosstalkTargets } = await import("./rosstalk-store.js");
    await rosstalkTargets.save(await rosstalkTargets.load());
  }],
  ["saved-colors.json", null, async () => {
    const { savedColorsStore } = await import("./saved-colors-store.js");
    await savedColorsStore.init();
    await savedColorsStore.add("#112233");
  }],
  ["scores-favourites.json", "favourites", async () => {
    const { scoresFavourites, setFavourites } = await import("./scores-store.js");
    await setFavourites((await scoresFavourites.load()).favourites);
  }],
  ["servicecue-layouts.json", null, async () => {
    const { serviceCueLayoutsStore } = await import("./servicecue-layouts-store.js");
    await serviceCueLayoutsStore.save(await serviceCueLayoutsStore.load());
  }],
  ["settings.json", "outputs", async () => {
    const { settingsStore } = await import("./settings-store.js");
    await settingsStore.patch({ appName: "Guard" });
  }],
  ["video-feeds.json", "feeds", async () => {
    // The video service saves the feeds through the store itself.
    const { videoFeedsStore } = await import("./video/feed-store.js");
    await videoFeedsStore.save(await videoFeedsStore.load());
  }],
  ["views.json", null, async () => {
    const { viewsStore } = await import("./views-store.js");
    await viewsStore.save(await viewsStore.load());
  }],
  ["wireless-connections.json", null, async () => {
    // The wireless manager saves the connections through the store itself.
    const { wirelessStore } = await import("./wireless-store.js");
    await wirelessStore.save(await wirelessStore.load());
  }],
];

/** Of COVERED, each entry its real save does not write back as it was, and what
 *  happens to it. Sorted, one per line. A rule with an id is listed and kept,
 *  with what it lacks filled in (rule-steps.ts withSteps). messaging.json leaves
 *  out what breaks a rule, names it at read, and its next save drops it, by
 *  design (messaging-store.ts readFile). The context bar's set is the operator's
 *  whole list: a set saved now replaces whatever the file held for it, readable
 *  or not, by design (bar-config-store.ts set). */
const DOES_NOT_KEEP = [
  "automation-rules.json wrong-shape: rewritten by its save",
  "bar-config.json no-id: dropped by its save",
  "bar-config.json non-object: dropped by its save",
  "bar-config.json object-id: dropped by its save",
  "bar-config.json wrong-shape: dropped by its save",
  "messaging.json no-id: dropped by its save",
  "messaging.json non-object: dropped by its save",
  "messaging.json object-id: dropped by its save",
  "messaging.json wrong-shape: dropped by its save",
];

/** Of COVERED, each restore that is refused, and the words it is refused with.
 *  Sorted, one per line. None: a restore carrying the entries a store keeps
 *  aside lands, in every covered store. */
const EXPECTED_REFUSED: string[] = [];

/**
 * Every registered store not in COVERED, and why. Sorted, one per line. Two
 * reasons: no real save path is driven here yet (a manager or the controller
 * owns it), or it is runtime data, cleared or rebuilt by the server, not the
 * operator's. A restore of an entry of the wrong shape (one whose enabled is
 * "yes") is not driven here: the automation rules and the video feeds refuse
 * it today, while OSC, RossTalk and wireless restores land it; that is the
 * follow-up's.
 */
const NOT_YET_COVERED = [
  "attendance-history.json: runtime: a keyed store of per-service files; its old single file is split at boot",
  "automation-log.json: runtime: the server's own record, cleared or rebuilt by it, not the operator's",
  "automation-once-per-service.json: runtime: the server's own record, cleared or rebuilt by it, not the operator's",
  "automation-settings.json: config, two flags and no list of entries",
  "baptism-triggers.json: config, its save runs through the baptism routes and the controller, not driven here",
  "baptism.json: runtime: the server's own record, cleared or rebuilt by it, not the operator's",
  "checklist-ticks.json: runtime: the server's own record, cleared or rebuilt by it, not the operator's",
  "history-repairs.json: runtime: the server's own record, cleared or rebuilt by it, not the operator's",
  "home-snoozes.json: runtime: the server's own record, cleared or rebuilt by it, not the operator's",
  "host-names-seen.json: runtime: the server's own record, cleared or rebuilt by it, not the operator's",
  "kiosk-devices.json: config, its save runs through the kiosk claim routes, not driven here",
  "messages.json: runtime: the server's own record, cleared or rebuilt by it, not the operator's",
  "patch.json: config, its save runs through the patch sheet's routes (PatchStore), not driven here",
  "presets.json: config, its save runs through the stage controller, not driven here",
  "rosstalk-settings.json: config, one flag and no list of entries",
  "service-timeline.json: runtime: a keyed store of per-service files; its old single file is split at boot",
  "servicecue-config.json: config, a list of service type ids, not entries; not driven here",
  "servicecue-publish.json: config, one address and a switch, no list of entries",
  "servicecue-roles.json: config, its save runs through the ServiceCue routes, not driven here",
  "sidebar-config.json: config, its save runs through the sidebar routes, not driven here",
  "signals.json: runtime: the server's own record, cleared or rebuilt by it, not the operator's",
  "slots.json: config, its save runs through the slots store's board methods over nested maps, not driven here",
  "spl-history.json: runtime: a keyed store of per-service files; its old single file is split at boot",
  "stageplot-drafts.json: config, its save runs through the stage plot editor's routes, not driven here",
  "stageplots.json: config, its save runs through the stage plots store, not driven here",
  "stream-starts.json: runtime: the server's own record, cleared or rebuilt by it, not the operator's",
  "trends-prefs.json: config, one value and no list of entries",
  "update-notices.json: runtime: the server's own record, cleared or rebuilt by it, not the operator's",
  "video-ffmpeg.json: runtime: the server's own record, cleared or rebuilt by it, not the operator's",
  "video-seen.json: runtime: the server's own record, cleared or rebuilt by it, not the operator's",
];

/** The stores that keep credentials out of their file. Sorted, one per line. */
const SPLITS_SECRETS = [
  "video-feeds.json",
  "wireless-connections.json",
];

/** A covered file with the junk inside the list its store reads, on what a first start wrote. */
function seeded(file: string, field: string | null, settledDir: string, only?: readonly string[]): unknown {
  const junk = Object.entries(JUNK).filter(([k]) => !only || only.includes(k)).map(([, v]) => v);
  const p = path.join(settledDir, file);
  const settled: unknown = fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : field === null ? [] : {};
  if (field === null) return [...(Array.isArray(settled) ? settled : []), ...junk];
  if (field === "{}") return { ...(settled as Record<string, unknown>), ...Object.fromEntries(junk.map((v, i) => [`junk-${i}`, v])) };
  const base = settled as Record<string, unknown>;
  return { ...base, [field]: [...(Array.isArray(base[field]) ? (base[field] as unknown[]) : []), ...junk] };
}

const listIn = (contents: unknown, field: string | null): unknown[] => {
  if (field === "{}") return contents && typeof contents === "object" ? Object.values(contents) : [];
  const l = field === null ? contents : (contents as Record<string, unknown> | null)?.[field];
  return Array.isArray(l) ? l : [];
};

const settledDir = fs.mkdtempSync(path.join(path.dirname(DIR), "kept-entry-leak-settled-"));
after(() => fs.rmSync(settledDir, { recursive: true, force: true }));

describe("an entry no reader can use, in the covered stores", () => {
  it("is never shown, and each is kept, dropped or refused as the lists say", { timeout: 600_000 }, async (t) => {
    const first = await bootServer(settledDir, 120_000);
    assert.equal(first.ended, "listening", first.output.slice(-2000));
    const { allStores } = await import("./stores.js");
    const { configSnapshot } = await import("./config-snapshot.js");
    const covered = COVERED.map(([f]) => f);
    assert.deepEqual(covered, [...covered].sort(), "COVERED is not sorted");
    assert.deepEqual([...covered, ...NOT_YET_COVERED.map((l) => l.split(":")[0]!)].sort(), allStores().map((s) => s.filename).sort(), "every registered store is covered or on NOT_YET_COVERED");

    // A start of server.ts on the covered files.
    const bootDir = fs.mkdtempSync(path.join(path.dirname(DIR), "kept-entry-leak-boot-"));
    after(() => fs.rmSync(bootDir, { recursive: true, force: true }));
    for (const f of fs.readdirSync(settledDir)) if (f.endsWith(".json")) fs.copyFileSync(path.join(settledDir, f), path.join(bootDir, f));
    for (const [file, field] of COVERED) fs.writeFileSync(path.join(bootDir, file), JSON.stringify(seeded(file, field, settledDir)));
    const booted = await bootServer(bootDir, 120_000);
    assert.equal(booted.ended, "listening", booted.output.slice(-3000));
    assert.deepEqual(markersIn(booted.output), [], `an entry's content reached the server's output:\n${booted.output.split("\n").filter((l) => markersIn(l).length > 0).join("\n")}`);

    // Each store's real save, a backup, and a restore of each file.
    const lines = captureConsole(t, "log", "warn", "error", "info");
    const thrown: string[] = [];
    for (const [file, field] of COVERED) fs.writeFileSync(path.join(DIR, file), JSON.stringify(seeded(file, field, settledDir)));
    const notKept: string[] = [];
    const notWritten: string[] = [];
    // A time no save could stamp: a file still holding it after its save was never written.
    const BEFORE = new Date("2001-01-01T00:00:00Z");
    for (const [file, field, save] of COVERED) {
      let refusedWith = "";
      fs.utimesSync(path.join(DIR, file), BEFORE, BEFORE);
      await save().catch((err: unknown) => {
        refusedWith = String(err instanceof Error ? err.message : err);
        thrown.push(`${file} save: ${refusedWith}`);
      });
      if (!refusedWith && fs.statSync(path.join(DIR, file)).mtimeMs <= BEFORE.getTime()) notWritten.push(file);
      const now = listIn(JSON.parse(fs.readFileSync(path.join(DIR, file), "utf8")), field).map((e) => JSON.stringify(e));
      for (const [name, entry] of Object.entries(JUNK)) {
        if (now.includes(JSON.stringify(entry))) continue;
        const marker = name === "non-object" ? NON_OBJECT : name === "no-id" ? NO_ID : name === "wrong-shape" ? SHAPE : SECRET;
        const rewritten = now.some((e) => e.includes(marker));
        notKept.push(`${file} ${name}: ${refusedWith ? "its save was refused" : rewritten ? "rewritten by its save" : "dropped by its save"}`);
      }
    }
    await configSnapshot.build("leak");
    const replies: string[] = [];
    const refused: string[] = [];
    for (const [file, field] of COVERED) {
      // One restore at a time, as a running server takes them: the lock a landed
      // restore holds until the process exits is cleared between them.
      configSnapshot.resetRestoreLockForTests();
      fs.rmSync(path.join(DIR, file), { force: true });
      const report = { replacesOriginal: false, leftOut: [] as string[], kept: [] as string[] };
      const files = { [file]: seeded(file, field, settledDir, ["non-object", "no-id", "object-id"]) };
      const bundle = { kind: "stage-utility-config", version: 1, appVersion: "test", createdAt: "2026-12-23T00:00:00.000Z", files };
      await configSnapshot.apply(bundle, report).then(
        () => {
          replies.push(JSON.stringify(report));
          if (SPLITS_SECRETS.includes(file)) {
            assert.ok(!fs.readFileSync(path.join(DIR, file), "utf8").includes(SECRET), `${file}: a restore wrote an unread entry's credential into the plain file`);
          }
        },
        (err: unknown) => {
          const why = String(err instanceof Error ? err.message : err);
          thrown.push(`${file} restore: ${why}`);
          refused.push(`${file}: ${why.replace(/^The backup was not restored, and nothing was changed\. /, "").slice(0, 120)}`);
        },
      );
    }
    assert.deepEqual(markersIn(replies.join("\n")), [], `an entry's content reached a restore's reply:\n${replies.filter((r) => markersIn(r).length > 0).join("\n")}`);
    assert.deepEqual(markersIn(thrown.join("\n")), [], `an entry's content reached a thrown message:\n${thrown.filter((m) => markersIn(m).length > 0).join("\n")}`);
    assert.deepEqual(markersIn(lines.join("\n")), [], `an entry's content reached a log line:\n${lines.filter((l) => markersIn(l).length > 0).join("\n")}`);
    assert.deepEqual(notWritten, [], "a covered store's save never wrote its file, so what it keeps is not shown");
    assert.deepEqual(notKept.sort(), DOES_NOT_KEEP, "what the covered stores' real saves keep changed");
    assert.deepEqual(refused.sort(), EXPECTED_REFUSED, "which restores are refused, or why, changed");
    assert.equal(replies.length + refused.length, COVERED.length, "a restore neither landed nor was refused");
    assert.equal(replies.length, COVERED.length - EXPECTED_REFUSED.length);
  });
});
