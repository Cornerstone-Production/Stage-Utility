// Every settings.json key a restore can carry, and what its check does with a
// value the key's setter would not save.
//
// The table below is keyed by every key the check covers, sorted, one per line:
// a settings key added without a rule fails to compile (the check's table is
// typed against SettingsData), and one added with a rule but no case here fails
// the first test. Each case is either a value the setter refuses, with a word
// the refusal must carry, or a value the setter normalises, with what it saves.

import assert from "node:assert/strict";
import { describe, test, type TestContext } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import { MAX_LOGO_DATA_URL_CHARS } from "../types/limits.js";

tempDataDir("stage-settings-restore-check-", { home: true });

const { CHECKED_SETTINGS_KEYS, settingsRestoreCheck } = await import("./settings-restore-check.js");
const { recordConsole } = await import("./fixtures/console-record.js");

type Case = { bad: unknown; says: string } | { in: unknown; out: unknown };

const SCREEN = { id: "1", name: "Main", viewId: null };

const CASES: Record<string, Case> = {
  accentColor: { bad: "red", says: "#rrggbb" },
  allowedServiceTypeIds: { in: ["1501", 123, "9".repeat(65), "a\nb"], out: ["1501"] },
  appIcon: { bad: "javascript:alert(1)", says: "PNG data URL" },
  appIcon192: { bad: "https://example.org/x.png", says: "PNG data URL" },
  appIcon512: { bad: 5, says: "PNG data URL" },
  appIconApple: { bad: "data:text/html,x", says: "PNG data URL" },
  appIconBackground: { bad: "black", says: "#rrggbb" },
  appIconCrop: { in: { scale: "big", x: 0, y: 0 }, out: null },
  appIconDrawnBackground: { bad: "black", says: "#rrggbb" },
  appIconMaskable: { bad: {}, says: "PNG data URL" },
  appIconOriginal: { bad: "/etc/passwd", says: "image" },
  appIconTabBackground: { bad: "transparent", says: "#rrggbb hex or \"none\"" },
  appLogo: { bad: "javascript:alert(1)", says: "image" },
  appLogoCrop: { in: { scale: 1, x: 2, y: 3, extra: true }, out: { scale: 1, x: 2, y: 3 } },
  appLogoMonochrome: { bad: "yes", says: "true or false" },
  // One past the real cap, from the cap itself: a hard-coded length went stale when the cap moved.
  appLogoOriginal: { bad: "data:image/png;base64," + "A".repeat(MAX_LOGO_DATA_URL_CHARS), says: "too large" },
  appName: { in: "   ", out: "Stage Utility" },
  autoUpdate: { in: { mode: "auto-full", hour: 25, dayOfWeek: null, extra: 1 }, out: { mode: "auto-full", hour: 23, dayOfWeek: null } },
  autoUpdateMachines: { bad: 1, says: "true or false" },
  backupSchedule: {
    in: { enabled: true, intervalDays: 0.4, keep: 500, destination: " /mnt/x ", lastRunAt: null, countedFrom: "2026-09-20T07:48:00.000Z", extra: 1 },
    out: { enabled: true, intervalDays: 1, keep: 100, destination: "/mnt/x", lastRunAt: null, countedFrom: "2026-09-20T07:48:00.000Z" },
  },
  baptismAutoStart: { in: { enabled: true, testimonyKeyword: "x".repeat(90), extra: 1 }, out: { enabled: true, testimonyKeyword: "x".repeat(80) } },
  baptismDefaultMode: { bad: "solo", says: "one of" },
  captionChannelColors: { in: { Pastor: " ffcc00 ", Band: "#00ff00" }, out: { Pastor: "#ffcc00", Band: "#00ff00" } },
  cardHairlineRaised: { bad: "yes", says: "true or false" },
  checklistNoteCategories: { bad: "Band", says: "list" },
  checklistNoteTeams: { in: [1, "Band"], out: ["Band"] },
  defaultAvatar: { bad: "http://example.org/a.png", says: "image" },
  defaultAvatarCrop: { in: "x", out: null },
  defaultAvatarOriginal: { bad: 1, says: "image" },
  displays: { bad: "junk", says: "must be a list" },
  emptySlotLogo: { bad: "javascript:x", says: "image" },
  emptySlotLogoCrop: { in: null, out: null },
  emptySlotLogoOriginal: { bad: [], says: "image" },
  followProdcomColors: { bad: "no", says: "true or false" },
  hourCycle: { bad: "13h", says: "one of" },
  iconColors: { in: { "tools/clock": "#ff0000", "tools/bad": "orange" }, out: { "tools/clock": "#ff0000" } },
  iconGlyphs: { in: { "../x": "Clock", "tools/clock": "Clock" }, out: { "tools/clock": "Clock" } },
  idFloors: { bad: 4, says: "must be an object" },
  integrationConfigs: { in: { obs: { host: "192.0.2.4", password: "planted", "bad key": 1 } }, out: { obs: { host: "192.0.2.4" } } },
  integrationEnabled: { in: { obs: "yes", atem: true }, out: { atem: true } },
  kioskDiscovery: { bad: "on", says: "true or false" },
  kioskDiscoveryPort: { bad: 70000, says: "port" },
  layoutDefaultsCleaned: { bad: 1, says: "true or false" },
  ndiEnabled: { bad: null, says: "true or false" },
  onboardingDismissed: { bad: "y", says: "true or false" },
  oscFeedbackPort: { in: 70000.7, out: 65535 },
  oscTargetsSwitchedOn: { bad: "y", says: "true or false" },
  outputs: { bad: [SCREEN, { ...SCREEN, name: "Copy" }], says: 'lists the id "1" more than once' },
  planDates: { bad: 5, says: "text or null" },
  planId: { bad: {}, says: "text or null" },
  planMode: { bad: "sometimes", says: "one of" },
  planSeriesTitle: { bad: [], says: "text or null" },
  planSwitcherMode: { bad: "random", says: "one of" },
  planTitle: { bad: 1, says: "text or null" },
  publicUrl: { in: "http://stage box", out: null },
  reconnectSchedule: {
    in: { enabled: true, leadMin: 2000.4, tailMin: -5, dormantMin: 0, extra: 1 },
    out: { enabled: true, leadMin: 1440, tailMin: 0, dormantMin: 1 },
  },
  screenRolesFromView: { bad: "y", says: "true or false" },
  serverId: { bad: "not-an-id", says: "server id" },
  serviceTypeId: { bad: 123, says: "text or null" },
  serviceTypeName: { bad: true, says: "text or null" },
  showQr: { bad: "y", says: "true or false" },
  splVisibleMetrics: { in: "laeq", out: undefined },
  taperWindow: { in: { preMin: 30.4, postMin: 400, extra: 1 }, out: { preMin: 30, postMin: 240 } },
  timezone: { bad: "Mars/Olympus_Mons", says: "time zone" },
  // Clamped, not refused (TIMER_RESTORES below has the other shapes).
  wirelessMeterRateMs: { in: 3e9, out: 60_000 },
};

