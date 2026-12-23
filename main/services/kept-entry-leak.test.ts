// An entry a store cannot read is the operator's, as it is, and may hold
// anything, a password included. Its content never reaches a log line, a reply
// or a thrown message: every line names an entry by place, id and name
// (whichEntry), never by what it holds. And a store that keeps credentials out
// of its file (wireless connections, video feeds) never has one written there
// by a restore.
//
// Driven from every registered store, whatever mechanism it uses to keep, set
// aside or drop what it cannot read (a DataStore keep, its own split, a
// normalize, nothing at all). Each file gets three entries no reader can use,
// each carrying a fake marker: one that is not an object, one with no id, and
// one of the wrong shape. They go through a boot of server.ts, every store's own
// load and save, a backup and a restore of each file. Which stores still hold
// the entries after a save is what the run observes, pinned as an exact list.
// Every marker is invented.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import { captureConsole } from "./fixtures/capture-console.js";
import { bootServer } from "./fixtures/boot-server.js";

const DIR = tempDataDir("kept-entry-leak-", { home: true });

/** Each marker is fake. The secret one sits in fields shaped like credentials. */
const NON_OBJECT = "FAKE-NONOBJECT-not-real-3b7e";
const NO_ID = "FAKE-NOID-not-real-c41a";
const SHAPE = "FAKE-SHAPE-not-real-9e02";
const SECRET = "FAKE-SECRET-not-real-61dd";
const MARKERS = [NON_OBJECT, NO_ID, SHAPE, SECRET];
const markersIn = (text: string) => MARKERS.filter((m) => text.includes(m));

/** The three entries no reader can use. */
const JUNK = (): unknown[] => [
  `junk ${NON_OBJECT}`,
  { note: NO_ID, password: SECRET },
  { id: "wrong-shape", name: 5, enabled: "yes", config: `x ${SHAPE}`, token: SECRET, source: { url: `rtsp://admin:${SECRET}@192.0.2.30/x` }, note: SHAPE },
];

/** The stores that keep credentials out of their file. Sorted, one per line. */
const SPLITS_SECRETS = [
  "video-feeds.json",
  "wireless-connections.json",
];

const { allStores } = await import("./stores.js");
const { configSnapshot } = await import("./config-snapshot.js");

/** An install after one start, for the shape each file has when it is real. */
const settledDir = fs.mkdtempSync(path.join(path.dirname(DIR), "kept-entry-leak-settled-"));
after(() => fs.rmSync(settledDir, { recursive: true, force: true }));

/** Each registered file holding the three entries in every list it has, and at its top. */
function seeded(file: string, kinds: readonly string[] | undefined): unknown {
  const settledPath = path.join(settledDir, file);
  const settled: unknown = fs.existsSync(settledPath) ? JSON.parse(fs.readFileSync(settledPath, "utf8")) : undefined;
  if (kinds?.[0] === "list" || Array.isArray(settled)) return [...(Array.isArray(settled) ? settled : []), ...JUNK()];
  const base: Record<string, unknown> = settled && typeof settled === "object" ? { ...(settled as Record<string, unknown>) } : {};
  for (const [k, v] of Object.entries(base)) if (Array.isArray(v)) base[k] = [...v, ...JUNK()];
  const [a, b, c] = JUNK();
  return { ...base, "zz-non-object": a, "zz-no-id": b, "zz-shape": c };
}

/**
 * The stores that still hold the entries after their own load and save: kept
 * aside, written back, or never read. Observed by the run, not declared by a
 * flag. Sorted, one per line.
 */
const OBSERVED_KEEPING = [
  "automation-log.json",
  "automation-once-per-service.json",
  "automation-rules.json",
  "automation-settings.json",
  "baptism-triggers.json",
  "baptism.json",
  "bar-config.json",
  "checklist-ticks.json",
  "history-milestones.json",
  "history-repairs.json",
  "home-snoozes.json",
  "host-names-seen.json",
  "host-names.json",
  "kiosk-devices.json",
  "layout-groups.json",
  "layout-templates.json",
  "notes.json",
  "osc-targets.json",
  "patch.json",
  "presets.json",
  "rosstalk-settings.json",
  "rosstalk-targets.json",
  "saved-colors.json",
  "scores-favourites.json",
  "servicecue-config.json",
  "servicecue-layouts.json",
  "servicecue-publish.json",
  "servicecue-roles.json",
  "settings.json",
  "sidebar-config.json",
  "signals.json",
  "slots.json",
  "stageplot-drafts.json",
  "stageplots.json",
  "stream-starts.json",
  "trends-prefs.json",
  "video-feeds.json",
  "video-ffmpeg.json",
  "video-seen.json",
  "views.json",
  "wireless-connections.json",
];

