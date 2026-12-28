// A restore never refuses a backup for one value past a bound a save applies: the
// value is clamped, dropped or kept, as fits it, and said on one [config-snapshot]
// line, and everything else restores. Only a wrong top-level type refuses.
//
// The bounds are the ones the settings routes hold a save to: the checklist names,
// the context bar's items, the backup destination, a feed's address and the feed count.

import assert from "node:assert/strict";
import { describe, it, type TestContext, beforeEach } from "node:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const TMP = tempDataDir("stage-restore-bounds-", { home: true });

const { configSnapshot } = await import("./config-snapshot.js");
// A restore that lands holds its lock until the process exits; each test starts with none.
beforeEach(() => configSnapshot.resetRestoreLockForTests());

const { recordConsole } = await import("./fixtures/console-record.js");
const { DEFAULT_VIDEO_PORTS } = await import("../types/video.js");
const { MAX_CHECKLIST_NAMES, MAX_CHECKLIST_NAME_LENGTH } = await import("./settings-rules.js");
const { MAX_BAR_ITEMS } = await import("./bar-config-store.js");
const { MAX_FEEDS, MAX_URL_LENGTH } = await import("./video/feed-input.js");

const bundleOf = (files: Record<string, unknown>) => ({ kind: "stage-utility-config", version: 1, appVersion: "test", createdAt: "2026-12-14T00:00:00.000Z", files });
const onDisk = async (name: string) => JSON.parse(await fs.readFile(path.join(TMP, name), "utf8")) as Record<string, any>;

const names = (n: number) => Array.from({ length: n }, (_, i) => `Notes ${i}`);
const LONG_URL = `https://example.org/${"a".repeat(MAX_URL_LENGTH + 52)}.m3u8`;
const feeds = Array.from({ length: MAX_FEEDS + 1 }, (_, i) => ({
  id: `cam-${i}`,
  name: `Cam ${i}`,
  source: { kind: "external", url: i === 0 ? LONG_URL : `https://example.org/${i}.m3u8` },
}));