/** Further rules, beyond the one case per key above: values a setter refuses. */
const MORE_BAD: { settings: Record<string, unknown>; says: string }[] = [
  { settings: { autoUpdate: { mode: "whenever", hour: 3, dayOfWeek: null } }, says: "update mode" },
  { settings: { taperWindow: { preMin: "an hour" } }, says: "a number" },
  { settings: { backupSchedule: { lastRunAt: "yesterday" } }, says: "lastRunAt" },
  { settings: { backupSchedule: { countedFrom: "yesterday" } }, says: "countedFrom" },
  // parseAppIcon takes all five images or none.
  { settings: { appIcon: "/branding-images/0123456789abcdef.png", appIcon192: null }, says: "not all of" },
];

/** Further screen rules. */
const SCREEN_CASES: { screens: unknown[]; says: string }[] = [
  { screens: [{ ...SCREEN, videoQuality: "1080p" }], says: "video quality" },
  { screens: [{ ...SCREEN, slug: "Bad Slug!" }], says: "lowercase" },
  { screens: [{ ...SCREEN, slug: "preview-<b>/../x" }], says: "lowercase" },
  { screens: [{ ...SCREEN, slug: "settings" }, { id: "2", name: "Two", slug: "settings" }], says: "built-in page" },
  { screens: [{ ...SCREEN, id: "" }], says: "id is not allowed" },
  { screens: [{ ...SCREEN, id: "a/b" }], says: "id is not allowed" },
  { screens: [{ ...SCREEN, slug: "lobby" }, { id: "2", name: "Two", slug: "lobby" }], says: "already used" },
  { screens: [{ ...SCREEN, id: "__proto__" }], says: "id is not allowed" },
  { screens: [{ ...SCREEN, textSize: "huge" }], says: "text size" },
];