describe("an entry no reader can use, in every store", () => {
  it("is never shown, by a start, a load and save, a backup or a restore, and stays where its store keeps it", { timeout: 600_000 }, async (t) => {
    const first = await bootServer(settledDir, 120_000);
    assert.equal(first.ended, "listening", first.output.slice(-2000));
    const stores = allStores().sort((x, y) => x.filename.localeCompare(y.filename));
    assert.equal(stores.length > 0, true);
    const files = new Map(stores.map((s) => [s.filename, seeded(s.filename, s.jsonKinds)]));

    // A start of server.ts on every file at once.
    const bootDir = fs.mkdtempSync(path.join(path.dirname(DIR), "kept-entry-leak-boot-"));
    after(() => fs.rmSync(bootDir, { recursive: true, force: true }));
    for (const [file, contents] of files) {
      fs.mkdirSync(path.dirname(path.join(bootDir, file)), { recursive: true });
      fs.writeFileSync(path.join(bootDir, file), JSON.stringify(contents));
    }
    const booted = await bootServer(bootDir, 120_000);
    assert.equal(booted.ended, "listening", booted.output.slice(-3000));
    assert.deepEqual(markersIn(booted.output), [], `an entry's content reached the server's output:\n${booted.output.split("\n").filter((l) => markersIn(l).length > 0).join("\n")}`);

    // Every store's own load and save, then a backup, then a restore of each file.
    const lines = captureConsole(t, "log", "warn", "error", "info");
    const thrown: string[] = [];
    for (const [file, contents] of files) {
      fs.mkdirSync(path.dirname(path.join(DIR, file)), { recursive: true });
      fs.writeFileSync(path.join(DIR, file), JSON.stringify(contents));
    }
    const keeping: string[] = [];
    for (const s of stores) {
      if (!s.rewrite) continue;
      await s.rewrite().catch((err: unknown) => thrown.push(`${s.filename}: ${String(err instanceof Error ? err.message : err)}`));
      const now = fs.existsSync(path.join(DIR, s.filename)) ? fs.readFileSync(path.join(DIR, s.filename), "utf8") : "";
      if (now.includes(NO_ID) || now.includes(NON_OBJECT)) keeping.push(s.filename);
    }
    await configSnapshot.build("leak");
    const replies: string[] = [];
    for (const s of stores.filter((x) => x.classification === "config" && x.kind === "file")) {
      // What a restore writes, alone: the file it would replace is gone first.
      if (SPLITS_SECRETS.includes(s.filename)) fs.rmSync(path.join(DIR, s.filename), { force: true });
      const report = { replacesOriginal: false, leftOut: [] as string[], kept: [] as string[] };
      const bundle = { kind: "stage-utility-config", version: 1, appVersion: "test", createdAt: "2026-12-23T00:00:00.000Z", files: { [s.filename]: files.get(s.filename) } };
      await configSnapshot.apply(bundle, report).then(
        () => replies.push(JSON.stringify(report)),
        (err: unknown) => thrown.push(`${s.filename} restore: ${String(err instanceof Error ? err.message : err)}`),
      );
      if (SPLITS_SECRETS.includes(s.filename) && fs.existsSync(path.join(DIR, s.filename))) {
        assert.ok(!fs.readFileSync(path.join(DIR, s.filename), "utf8").includes(SECRET), `${s.filename}: a restore wrote an unread entry's credential into the plain file`);
      }
    }
    assert.deepEqual(markersIn(replies.join("\n")), [], `an entry's content reached a restore's reply:\n${replies.filter((r) => markersIn(r).length > 0).join("\n")}`);
    assert.deepEqual(markersIn(thrown.join("\n")), [], `an entry's content reached a thrown message:\n${thrown.filter((m) => markersIn(m).length > 0).join("\n")}`);
    assert.deepEqual(markersIn(lines.join("\n")), [], `an entry's content reached a log line:\n${lines.filter((l) => markersIn(l).length > 0).join("\n")}`);
    assert.deepEqual(keeping, OBSERVED_KEEPING, "the stores that keep what they cannot read changed: list what the run observes");
  });
});