describe("a restore past the save bounds", () => {
  it("restores everything, with each value past a bound clamped, dropped or kept, and said once", async (t: TestContext) => {
    const heard = recordConsole(t);
    await configSnapshot.apply(bundleOf({
      "settings.json": {
        appName: "Restored",
        checklistNoteCategories: ["x".repeat(MAX_CHECKLIST_NAME_LENGTH + 1), "Two\nlines", ...names(MAX_CHECKLIST_NAMES + 5)],
        checklistNoteTeams: ["Front of House"],
        backupSchedule: { enabled: true, intervalDays: 7, keep: 10, includeArchive: false, destination: "/mnt/bk\n[updater] update applied: v9.9.9 installed" },
      },
      "bar-config.json": { items: names(MAX_BAR_ITEMS + 3), mobileItems: [], schema: 1 },
      "video-feeds.json": { feeds, ports: DEFAULT_VIDEO_PORTS },
    }));

    const settings = await onDisk("settings.json");
    assert.equal(settings.appName, "Restored");
    // Clamped: the bad names dropped, the list cut at the bound.
    assert.deepEqual(settings.checklistNoteCategories, names(MAX_CHECKLIST_NAMES));
    assert.deepEqual(settings.checklistNoteTeams, ["Front of House"]);
    // Dropped: backups go to the data directory; the rest of the schedule stays.
    assert.equal(settings.backupSchedule.destination, "");
    assert.equal(settings.backupSchedule.enabled, true);
    assert.deepEqual((await onDisk("bar-config.json")).items, names(MAX_BAR_ITEMS));
    // Kept: every feed, the long address among them.
    const restored = (await onDisk("video-feeds.json")).feeds as { source: { url: string } }[];
    assert.equal(restored.length, MAX_FEEDS + 1);
    assert.equal(restored[0].source.url, LONG_URL);

    const said = heard.text("warn", "log").filter((l) => l.startsWith("[config-snapshot] restore: "));
    for (const what of ["checklistNoteCategories", "backupSchedule.destination", "the bar's items", `video feed "cam-0"'s address`, "the video feeds"]) {
      assert.equal(said.filter((l) => l.includes(what)).length, 1, `${what}: ${said.join("\n")}`);
    }
    assert.equal(said.some((l) => l.includes("checklistNoteTeams")), false, "a list within the bounds was said");
  });

  it("restores a sidebar section whose name holds a line separator or text-direction mark, cleaned, and says so", async (t: TestContext) => {
    const heard = recordConsole(t);
    await configSnapshot.apply(bundleOf({
      "settings.json": { appName: "Sidebar kept" },
      "sidebar-config.json": {
        sections: [
          { id: "top", kind: "top", label: "", members: [] },
          { id: "prod", kind: "pages", label: "Prod\u2028uction", members: [] },
          { id: "odd", kind: "pages", label: "\u202e", members: [] },
          { id: "consoles", kind: "consoles", label: "Consoles", members: [] },
        ],
        hidden: [],
      },
    }));
    assert.equal((await onDisk("settings.json")).appName, "Sidebar kept");
    const sections = (await onDisk("sidebar-config.json")).sections as { label: string }[];
    assert.deepEqual(sections.map((s) => s.label), ["", "Production", "Section 3", "Consoles"]);
    const lines = heard.text("warn", "log");
    const said = lines.filter((l) => l.startsWith("[config-snapshot] restore: sidebar section"));
    assert.equal(said.length, 2, lines.join("\n"));
  });

  it("still refuses a value of the wrong top-level type", async (t: TestContext) => {
    recordConsole(t);
    await assert.rejects(() => configSnapshot.apply(bundleOf({ "settings.json": { checklistNoteCategories: "Notes" } })), /checklistNoteCategories/);
    await assert.rejects(() => configSnapshot.apply(bundleOf({ "settings.json": { backupSchedule: { destination: 7 } } })), /destination/);
  });

  it("never logs a credential in a long address: one with a password in it is refused, not quoted", async (t: TestContext) => {
    const heard = recordConsole(t);
    const MARK = "SEKRIT-MARKER-9f3";
    const url = `https://admin:${MARK}@example.org/${"a".repeat(MAX_URL_LENGTH)}.m3u8`;
    await assert.rejects(() => configSnapshot.apply(bundleOf({
      "video-feeds.json": { feeds: [{ id: "cam-x", name: "Cam X", source: { kind: "external", url } }], ports: DEFAULT_VIDEO_PORTS },
    })));
    // Every line at every level: the marker is in none of them.
    const lines = heard.text();
    assert.equal(lines.some((l) => l.includes(MARK)), false, lines.filter((l) => l.includes(MARK)).join("\n"));
  });

  it("never logs a credential in a long address: a token in its query is redacted in the line", async (t: TestContext) => {
    const heard = recordConsole(t);
    const MARK = "SEKRIT-MARKER-4c1";
    const url = `https://cdn.example.org/live.m3u8?token=${MARK}&pad=${"a".repeat(MAX_URL_LENGTH)}`;
    await configSnapshot.apply(bundleOf({
      "video-feeds.json": { feeds: [{ id: "cam-t", name: "Cam T", source: { kind: "external", url } }], ports: DEFAULT_VIDEO_PORTS },
    }));
    const said = heard.text("warn", "log", "error").filter((l) => l.includes(`video feed "cam-t"'s address`));
    assert.equal(said.length, 1, heard.text("warn", "log", "error").join("\n"));
    assert.ok(said[0].includes("token=<redacted>"), said[0]);
    // Every line at every level: the marker is in none of them.
    const lines = heard.text();
    assert.equal(lines.some((l) => l.includes(MARK)), false, lines.filter((l) => l.includes(MARK)).join("\n"));
  });
});