describe("settings.json restore check", () => {
  test("every key the check covers has a case here, and the list stays sorted", () => {
    assert.deepEqual(Object.keys(CASES), [...Object.keys(CASES)].sort(), "keep CASES sorted, one key per line");
    assert.deepEqual(Object.keys(CASES), CHECKED_SETTINGS_KEYS);
  });

  for (const [key, c] of Object.entries(CASES)) {
    test(key, async () => {
      const value = "bad" in c ? c.bad : c.in;
      const result = await settingsRestoreCheck({ [key]: value });
      if ("bad" in c) {
        assert.equal(result.ok, false, `${key}: ${JSON.stringify(value).slice(0, 80)} was accepted`);
        assert.ok(!result.ok && result.reason.includes(c.says), `${key}: the reason should say "${c.says}": ${!result.ok ? result.reason : ""}`);
      } else {
        assert.ok(result.ok, `${key}: refused: ${!result.ok ? result.reason : ""}`);
        assert.deepEqual((result.value as Record<string, unknown>)[key], c.out);
      }
    });
  }

  for (const { screens, says } of SCREEN_CASES) {
    test(`screens: ${says}`, async () => {
      const result = await settingsRestoreCheck({ outputs: screens });
      assert.ok(!result.ok && result.reason.includes(says), !result.ok ? result.reason : "accepted");
    });
  }

  for (const { settings, says } of MORE_BAD) {
    test(`refuses ${JSON.stringify(settings).slice(0, 60)}`, async () => {
      const result = await settingsRestoreCheck(settings);
      assert.ok(!result.ok && result.reason.includes(says), !result.ok ? result.reason : "accepted");
    });
  }

  // One bad entry in a map never refuses the backup: it is dropped, with one line naming the field and the stored value.
  const BAD_ENTRY: { field: string; stored: Record<string, unknown>; bad: string; value: string }[] = [
    { field: "captionChannelColors", stored: { Pastor: "red", Band: "#00ff00" }, bad: "captionChannelColors.Pastor", value: '"red"' },
    { field: "iconColors", stored: { "tools/clock": "orange", "tools/ok": "#00ff00" }, bad: "iconColors.tools/clock", value: '"orange"' },
    { field: "iconGlyphs", stored: { "../x": "Clock", "tools/ok": "Clock" }, bad: "iconGlyphs.../x", value: '"Clock"' },
    { field: "integrationEnabled", stored: { obs: "yes", atem: true }, bad: "integrationEnabled.obs", value: '"yes"' },
    // An integration's config can hold a credential: named, never shown.
    { field: "integrationConfigs", stored: { obs: 5, atem: { host: "192.0.2.4" } }, bad: "integrationConfigs.obs", value: "(content not shown)" },
  ];
  for (const { field, stored, bad, value } of BAD_ENTRY) {
    test(`${field}: one bad entry is dropped with one line, not a refusal`, async (t) => {
      const heard = recordConsole(t as TestContext);
      const result = await settingsRestoreCheck({ [field]: stored });
      assert.ok(result.ok, !result.ok ? result.reason : "");
      const kept = (result.value as Record<string, Record<string, unknown>>)[field];
      assert.equal(Object.keys(kept).length, 1, JSON.stringify(kept));
      const warnings = heard.text("warn");
      const lines = warnings.filter((w) => w.startsWith("[config-snapshot]") && w.includes(bad));
      assert.equal(lines.length, 1, warnings.join("\n"));
      assert.ok(lines[0].includes(value), lines[0]);
    });
  }

  test("a baptism auto-start rule that is not whole is left out, so it runs at its default, and says so", async (t) => {
    const heard = recordConsole(t as TestContext);
    for (const rule of [{ enabled: true }, { testimonyKeyword: "x" }, { enabled: "yes", testimonyKeyword: "x" }, { enabled: true, testimonyKeyword: 5 }]) {
      heard.lines.length = 0;
      const result = await settingsRestoreCheck({ baptismAutoStart: rule, planMode: "auto" });
      assert.ok(result.ok, !result.ok ? result.reason : "");
      assert.deepEqual(result.value, { planMode: "auto" }, JSON.stringify(rule));
      const warnings = heard.text("warn");
      assert.equal(warnings.filter((w) => w.startsWith("[config-snapshot] restore: baptismAutoStart")).length, 1, warnings.join("\n"));
    }
  });

  test("a screen's address is stored as setOutputSlug stores it, and an empty one is removed", async () => {
    const result = await settingsRestoreCheck({ outputs: [{ ...SCREEN, slug: " Lobby-TV " }, { id: "2", name: "Two", slug: "  " }] });
    assert.ok(result.ok, !result.ok ? result.reason : "");
    assert.deepEqual((result.value as { outputs: unknown[] }).outputs, [{ ...SCREEN, slug: "lobby-tv" }, { id: "2", name: "Two" }]);
  });

  test("a screen whose address has since become a built-in page is left for the start-up migration", async () => {
    const result = await settingsRestoreCheck({ outputs: [{ ...SCREEN, slug: "settings" }] });
    assert.ok(result.ok, !result.ok ? result.reason : "");
  });

  test("an address equal only to another screen's id is kept, and logged", async (t) => {
    // addOutput minted display-2 without looking at display-1's address, so a
    // v1.26.0 install can hold exactly this.
    const heard = recordConsole(t as TestContext);
    const screens = [{ id: "display-1", name: "A", slug: "display-2" }, { id: "display-2", name: "B" }];
    const result = await settingsRestoreCheck({ outputs: screens });
    assert.ok(result.ok, !result.ok ? result.reason : "");
    assert.deepEqual((result.value as { outputs: unknown[] }).outputs, screens);
    const warnings = heard.text("warn");
    assert.ok(
      warnings.some((w) => w.includes("[config-snapshot]") && w.includes('/display-2 is also the id of screen "B"')),
      warnings.join("\n"),
    );
  });

  test("a public URL that is not a web address is restored as none, and logged", async (t) => {
    const heard = recordConsole(t as TestContext);
    for (const bad of ["http://stage box", "javascript:alert(1)//"]) {
      const result = await settingsRestoreCheck({ publicUrl: bad });
      assert.ok(result.ok, !result.ok ? result.reason : "");
      assert.equal((result.value as { publicUrl: unknown }).publicUrl, null, bad);
    }
    const warnings = heard.text("warn");
    assert.equal(warnings.filter((w) => w.includes("[config-snapshot]") && w.includes("publicUrl")).length, 2, warnings.join("\n"));
  });

  test("a relative backup destination is restored as none, as a save refuses it, and logged", async (t) => {
    const heard = recordConsole(t as TestContext);
    const result = await settingsRestoreCheck({ backupSchedule: { enabled: true, destination: "backups" } });
    assert.ok(result.ok, !result.ok ? result.reason : "");
    assert.equal((result.value as { backupSchedule: { destination: string } }).backupSchedule.destination, "");
    const warnings = heard.text("warn");
    assert.equal(warnings.filter((w) => w.includes("[config-snapshot]") && w.includes("backupSchedule.destination")).length, 1, warnings.join("\n"));
  });

  test("a public URL carrying a user name or password is restored as none, and the log never repeats them", async (t) => {
    const heard = recordConsole(t as TestContext);
    // Only the first parses. A space in the host, or a `/`, `?` or `#` inside
    // the password, makes the rest fail to parse, and that password must not
    // reach the log either.
    const bad = [
      "http://admin:hunter22@stage.example.org",
      "http://admin:hunter22@stage box",
      "http://admin:hun/ter22@stage.example.org",
      "http://admin:hun?ter22@stage.example.org",
      "http://admin:hun#ter22@stage.example.org",
      "https:/admin:hunter22@stage.example.org",
    ];
    for (const url of bad) {
      const result = await settingsRestoreCheck({ publicUrl: url });
      assert.ok(result.ok, !result.ok ? result.reason : "");
      assert.equal((result.value as { publicUrl: unknown }).publicUrl, null, url);
    }
    const warnings = heard.text("warn");
    const lines = warnings.filter((w) => w.includes("[config-snapshot]") && w.includes("publicUrl"));
    assert.equal(lines.length, bad.length, warnings.join("\n"));
    // Every line at every level, not only the warnings about publicUrl: no part of the password is in any of them.
    assert.doesNotMatch(heard.everything(), /hunter22|ter22|admin/);
  });

  // A timer setting in a backup is never a reason to refuse the restore: beta
  // stored whatever a route was sent, so old backups hold any of these. A number
  // in any form is rounded and clamped; anything else is left out, so it runs at
  // its default. Either way one [config-snapshot] line says so, and every other
  // key restores.
  const TIMER_RESTORES: readonly [what: string, setting: Record<string, unknown>, restored: Record<string, unknown>, line: string | null][] = [
    ["a PCO refresh past a day", { integrationConfigs: { "planning-center": { refreshIntervalMin: "40000" } } }, { integrationConfigs: { "planning-center": { refreshIntervalMin: "1440" } } }, 'integrationConfigs.planning-center.refreshIntervalMin held "40000"; restored as "1440"'],
    ["a PCO refresh of 2.5", { integrationConfigs: { "planning-center": { refreshIntervalMin: 2.5 } } }, { integrationConfigs: { "planning-center": { refreshIntervalMin: 3 } } }, "integrationConfigs.planning-center.refreshIntervalMin held 2.5; restored as 3"],
    ["a PCO refresh of \"2.5\"", { integrationConfigs: { "planning-center": { refreshIntervalMin: "2.5" } } }, { integrationConfigs: { "planning-center": { refreshIntervalMin: "3" } } }, 'integrationConfigs.planning-center.refreshIntervalMin held "2.5"; restored as "3"'],
    ["a PCO refresh of \"-5\"", { integrationConfigs: { "planning-center": { refreshIntervalMin: "-5" } } }, { integrationConfigs: { "planning-center": { refreshIntervalMin: "1" } } }, 'integrationConfigs.planning-center.refreshIntervalMin held "-5"; restored as "1"'],
    ["a PCO refresh of \"abc\"", { integrationConfigs: { "planning-center": { refreshIntervalMin: "abc", host: "x" } } }, { integrationConfigs: { "planning-center": { host: "x" } } }, 'integrationConfigs.planning-center.refreshIntervalMin held "abc", which is not a number; left out, so it runs at its default'],
    ["a PCO refresh of true", { integrationConfigs: { "planning-center": { refreshIntervalMin: true } } }, { integrationConfigs: { "planning-center": {} } }, "integrationConfigs.planning-center.refreshIntervalMin held true, which is not a number; left out, so it runs at its default"],
    ["a PCO refresh in range", { integrationConfigs: { "planning-center": { refreshIntervalMin: "60" } } }, { integrationConfigs: { "planning-center": { refreshIntervalMin: "60" } } }, null],
    ["another integration's field of that name", { integrationConfigs: { obs: { refreshIntervalMin: "abc" } } }, { integrationConfigs: { obs: { refreshIntervalMin: "abc" } } }, null],
    ["a meter rate past the ceiling", { wirelessMeterRateMs: 3e9 }, { wirelessMeterRateMs: 60_000 }, "wirelessMeterRateMs held 3000000000; restored as 60000"],
    ["a meter rate of 2.5", { wirelessMeterRateMs: 250.5 }, { wirelessMeterRateMs: 251 }, "wirelessMeterRateMs held 250.5; restored as 251"],
    ["a meter rate of \"250\"", { wirelessMeterRateMs: "250" }, { wirelessMeterRateMs: 250 }, 'wirelessMeterRateMs held "250"; restored as 250'],
    ["a meter rate of \"abc\"", { wirelessMeterRateMs: "abc" }, {}, 'wirelessMeterRateMs held "abc", which is not a number; left out, so it runs at its default'],
    ["a meter rate of null", { wirelessMeterRateMs: null }, {}, "wirelessMeterRateMs held null, which is not a number; left out, so it runs at its default"],
    ["a meter rate in range", { wirelessMeterRateMs: 500 }, { wirelessMeterRateMs: 500 }, null],
  ];
  for (const [what, setting, restored, line] of TIMER_RESTORES) {
    test(`${what} restores, with the rest of the backup`, async (t) => {
      const heard = recordConsole(t as TestContext);
      const result = await settingsRestoreCheck({ ...setting, showQr: true });
      assert.ok(result.ok, `the whole restore was refused: ${!result.ok ? result.reason : ""}`);
      assert.deepEqual(result.value, { ...restored, showQr: true });
      assert.deepEqual(heard.text("warn"), line === null ? [] : [`[config-snapshot] settings.json: ${line}`]);
    });
  }

  test("a meter rate under the floor restores at the floor", async () => {
    const result = await settingsRestoreCheck({ wirelessMeterRateMs: 0 });
    assert.ok(result.ok);
    assert.deepEqual(result.value, { wirelessMeterRateMs: 100 });
  });

  test("a key no code reads is dropped", async () => {
    const result = await settingsRestoreCheck({ showQr: true, somethingElse: { x: 1 } });
    assert.ok(result.ok);
    assert.deepEqual(result.value, { showQr: true });
  });

  test("the retired actionButtonsMigrated flag in an older backup is dropped, not refused", async () => {
    const result = await settingsRestoreCheck({ showQr: true, actionButtonsMigrated: true });
    assert.ok(result.ok, !result.ok ? result.reason : "");
    assert.deepEqual(result.value, { showQr: true });
  });

  test("the retired splTrendShown and splTrendMetric in an older backup are dropped, not refused", async () => {
    const result = await settingsRestoreCheck({ showQr: true, splTrendShown: true, splTrendMetric: "laeq" });
    assert.ok(result.ok, !result.ok ? result.reason : "");
    assert.deepEqual(result.value, { showQr: true });
  });
});
